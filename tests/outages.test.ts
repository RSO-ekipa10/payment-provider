import { randomInt } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import type { ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as StoreModule from "../src/adapters/memory/memory-store.js";
import type * as LoggerModule from "../src/logger.js";
import { API_KEY, WEBHOOK_SECRET, payoutBody, sessionBody } from "./support/harness.js";
import { closeReceivers, startReceiver } from "./support/live.js";
import { startTraceStore } from "./support/traces.js";

// src/main.ts as it runs, while payments is slow or away and too much comes in. What the modules do is tested next to
// them; here it is that the process really uses them, with the settings it was given, and stops as it should.

const seen = vi.hoisted(() => ({ logs: [] as Record<string, unknown>[], hold: Promise.resolve(), held: 0 }));

// Everything is in memory and answers at once; reading the test mode can be made to wait, for a request that takes time.
vi.mock("../src/adapters/memory/memory-store.js", async (original) => {
  const actual = await original<typeof StoreModule>();
  class SlowStore extends actual.MemoryStore {
    override async getTestMode() {
      seen.held += 1;
      await seen.hold;
      return super.getTestMode();
    }
  }
  return { ...actual, MemoryStore: SlowStore };
});

vi.mock("../src/logger.js", async (original) => {
  const actual = await original<typeof LoggerModule>();
  const keep = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      seen.logs.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>);
      done();
    },
  });
  return { ...actual, createLogger: (level: string, version: string) => actual.createLogger(level, version, keep) };
});

// A busy machine, not the service, decides how long these take; only a test that hangs gets this far.
const PATIENT = { timeout: 20_000, interval: 10 };
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const MINUTE_MS = 60_000;
const exits: unknown[] = [];
const logged = (message: string) => seen.logs.filter(({ msg }) => msg === message);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Below the ports the system hands out by itself (from 32768 on Linux): one of those would be anybody's again between
 * this check and the service's start.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_000);
    const server = createServer();
    const free = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!free) continue;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }
}

/** The webhook endpoint of payments, which answers only when told to. */
async function slowPayments() {
  const open: ServerResponse[] = [];
  const { received, url } = await startReceiver({ answer: (response) => void open.push(response) });
  return { received, url, answer: (status = 204) => open.splice(0).forEach((response) => response.writeHead(status).end()) };
}

