import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTracing } from "../src/adapters/tracing/tracing.js";
import type { Tracing } from "../src/adapters/tracing/tracing.js";
import { newEvent } from "../src/domain/event.js";
import { createLogger } from "../src/logger.js";
import { tenantOfRequest } from "../src/web/auth.js";
import { API_KEY, RecordingLogger, TestClock, WEBHOOK_SECRET, captureStream, payoutBody, sessionBody } from "./support/harness.js";
import { closeReceivers, startProvider, startReceiver } from "./support/live.js";
import type { LiveOptions, ReceiverOptions } from "./support/live.js";
import { startTraceStore } from "./support/traces.js";
import type { ReceivedSpan } from "./support/traces.js";

// The traces of the whole provider as payments and the buyer use it. Spans are read where they arrive.

/** payments' call: its trace, and the span the call is made in. */
const PAYMENTS = { trace: "0af7651916cd43dd8448eb211c80319c", span: "b7ad6b7169203331" };
/** The buyer's click, which comes through the gateway in a trace of its own. */
const BUYER = { trace: "4bf92f3577b34da6a3ce929d0e0e4736", span: "00f067aa0ba902b7" };
const traceparent = ({ trace, span }: typeof PAYMENTS, flags = "01") => `00-${trace}-${span}-${flags}`;

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 5 });

let store: Awaited<ReturnType<typeof startTraceStore>>;
const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  store = await startTraceStore();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeReceivers();
  await store.close();
});

async function setUp({ endpoint = store.url, query = "", ...options }: Partial<LiveOptions> & { endpoint?: string | null; query?: string } = {}, receiver: ReceiverOptions = {}) {
  const payments = await startReceiver(receiver);
  const tracing: Tracing = await startTracing({ service: "payment-provider", version: "test", endpoint, tenantOf: tenantOfRequest, logger: new RecordingLogger() });
  const { stream, text } = captureStream();
  const provider = await startProvider({ webhookUrl: `${payments.url}${query}`, logger: createLogger("trace", "test", stream), tracing, payoutDelayMs: 5, ...options });
  /** Ends the provider and then the tracing, as the shutdown does; the store has every span after it. */
  let stopped: Promise<void> | null = null;
  const stop = () => (stopped ??= provider.stop().then(() => tracing.stop()));
  cleanups.push(stop);

  const inTrace = (of: string | null, request: InjectOptions) =>
    provider.call({ ...request, headers: { authorization: `Bearer ${API_KEY}`, ...request.headers, ...(of === null ? {} : { traceparent: of }) } });
  const create = async (url: string, payload: object, of: string | null = traceparent(PAYMENTS), key = "key-1") =>
    (await inTrace(of, { method: "POST", url, payload, headers: { "idempotency-key": key } })).json<{ id: string }>().id;
  const lines = () => text().trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { payments, provider, stop, inTrace, create, text, lines };
}

const named = (name: string): ReceivedSpan[] => store.spans().filter((span) => span.name === name);
const childrenOf = (parent: ReceivedSpan | undefined): ReceivedSpan[] => store.spans().filter(({ parentSpanId }) => parentSpanId === parent?.spanId);

