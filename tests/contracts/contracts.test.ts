import { STATUS_CODES } from "node:http";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { DEFAULT_BASE_DELAY_MS, DEFAULT_CONCURRENCY, DEFAULT_MAX_ATTEMPTS, DEFAULT_TIMEOUT_MS } from "../../src/adapters/webhooks/webhook-sender.js";
import { EVENT_TYPES, eventBody } from "../../src/domain/event.js";
import {
  CURRENCIES,
  MAX_AMOUNT,
  MAX_DESTINATION_LENGTH,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_METADATA_KEYS,
  MAX_METADATA_LENGTH,
  MAX_URL_LENGTH,
  MIN_AMOUNT,
} from "../../src/domain/input.js";
import { createHarness, payoutBody, sessionBody } from "../support/harness.js";
import {
  answerBodies,
  danglingRefs,
  documentedStatus,
  errorsAgainst,
  openapi,
  operations,
  readContract,
  requestBodies,
  requestErrors,
  resolved,
  responseErrors,
  schemaErrors,
} from "../support/contracts.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** The id limit of the schemas (400 past it) and the router's (414 past it). */
const TOO_LONG_ID = "a".repeat(65);
const FAR_TOO_LONG_ID = "a".repeat(101);

const label = ({ method, path }: { method: string; path: string }) => `${method} ${path}`;

/** The answer is in the contract for this operation: its status, its headers, its content type and its body. */
function expectDocumented(response: LightMyRequestResponse, method: string, path: string): void {
  const where = `${method} ${path} -> ${response.statusCode}`;
  const status = documentedStatus(path, method, response.statusCode);
  expect(status, `${where} is not in the contract`).toBeDefined();
  const declared = resolved(openapi["paths"][path][method.toLowerCase()].responses[status ?? ""]);
  for (const header of Object.keys(declared["headers"] ?? {})) expect(response.headers[header.toLowerCase()], `${where}: ${header}`).toBeDefined();
  if (declared["content"] === undefined) {
    expect(response.body, `${where} has a body the contract does not show`).toBe("");
    return;
  }
  const contentType = String(response.headers["content-type"] ?? "").split(";")[0]?.trim() ?? "";
  expect(Object.keys(declared["content"]), where).toContain(contentType);
  if (contentType.endsWith("json")) expect(responseErrors(path, method, status ?? "", response.json()), where).toEqual([]);
}