describe("the running service", () => {
  let stopService: (() => Promise<void>) | null = null;

  beforeEach(() => {
    exits.length = 0;
    Object.assign(seen, { logs: [], hold: Promise.resolve(), held: 0 });
    // The clock and the sweep's ticks move when a test says so; every other timer is real.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: Date.now() });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      return undefined as never;
    });
  });
  afterEach(async () => {
    await stopService?.();
    stopService = null;
    await closeReceivers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Imports main.ts, which starts the service. `stop` sends SIGTERM and waits for the exit; it runs after the test if the test did not. */
  async function start(settings: Record<string, string>) {
    const port = await freePort();
    const env = { APP_ENV: "local", LOG_LEVEL: "info", MAX_EVENT_LOOP_DELAY_MS: "10000", PROVIDER_API_KEY: API_KEY, WEBHOOK_SECRET, PORT: String(port), METRICS_PORT: String(await freePort()), ...settings };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    const signals = ["SIGTERM", "SIGINT"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const stop = async () => {
      stopService = null;
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(exits).toEqual([0]), PATIENT);
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) if (!before[index]?.includes(listener)) process.off(signal, listener);
      });
    };

    vi.resetModules();
    await import("../src/main.js");
    const base = `http://127.0.0.1:${port}`;
    await vi.waitFor(async () => expect((await fetch(`${base}/health/startup`)).status).toBe(200), PATIENT);
    stopService = stop;

    const send = async (method: string, path: string, body?: object, key = "") => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${API_KEY}`, ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": key }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { ...((await response.json()) as Record<string, unknown>), retryAfter: response.headers.get("retry-after") };
    };
    return {
      port,
      stop,
      get: (path: string) => send("GET", path),
      session: (key: string) => send("POST", "/v1/checkout-sessions", sessionBody(), key),
      payout: (key: string) => send("POST", "/v1/payouts", payoutBody(), key),
    };
  }

  it("expires sessions by itself and tells payments WEBHOOK_CONCURRENCY at a time, however long it takes to answer", async () => {
    const payments = await slowPayments();
    const { session } = await start({ WEBHOOK_URL: payments.url, WEBHOOK_CONCURRENCY: "2" });
    for (let n = 0; n < 6; n += 1) expect(await session(`deposit-${n}`)).toMatchObject({ status: "open" });

    await vi.advanceTimersByTimeAsync(31 * MINUTE_MS);

    await vi.waitFor(() => expect(payments.received).toHaveLength(2), PATIENT);
    await pause(100);
    expect(payments.received).toHaveLength(2);
    await vi.waitFor(() => {
      payments.answer();
      expect(logged("A webhook was delivered")).toHaveLength(6);
    }, PATIENT);
    expect(payments.received).toHaveLength(6);
    expect(payments.received.every(({ verified }) => verified)).toBe(true);
  });

  it("refuses a request over MAX_REQUESTS_IN_FLIGHT, but no probe, and none because of a client that never sends its body", async () => {
    const { get, session, port } = await start({ MAX_REQUESTS_IN_FLIGHT: "1" });
    const half = connect(port, "127.0.0.1").on("error", () => undefined);
    half.write(`POST /v1/payouts HTTP/1.1\r\nhost: test\r\nauthorization: Bearer ${API_KEY}\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\n{`);
    await once(half, "connect");
    expect(await session("beside-it")).toMatchObject({ status: "open" });
    half.destroy();

    let letGo: () => void = () => undefined;
    seen.hold = new Promise((resolve) => (letGo = resolve));
    const running = get("/v1/test-mode");
    await vi.waitFor(() => expect(seen.held).toBe(1), PATIENT);
    expect(await session("one-too-many")).toMatchObject({ status: 503, code: "overloaded", retryAfter: "2" });
    for (const probe of ["startup", "ready", "live"]) expect(await get(`/health/${probe}`)).toMatchObject({ status: "up" });
    letGo();
    expect(await running).toMatchObject({ declinePayouts: false });
    await vi.waitFor(async () => expect(await session("one-too-many")).toMatchObject({ status: "open" }), PATIENT);
  });

  it("holds STORE_CAP sessions, refuses one more while all are open, and still answers for those it has", async () => {
    const { session } = await start({ STORE_CAP: "10" });
    for (let n = 0; n < 10; n += 1) expect(await session(`deposit-${n}`)).toMatchObject({ status: "open" });

    expect(await session("one-too-many")).toMatchObject({ status: 503, code: "capacity_exceeded", retryAfter: "60" });
    expect(await session("deposit-0")).toMatchObject({ status: "open" });
  });

  it("answers that it shuts down for SHUTDOWN_DELAY_MS, still serves, and waits for the webhook under way but not for a retry", async () => {
    const payments = await slowPayments();
    const { get, session, payout, stop } = await start({ WEBHOOK_URL: payments.url, PAYOUT_DELAY_MS: "0", SHUTDOWN_DELAY_MS: "1500" });
    await payout("refused");
    await vi.waitFor(() => expect(payments.received).toHaveLength(1), PATIENT);
    payments.answer(503);
    await vi.waitFor(() => expect(logged("A webhook attempt failed and will be repeated")).toHaveLength(1), PATIENT);
    await payout("under-way");
    await vi.waitFor(() => expect(payments.received.length).toBeGreaterThan(1), PATIENT);

    const stopped = stop();
    expect(await get("/health/ready")).toMatchObject({ status: 503, code: "shutting_down" });
    expect(await session("late")).toMatchObject({ status: "open" });
    await vi.waitFor(() => expect(get("/health/live")).rejects.toThrow(), PATIENT);
    await pause(200);
    expect(exits).toEqual([]);

    payments.answer();
    await stopped;
    expect(logged("A webhook was delivered").length).toBeGreaterThan(0);
  });

  it("sends its traces to OTEL_EXPORTER_OTLP_ENDPOINT, the webhook that the shutdown waited for included", async () => {
    const [payments, store] = [await slowPayments(), await startTraceStore()];
    const { payout, stop } = await start({ WEBHOOK_URL: payments.url, PAYOUT_DELAY_MS: "0", OTEL_EXPORTER_OTLP_ENDPOINT: store.url, SERVICE_VERSION: "c0ffee" });
    await payout("under-way");
    await vi.waitFor(() => expect(payments.received).toHaveLength(1), PATIENT);

    const stopped = stop();
    await vi.waitFor(() => expect(logged("Shutting down: the readiness probe now answers 503")).toHaveLength(1), PATIENT);
    payments.answer();
    await stopped;
    await store.close();

    const [request, post, webhook] = ["POST /v1/payouts", "POST 127.0.0.1", "webhook payout.paid"].map((name) => store.spans().find((span) => span.name === name));
    expect(webhook).toMatchObject({ traceId: request?.traceId, parentSpanId: request?.spanId, failed: false });
    expect(post).toMatchObject({ parentSpanId: webhook?.spanId });
    expect(store.resources()).toContainEqual(expect.objectContaining({ "service.name": "payment-provider", "service.version": "c0ffee" }));
    expect(logged("A webhook was delivered")).toEqual([expect.objectContaining({ version: "c0ffee", trace_id: request?.traceId })]);
  });

  it("goes on, and ends in time, while the store for its traces takes everything and says nothing", async () => {
    const [payments, store] = [await startReceiver(), await startTraceStore()];
    store.behave("hang");
    const { payout, stop } = await start({ WEBHOOK_URL: payments.url, PAYOUT_DELAY_MS: "0", OTEL_EXPORTER_OTLP_ENDPOINT: store.url });
    for (let n = 0; n < 20; n += 1) expect(await payout(`payout-${n}`)).toMatchObject({ status: "pending" });
    await vi.waitFor(() => expect(logged("A webhook was delivered")).toHaveLength(20), PATIENT);

    const at = performance.now();
    await stop();
    expect(performance.now() - at).toBeLessThan(5000);
    await store.close();
  });

  it("leaves nothing running behind when it stops: no payout is settled and no session expires any more", async () => {
    const { session, payout, stop } = await start({ PAYOUT_DELAY_MS: "3600000" });
    await session("open");
    await payout("pending");
    await stop();

    expect(logged("Scheduled tasks were dropped at shutdown")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(31 * MINUTE_MS);
    await pause(100);
    expect(seen.logs.at(-1)).toMatchObject({ msg: "Stopped" });
  });
});