describe("the trace of a payout", () => {
  it("has each try of its webhook, and each try carries the trace on to payments", async () => {
    const { payments, create, stop } = await setUp({}, { answer: (response, index) => response.writeHead(index === 0 ? 503 : 204).end() });

    await create("/v1/payouts", payoutBody());
    await until(() => expect(payments.received).toHaveLength(2));
    await stop();

    const [request] = named("POST /v1/payouts");
    expect(request).toMatchObject({
      kind: "server",
      traceId: PAYMENTS.trace,
      parentSpanId: PAYMENTS.span,
      attributes: { "http.request.method": "POST", "http.route": "/v1/payouts", "http.response.status_code": 201 },
      failed: false,
    });
    const tries = childrenOf(request);
    expect(tries).toEqual([
      expect.objectContaining({ name: "webhook payout.paid", kind: "internal", traceId: PAYMENTS.trace, attributes: { "error.type": "503" }, failed: true }),
      expect.objectContaining({ name: "webhook payout.paid", kind: "internal", traceId: PAYMENTS.trace, attributes: { "http.request.resend_count": 1 }, failed: false }),
    ]);
    const posts = tries.flatMap(childrenOf);
    expect(posts.map(({ name, kind, attributes }) => [name, kind, attributes["http.response.status_code"]])).toEqual([
      ["POST 127.0.0.1", "client", 503],
      ["POST 127.0.0.1", "client", 204],
    ]);
    expect(payments.received.map((webhook) => webhook.traceparent)).toEqual(posts.map(({ spanId }) => traceparent({ trace: PAYMENTS.trace, span: spanId })));
    expect(payments.received.every(({ verified }) => verified)).toBe(true);
    expect(store.spans()).toHaveLength(5);
  });

  it("is the one of the first request, also when payments repeats it in another", async () => {
    const { payments, create, stop } = await setUp({ payoutDelayMs: 40 });

    const id = await create("/v1/payouts", payoutBody());
    expect(await create("/v1/payouts", payoutBody(), traceparent(BUYER))).toBe(id);
    await until(() => expect(payments.received).toHaveLength(1));
    await stop();

    expect(named("webhook payout.paid").map(({ traceId }) => traceId)).toEqual([PAYMENTS.trace]);
  });

  it("says why a try got no answer, and shows a redirect as the failure it is", async () => {
    const gone = await startReceiver();
    await gone.close();
    const { payments, create, provider, stop } = await setUp({ retryBaseDelayMs: 1 }, { answer: (response) => response.writeHead(307, { location: gone.url }).end() });
    await create("/v1/payouts", payoutBody());
    await until(() => expect(payments.received).toHaveLength(8));
    const unreachable = await startProvider({ webhookUrl: gone.url, payoutDelayMs: 0, retryBaseDelayMs: 1, webhookConcurrency: 1 });
    cleanups.push(unreachable.stop);
    unreachable.webhooks.enqueue(newEvent("payout.failed", "po_1", { id: "evt_1", now: new Date() }));
    await until(() => expect([provider.webhooks.pending(), unreachable.webhooks.pending()]).toEqual([0, 0]));
    await stop();

    const failures = (name: string) => named(name).map(({ failed, attributes }) => [failed, attributes["error.type"]]);
    expect(failures("webhook payout.paid")).toEqual(Array(8).fill([true, "307"]));
    expect(failures("webhook payout.failed")).toEqual(Array(8).fill([true, "ECONNREFUSED"]));
  });
});

describe("the trace of a deposit", () => {
  it("has the webhook that the buyer's click causes, while the click is a trace of its own", async () => {
    const { payments, inTrace, create, stop } = await setUp();
    const id = await create("/v1/checkout-sessions", sessionBody());

    expect((await inTrace(traceparent(BUYER), { method: "POST", url: `/checkout/${id}/pay` })).statusCode).toBe(303);
    await until(() => expect(payments.received).toHaveLength(1));
    await stop();

    const [created] = named("POST /v1/checkout-sessions");
    expect(named("webhook checkout.session.completed")).toEqual([expect.objectContaining({ traceId: PAYMENTS.trace, parentSpanId: created?.spanId })]);
    expect(store.spans().filter(({ traceId }) => traceId === BUYER.trace)).toEqual([expect.objectContaining({ name: "POST /checkout/:id/pay", parentSpanId: BUYER.span })]);
  });

  it("has the webhook of a session that the sweep expires, each session its own", async () => {
    const clock = new TestClock();
    const { payments, provider, create, stop } = await setUp({ clock });
    for (const [key, of] of [["key-1", PAYMENTS], ["key-2", BUYER]] as const) await create("/v1/checkout-sessions", sessionBody(), traceparent(of), key);

    clock.advanceMinutes(31);
    await provider.expireSessions.execute();
    await until(() => expect(payments.received).toHaveLength(2));
    await stop();

    const expired = named("webhook checkout.session.expired");
    expect(expired.map(({ traceId }) => traceId).sort()).toEqual([PAYMENTS.trace, BUYER.trace].sort());
    expect(payments.received.map((webhook) => webhook.traceparent?.split("-")[1]).sort()).toEqual([PAYMENTS.trace, BUYER.trace].sort());
  });
});