describe("contracts/openapi.yaml", () => {
  it("describes exactly the routes the application serves", async () => {
    const h = await createHarness();
    const served = h.app.registeredRoutes.map(({ method, url }) => `${method} ${url.replace(/:(\w+)/g, "{$1}")}`).sort();
    await h.app.close();

    expect(served).toHaveLength(13);
    expect(served).toEqual(operations().map(label).sort());
  });

  it("is OpenAPI 3.1, secured by the bearer key unless an operation says otherwise, with unique names and no dangling reference", () => {
    expect(openapi["openapi"]).toMatch(/^3\.1\.\d+$/);
    expect(openapi["components"].securitySchemes.apiKey).toMatchObject({ type: "http", scheme: "bearer" });
    expect(openapi["security"]).toEqual([{ apiKey: [] }]);

    const webhookIds = Object.values(openapi["webhooks"] as Record<string, { post: { operationId: string } }>).map((hook) => hook.post.operationId);
    const ids = [...operations().map(({ spec }) => spec["operationId"] as string), ...webhookIds];
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(danglingRefs()).toEqual([]);
  });

  it("leaves only the payment page and the probes open, and gives every /v1 operation its 401", () => {
    const open = operations().filter(({ spec }) => Array.isArray(spec["security"]) && spec["security"].length === 0);
    expect(open.map(label).sort()).toEqual([
      "GET /checkout/{id}",
      "GET /health/live",
      "GET /health/ready",
      "GET /health/startup",
      "POST /checkout/{id}/decline",
      "POST /checkout/{id}/pay",
    ]);
    const api = operations().filter(({ path }) => path.startsWith("/v1/"));
    expect(api).toHaveLength(7);
    for (const operation of api) expect(operation.spec["security"], label(operation)).toBeUndefined();
    for (const operation of api) expect(operation.spec["responses"]["401"], label(operation)).toEqual({ $ref: "#/components/responses/Unauthorized" });
  });

  it("asks for an Idempotency-Key on the two POSTs that create something, with the limit of the code", () => {
    const withKey = operations().filter(({ spec }) => (spec["parameters"] ?? []).some((parameter: { $ref?: string }) => parameter.$ref?.endsWith("/IdempotencyKey")));
    expect(withKey.map(label).sort()).toEqual(["POST /v1/checkout-sessions", "POST /v1/payouts"]);

    const key = openapi["components"].parameters.IdempotencyKey;
    expect(key).toMatchObject({ name: "Idempotency-Key", in: "header", required: true });
    const pattern = new RegExp(key.schema.pattern as string);
    expect(pattern.test("k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH))).toBe(true);
    expect(pattern.test("k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1))).toBe(false);
    expect(pattern.test("has space")).toBe(false);
  });

  it("documents every error as problem+json, except the two HTML pages of the payment page", () => {
    for (const { path, method, spec } of operations()) {
      for (const [status, response] of Object.entries(spec["responses"] as Record<string, Record<string, unknown>>)) {
        if (!/^[45]/.test(status)) continue;
        const htmlPage = path.startsWith("/checkout/") && (status === "404" || status === "409");
        const expected = htmlPage ? ["text/html"] : ["application/problem+json"];
        expect(Object.keys(resolved(response)["content"] ?? {}), `${method} ${path} ${status}`).toEqual(expected);
      }
    }
  });

  it("shows a valid example of every JSON body, the webhook's included", () => {
    expect(requestBodies().map(({ where }) => where)).toContain("receiveProviderEvent request");
    for (const { where, schema, examples } of [...requestBodies(), ...answerBodies()]) {
      expect(examples.length, where).toBeGreaterThan(0);
      for (const example of examples) expect(errorsAgainst(schema, example), where).toEqual([]);
    }
  });

  it("shows errors in the provider's own words: its type prefix, the title of the status, a detail and a path", () => {
    for (const { where, path, method, status, examples } of answerBodies().filter((body) => /^[45]/.test(body.status))) {
      for (const example of examples as { status: number; code: string }[]) {
        expect(documentedStatus(path, method, example.status), where).toBe(status);
        expect(example, where).toMatchObject({
          type: `urn:chance:payment-provider:problem:${example.code.replaceAll("_", "-")}`,
          title: STATUS_CODES[example.status],
          detail: expect.stringMatching(/./),
          instance: expect.stringMatching(/^\//),
        });
      }
    }
  });

  it("documents what is answered before a route runs: 400 and 414 for a long id, 413 and 415 for a body", () => {
    const withId = operations().filter(({ path }) => path.includes("{id}"));
    expect(withId.map(label).sort()).toEqual([
      "GET /checkout/{id}",
      "GET /v1/checkout-sessions/{id}",
      "GET /v1/events/{id}",
      "GET /v1/payouts/{id}",
      "POST /checkout/{id}/decline",
      "POST /checkout/{id}/pay",
    ]);
    for (const operation of withId) expect(Object.keys(operation.spec["responses"]), label(operation)).toEqual(expect.arrayContaining(["400", "414"]));
    expect(openapi["components"].parameters.ObjectId.schema.maxLength).toBe(TOO_LONG_ID.length - 1);

    const withBody = operations().filter(({ spec }) => spec["requestBody"] !== undefined);
    expect(withBody.map(label).sort()).toEqual(["POST /v1/checkout-sessions", "POST /v1/payouts", "PUT /v1/test-mode"]);
    for (const operation of withBody) expect(Object.keys(operation.spec["responses"]), label(operation)).toEqual(expect.arrayContaining(["413", "415"]));
  });

  it("states the limits the code enforces", () => {
    const schemas = openapi["components"].schemas;
    expect(schemas.Amount).toMatchObject({ type: "integer", minimum: MIN_AMOUNT, maximum: MAX_AMOUNT });
    expect(schemas.Currency.enum).toEqual([...CURRENCIES]);
    expect(schemas.Metadata).toMatchObject({
      maxProperties: MAX_METADATA_KEYS,
      propertyNames: { maxLength: MAX_METADATA_LENGTH },
      additionalProperties: { maxLength: MAX_METADATA_LENGTH },
    });
    for (const field of ["successUrl", "cancelUrl"]) expect(schemas.CreateCheckoutSessionRequest.properties[field].maxLength, field).toBe(MAX_URL_LENGTH);
    expect(schemas.CreatePayoutRequest.properties.destination.maxLength).toBe(MAX_DESTINATION_LENGTH);
    expect(schemas.WebhookEvent.properties.type.enum).toEqual([...EVENT_TYPES]);
  });
});

describe("contracts/README.md", () => {
  const guide = readContract("README.md");

  it("gives the numbers of the webhook sender as the code has them", () => {
    const waits = Array.from({ length: DEFAULT_MAX_ATTEMPTS - 1 }, (_, n) => (DEFAULT_BASE_DELAY_MS / 1000) * 2 ** n);
    expect(guide).toContain(`**${DEFAULT_MAX_ATTEMPTS} attempts**`);
    expect(guide).toContain(`${waits.slice(0, -1).join(", ")} and ${waits.at(-1)} seconds`);
    expect(guide).toContain(`the provider waits ${DEFAULT_TIMEOUT_MS / 1000} seconds`);
    expect(guide).toContain(`At most ${DEFAULT_CONCURRENCY} events are posted at the same time`);
    expect(guide).toContain("Provider-Signature: t=<unix seconds>,v1=<hex>");
    for (const type of EVENT_TYPES) expect(guide, type).toContain(type);
  });

  it("names the answers that come before a route, and which return URLs payments may send", () => {
    for (const text of ["`413`", "`415`", "`414`", "16 KiB", "`Content-Type: application/json`", "over 64 characters", "over 100 characters"]) {
      expect(guide, text).toContain(text);
    }
    expect(guide).toContain("payments passes only its own fixed return URLs, never one that came from a user");
    expect(guide).toContain("the provider redirects the buyer's browser there");
  });
});

describe("requests", () => {
  it("that the contract accepts, the application accepts", async () => {
    const h = await createHarness();
    expect(requestErrors("/v1/checkout-sessions", "post", sessionBody())).toEqual([]);
    expect(requestErrors("/v1/payouts", "post", payoutBody())).toEqual([]);
    expect(requestErrors("/v1/test-mode", "put", { declinePayouts: true })).toEqual([]);
    expect((await h.createSession()).statusCode).toBe(201);
    expect((await h.createPayout()).statusCode).toBe(201);
    expect((await h.api("PUT", "/v1/test-mode", { declinePayouts: true })).statusCode).toBe(200);
  });

  it.each([
    { amount: MIN_AMOUNT - 1 },
    { amount: MAX_AMOUNT + 1 },
    { amount: 99.5 },
    { amount: "1250" },
    { currency: "USD" },
    { metadata: Object.fromEntries(Array.from({ length: MAX_METADATA_KEYS + 1 }, (_, n) => [`k${n}`, "v"])) },
    { metadata: { note: "v".repeat(MAX_METADATA_LENGTH + 1) } },
    { successUrl: "not a url" },
    { cancelUrl: `https://shop.example.test/${"a".repeat(MAX_URL_LENGTH)}` },
    { extra: true },
  ])("for a session, both refuse %j", async (change) => {
    const h = await createHarness();
    expect(requestErrors("/v1/checkout-sessions", "post", sessionBody(change))).not.toEqual([]);
    expect((await h.createSession("k", sessionBody(change))).statusCode).toBe(400);
  });

  it.each([
    { amount: 0 },
    { currency: "eur" },
    { destination: "" },
    { destination: "a".repeat(MAX_DESTINATION_LENGTH + 1) },
    { destination: 42 },
    { extra: true },
  ])("for a payout, both refuse %j", async (change) => {
    const h = await createHarness();
    expect(requestErrors("/v1/payouts", "post", payoutBody(change))).not.toEqual([]);
    expect((await h.createPayout("k", payoutBody(change))).statusCode).toBe(400);
  });

  it("for the test mode, both refuse anything but one boolean", async () => {
    const h = await createHarness();
    for (const body of [{}, { declinePayouts: "yes" }, { declinePayouts: true, more: 1 }]) {
      expect(requestErrors("/v1/test-mode", "put", body), JSON.stringify(body)).not.toEqual([]);
      expect((await h.api("PUT", "/v1/test-mode", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("answers", () => {
  const sessionId = async (h: Harness, key: string): Promise<string> => (await h.createSession(key)).json<{ id: string }>().id;

  it("of the checkout-session API, in every state and error", async () => {
    const h = await createHarness();
    const path = "/v1/checkout-sessions";
    const one = `${path}/{id}`;

    const created = await h.createSession("s1");
    expectDocumented(created, "POST", path);
    expectDocumented(await h.createSession("s1"), "POST", path);
    expectDocumented(await h.createSession("s1", sessionBody({ amount: 99 })), "POST", path);
    expectDocumented(await h.createSession("s2", sessionBody({ amount: 0 })), "POST", path);
    expectDocumented(await h.call({ method: "POST", url: path, payload: sessionBody() }), "POST", path);

    const id = created.json<{ id: string }>().id;
    expectDocumented(await h.api("GET", `${path}/${id}`), "GET", one);
    expectDocumented(await h.api("GET", `${path}/cs_unknown`), "GET", one);
    expectDocumented(await h.call({ method: "GET", url: `${path}/${id}` }), "GET", one);
    for (const state of ["pay", "decline"]) {
      const ended = await sessionId(h, `s-${state}`);
      await h.call({ method: "POST", url: `/checkout/${ended}/${state}` });
      expectDocumented(await h.api("GET", `${path}/${ended}`), "GET", one);
    }
    h.clock.advanceMinutes(31);
    const expired = await h.api("GET", `${path}/${id}`);
    expect(expired.json().status).toBe("expired");
    expectDocumented(expired, "GET", one);
  });

  it("of the payment page, in every state and error", async () => {
    const h = await createHarness();
    const id = await sessionId(h, "s1");
    const other = await sessionId(h, "s2");

    expectDocumented(await h.call({ method: "GET", url: `/checkout/${id}` }), "GET", "/checkout/{id}");
    const paid = await h.call({ method: "POST", url: `/checkout/${id}/pay` });
    expect(paid.statusCode).toBe(303);
    expectDocumented(paid, "POST", "/checkout/{id}/pay");
    const declined = await h.call({ method: "POST", url: `/checkout/${other}/decline` });
    expect(declined.statusCode).toBe(303);
    expectDocumented(declined, "POST", "/checkout/{id}/decline");

    for (const [method, suffix] of [["GET", ""], ["POST", "/pay"], ["POST", "/decline"]] as const) {
      const path = `/checkout/{id}${suffix}`;
      const ended = await h.call({ method, url: `/checkout/${id}${suffix}` });
      expect(ended.statusCode, path).toBe(409);
      expectDocumented(ended, method, path);
      expectDocumented(await h.call({ method, url: `/checkout/cs_unknown${suffix}` }), method, path);
    }
  });

  it("of the payout API, pending, paid and failed, and its errors", async () => {
    const h = await createHarness();
    const path = "/v1/payouts";
    const one = `${path}/{id}`;

    const created = await h.createPayout("p1");
    expectDocumented(created, "POST", path);
    expectDocumented(await h.createPayout("p1"), "POST", path);
    expectDocumented(await h.createPayout("p1", payoutBody({ amount: 1 })), "POST", path);
    expectDocumented(await h.createPayout("p2", payoutBody({ destination: "" })), "POST", path);
    expectDocumented(await h.call({ method: "POST", url: path, payload: payoutBody() }), "POST", path);

    const id = created.json<{ id: string }>().id;
    expectDocumented(await h.api("GET", `${path}/${id}`), "GET", one);
    await h.scheduler.runAll();
    expectDocumented(await h.api("GET", `${path}/${id}`), "GET", one);
    await h.api("PUT", "/v1/test-mode", { declinePayouts: true });
    const failing = (await h.createPayout("p3")).json<{ id: string }>().id;
    await h.scheduler.runAll();
    const failed = await h.api("GET", `${path}/${failing}`);
    expect(failed.json()).toMatchObject({ status: "failed", failureReason: "declined" });
    expectDocumented(failed, "GET", one);
    expectDocumented(await h.api("GET", `${path}/po_unknown`), "GET", one);
    expectDocumented(await h.call({ method: "GET", url: `${path}/${id}` }), "GET", one);
  });

  it("of the test mode and the events", async () => {
    const h = await createHarness();
    await h.call({ method: "POST", url: `/checkout/${await sessionId(h, "s1")}/pay` });

    expectDocumented(await h.api("GET", "/v1/test-mode"), "GET", "/v1/test-mode");
    expectDocumented(await h.call({ method: "GET", url: "/v1/test-mode" }), "GET", "/v1/test-mode");
    expectDocumented(await h.api("PUT", "/v1/test-mode", { declinePayouts: true }), "PUT", "/v1/test-mode");
    expectDocumented(await h.api("PUT", "/v1/test-mode", { declinePayouts: "no" }), "PUT", "/v1/test-mode");
    expectDocumented(await h.call({ method: "PUT", url: "/v1/test-mode", payload: { declinePayouts: false } }), "PUT", "/v1/test-mode");

    const event = await h.api("GET", `/v1/events/${h.webhooks.events[0]?.id ?? ""}`);
    expect(event.statusCode).toBe(200);
    expectDocumented(event, "GET", "/v1/events/{id}");
    expectDocumented(await h.api("GET", "/v1/events/evt_unknown"), "GET", "/v1/events/{id}");
    expectDocumented(await h.call({ method: "GET", url: "/v1/events/evt_unknown" }), "GET", "/v1/events/{id}");
  });

  it("given before a route runs: a long id, a body over 16 KiB, a body that is not JSON", async () => {
    const h = await createHarness();
    for (const { method, path } of operations().filter((operation) => operation.path.includes("{id}"))) {
      const headers = path.startsWith("/v1/") ? h.auth : {};
      const long = await h.call({ method, url: path.replace("{id}", TOO_LONG_ID), headers });
      expect(long.statusCode, `${method} ${path}`).toBe(400);
      expectDocumented(long, method, path);
      const longer = await h.call({ method, url: path.replace("{id}", FAR_TOO_LONG_ID), headers });
      expect(longer.statusCode, `${method} ${path}`).toBe(414);
      expectDocumented(longer, method, path);
    }

    const big = JSON.stringify({ filler: "x".repeat(17 * 1024) });
    for (const { method, path } of operations().filter((operation) => operation.spec["requestBody"] !== undefined)) {
      const send = (contentType: string, payload: string) =>
        h.call({ method, url: path, headers: { ...h.auth, "idempotency-key": "k", "content-type": contentType }, payload });
      const tooBig = await send("application/json", big);
      expect(tooBig.statusCode, `${method} ${path}`).toBe(413);
      expectDocumented(tooBig, method, path);
      const notJson = await send("application/xml", "<declinePayouts/>");
      expect(notJson.statusCode, `${method} ${path}`).toBe(415);
      expectDocumented(notJson, method, path);
    }
  });

  it("while the store is full, of sessions and of payouts", async () => {
    const h = await createHarness({ cap: 1 });
    await h.createSession("s1");
    await h.createPayout("p1");

    const noSession = await h.createSession("s2");
    const noPayout = await h.createPayout("p2");

    expect([noSession.statusCode, noPayout.statusCode]).toEqual([503, 503]);
    expectDocumented(noSession, "POST", "/v1/checkout-sessions");
    expectDocumented(noPayout, "POST", "/v1/payouts");
  });

  it("while too many requests are in progress: every route but the probes answers 503, and no key is asked for", async () => {
    const h = await createHarness({ load: { maxInFlight: 1 } });
    let finish: () => void = () => undefined;
    let running: ReturnType<typeof h.api> | undefined;
    await new Promise<void>((begun) => {
      h.useCases.getTestMode.execute = () => (begun(), new Promise((resolve) => (finish = () => resolve({ declinePayouts: false }))));
      running = h.api("GET", "/v1/test-mode");
    });

    for (const { method, path } of operations()) {
      const response = await h.call({ method, url: path.replace("{id}", "some-id") });
      const probe = path.startsWith("/health/");
      expect(response.statusCode, `${method} ${path}`).toBe(probe ? 200 : 503);
      if (!probe) expect(response.json(), `${method} ${path}`).toMatchObject({ code: "overloaded" });
      expectDocumented(response, method, path);
    }
    finish();
    expect((await running)?.statusCode).toBe(200);
    expect((await h.createPayout()).statusCode).toBe(201);
  });

  it("of the probes, also while the service drains", async () => {
    const h = await createHarness();
    for (const path of ["/health/startup", "/health/ready", "/health/live"]) expectDocumented(await h.call({ method: "GET", url: path }), "GET", path);
    h.setDraining(true);
    const draining = await h.call({ method: "GET", url: "/health/ready" });
    expect(draining.statusCode).toBe(503);
    expectDocumented(draining, "GET", "/health/ready");
  });

  it("include every event type, each with the webhook's shape and read back as the event details", async () => {
    const h = await createHarness();
    const [paid, declined, expiring] = [await sessionId(h, "a"), await sessionId(h, "b"), await sessionId(h, "c")];
    await h.call({ method: "POST", url: `/checkout/${paid}/pay` });
    await h.call({ method: "POST", url: `/checkout/${declined}/decline` });
    h.clock.advanceMinutes(31);
    await h.api("GET", `/v1/checkout-sessions/${expiring}`);
    await h.createPayout("p1");
    await h.scheduler.runAll();
    await h.api("PUT", "/v1/test-mode", { declinePayouts: true });
    await h.createPayout("p2");
    await h.scheduler.runAll();

    expect(h.webhooks.events.map((event) => event.type).sort()).toEqual([...EVENT_TYPES].sort());
    for (const event of h.webhooks.events) {
      const body = JSON.parse(eventBody(event)) as Record<string, unknown>;
      expect(Object.keys(body), event.type).toEqual(["id", "type", "created", "data"]);
      expect(schemaErrors("WebhookEvent", body), event.type).toEqual([]);
      expect(schemaErrors("EventDetails", (await h.api("GET", `/v1/events/${event.id}`)).json()), event.type).toEqual([]);
    }
  });

  it("that break the contract fail its schemas", () => {
    const session = {
      id: "cs_000000000000000000000001",
      object: "checkout_session",
      url: "https://pay.example.test/checkout/cs_000000000000000000000001",
      status: "open",
      amount: 1250,
      currency: "EUR",
      metadata: {},
      successUrl: "https://shop.example.test/done",
      cancelUrl: "https://shop.example.test/cancelled",
      createdAt: "2026-11-01T10:00:00.000Z",
      expiresAt: "2026-11-01T10:30:00.000Z",
    };
    expect(schemaErrors("CheckoutSession", session)).toEqual([]);
    const { url: _url, ...withoutUrl } = session;
    for (const broken of [{ ...session, status: "paid" }, { ...session, id: "session-1" }, { ...session, amount: "1250" }, { ...session, expiresAt: "soon" }, withoutUrl]) {
      expect(schemaErrors("CheckoutSession", broken), JSON.stringify(broken)).not.toEqual([]);
    }
    const event = { id: "evt_000000000000000000000001", type: "payout.paid", created: "2026-11-01T10:00:00.000Z", data: { object: "payout", id: "po_1" } };
    expect(schemaErrors("WebhookEvent", event)).toEqual([]);
    expect(schemaErrors("WebhookEvent", { ...event, type: "payout.lost" })).not.toEqual([]);
    const { data: _data, ...withoutData } = event;
    expect(schemaErrors("WebhookEvent", withoutData)).not.toEqual([]);
  });
});