describe("the log", () => {
  it("leads to the trace from every line about a payout, the ones long after its request too", async () => {
    const { payments, create, stop, lines } = await setUp({}, { answer: (response, index) => response.writeHead(index === 0 ? 503 : 204).end() });

    await create("/v1/payouts", payoutBody());
    await until(() => expect(payments.received).toHaveLength(2));
    await stop();

    const [request] = named("POST /v1/payouts");
    const about = lines().filter(({ msg }) => msg !== "Scheduled tasks were dropped at shutdown");
    expect(about.map(({ msg }) => msg)).toEqual([
      "incoming request",
      "A payout was created",
      "request completed",
      "A payout ended",
      "A webhook attempt failed and will be repeated",
      "A webhook was delivered",
    ]);
    for (const line of about) expect(line).toMatchObject({ trace_id: PAYMENTS.trace, span_id: request?.spanId });
  });
});

describe("no span", () => {
  it("holds a key, a secret, a signature, an address, an id that opens a page, or anything a caller wrote", async () => {
    const { payments, provider, inTrace, create, stop, text } = await setUp({ query: "?token=private-query" }, { answer: (response, index) => response.writeHead(index === 0 ? 500 : 204).end("private-answer") });

    const id = await create("/v1/checkout-sessions", sessionBody({ metadata: { depositId: "private-deposit" } }), traceparent(PAYMENTS), "private-key-1");
    await create("/v1/payouts", payoutBody({ destination: "private-account" }), traceparent(PAYMENTS), "private-key-2");
    await inTrace(null, { method: "GET", url: `/checkout/${id}?from=private-page` });
    await inTrace(null, { method: "POST", url: `/checkout/${id}/pay` });
    await inTrace(null, { method: "POST", url: `/checkout/${id}/pay` });
    await inTrace(null, { method: "GET", url: `/v1/checkout-sessions/${id}`, headers: { "x-correlation-id": "private-correlation" } });
    await inTrace(null, { method: "GET", url: `/private-path/${id}` });
    await inTrace(null, { method: "GET", url: "/v1/test-mode", headers: { authorization: "Bearer private-guess" } });
    await inTrace(null, { method: "PUT", url: "/v1/test-mode", payload: { "private-field": 1 } });
    await until(() => expect(payments.received).toHaveLength(3));
    await until(() => expect(provider.webhooks.pending()).toBe(0));
    await stop();

    expect(payments.received.every(({ path }) => path?.endsWith("?token=private-query"))).toBe(true);
    expect(store.spans().map(({ name }) => name).sort()).toEqual(
      [
        "GET", // no route
        "GET /checkout/:id",
        "GET /v1/checkout-sessions/:id",
        "GET /v1/test-mode",
        ...Array<string>(3).fill("POST 127.0.0.1"),
        ...Array<string>(2).fill("POST /checkout/:id/pay"),
        "POST /v1/checkout-sessions",
        "POST /v1/payouts",
        "PUT /v1/test-mode",
        ...named("webhook payout.paid").map(({ name }) => name),
        ...named("webhook checkout.session.completed").map(({ name }) => name),
      ].sort(),
    );
    const secrets = ["private", id, id.slice(3), API_KEY, WEBHOOK_SECRET, "Bearer", "v1/webhooks", ...payments.received.map(({ signature }) => signature?.split("v1=")[1] ?? "?")];
    for (const secret of secrets) expect(store.raw(), secret).not.toContain(secret);
    for (const secret of ["private-query", "private-key", "private-guess", id, API_KEY, WEBHOOK_SECRET, "/v1/webhooks"]) expect(text(), secret).not.toContain(secret);
  });
});

describe("without an address for the traces", () => {
  it("the webhook carries payments' trace on as it came, and none for a caller without one", async () => {
    const { payments, create, stop } = await setUp({ endpoint: null });

    await create("/v1/payouts", payoutBody());
    await until(() => expect(payments.received).toHaveLength(1));
    await create("/v1/payouts", payoutBody(), null, "key-2");
    await until(() => expect(payments.received).toHaveLength(2));
    await stop();

    expect(payments.received.map((webhook) => webhook.traceparent)).toEqual([traceparent(PAYMENTS), undefined]);
    expect(store.raw()).toBe("");
  });
});

describe("a trace that payments does not keep", () => {
  it("is not kept here either, and the webhook says so", async () => {
    const { payments, create, stop } = await setUp();

    await create("/v1/payouts", payoutBody(), traceparent(PAYMENTS, "00"));
    await until(() => expect(payments.received).toHaveLength(1));
    await stop();

    expect(payments.received[0]?.traceparent).toMatch(new RegExp(`^00-${PAYMENTS.trace}-[0-9a-f]{16}-00$`));
    expect(store.spans()).toEqual([]);
  });
});
