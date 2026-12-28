import { Writable } from "node:stream";
import type { FastifyInstance, InjectOptions } from "fastify";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { ProviderEvent } from "../../src/domain/event.js";
import type { NewPayoutInput } from "../../src/domain/payout.js";
import type { CheckoutSession, NewSessionInput } from "../../src/domain/session.js";
import { createLogger } from "../../src/logger.js";
import { CompleteCheckout, CreateCheckoutSession, ExpireSessions, GetCheckoutSession } from "../../src/usecases/checkout-sessions.js";
import { CreatePayout, GetPayout, SettlePayout } from "../../src/usecases/payouts.js";
import type { Clock, IdGenerator, Logger, Scheduler, UseCaseDeps, WebhookQueue } from "../../src/usecases/ports.js";
import { GetEvent, GetTestMode, SetTestMode } from "../../src/usecases/test-mode.js";
import { buildApp } from "../../src/web/app.js";
import type { WebDeps } from "../../src/web/app.js";

export const API_KEY = "test-api-key-0123456789";
export const WEBHOOK_SECRET = "test-webhook-secret-0123456789";
export const PUBLIC_BASE_URL = "https://pay.example.test";
export const SUCCESS_URL = "https://shop.example.test/deposit/done";
export const CANCEL_URL = "https://shop.example.test/deposit/cancelled";

/** A clock that moves only when the test says so. */
export class TestClock implements Clock {
  constructor(private current = new Date("2026-11-01T10:00:00.000Z")) {}
  now(): Date {
    return new Date(this.current);
  }
  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
  advanceMinutes(minutes: number): void {
    this.advanceMs(minutes * 60_000);
  }
}

/** Predictable ids of the real shape: the prefix and 24 characters. */
export class SequentialIds implements IdGenerator {
  private sessions = 0;
  private payouts = 0;
  private events = 0;
  private readonly pad = (n: number): string => String(n).padStart(24, "0");
  newSessionId(): string {
    this.sessions += 1;
    return `cs_${this.pad(this.sessions)}`;
  }
  newPayoutId(): string {
    this.payouts += 1;
    return `po_${this.pad(this.payouts)}`;
  }
  newEventId(): string {
    this.events += 1;
    return `evt_${this.pad(this.events)}`;
  }
}

/** Keeps the events the use cases queue, so a test sees them without HTTP. */
export class RecordingWebhooks implements WebhookQueue {
  readonly events: ProviderEvent[] = [];
  enqueue(event: ProviderEvent): void {
    this.events.push(event);
  }
  types(): string[] {
    return this.events.map((event) => event.type);
  }
}

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

/** Holds the tasks the use cases schedule; a test runs them when it chooses. */
export class ManualScheduler implements Scheduler {
  readonly tasks: Array<{ delayMs: number; task: () => Promise<void> | void }> = [];
  after(delayMs: number, task: () => Promise<void> | void): void {
    this.tasks.push({ delayMs, task });
  }
  /** Runs and removes every task held now. */
  async runAll(): Promise<number> {
    const due = this.tasks.splice(0);
    for (const { task } of due) await task();
    return due.length;
  }
}

export interface CoreOptions {
  /** Sessions, and payouts, the store keeps at most. */
  cap?: number;
  /** How old a finished one must be before it may go. */
  keepMinutes?: number;
  /** Lifetime of a session. */
  ttlMinutes?: number;
  /** How long a payout waits before it settles. */
  payoutDelayMs?: number;
}

/** The use cases over the in-memory store, with a clock, ids and a logger the test can look into. */
export function createCore(options: CoreOptions = {}) {
  const store = new MemoryStore(options.cap, (options.keepMinutes ?? 0) * 60_000);
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const webhooks = new RecordingWebhooks();
  const scheduler = new ManualScheduler();
  const deps: UseCaseDeps = { store, clock, ids, webhooks, logger };
  const settlePayout = new SettlePayout(deps);
  const useCases = {
    createCheckoutSession: new CreateCheckoutSession(deps, options.ttlMinutes ?? 30),
    getCheckoutSession: new GetCheckoutSession(deps),
    completeCheckout: new CompleteCheckout(deps),
    expireSessions: new ExpireSessions(deps),
    createPayout: new CreatePayout(deps, scheduler, options.payoutDelayMs ?? 2000, settlePayout),
    getPayout: new GetPayout(deps),
    settlePayout,
    getEvent: new GetEvent(deps),
    getTestMode: new GetTestMode(deps),
    setTestMode: new SetTestMode(deps),
  };
  return { store, clock, ids, webhooks, scheduler, logger, deps, useCases };
}

/** A valid body for POST /v1/checkout-sessions, changed by `fields`. */
export const sessionBody = (fields: Record<string, unknown> = {}): NewSessionInput & Record<string, unknown> => ({
  amount: 1250,
  currency: "EUR",
  metadata: { depositId: "dep-1" },
  successUrl: SUCCESS_URL,
  cancelUrl: CANCEL_URL,
  ...fields,
});

/** A valid body for POST /v1/payouts, changed by `fields`. */
export const payoutBody = (fields: Record<string, unknown> = {}): NewPayoutInput & Record<string, unknown> => ({
  amount: 5000,
  currency: "EUR",
  destination: "acct-trader-1",
  metadata: { withdrawalId: "wd-1" },
  ...fields,
});

/** Opens a session through the use case and returns it. */
export async function openSession(core: ReturnType<typeof createCore>, key = "key-1", fields: Record<string, unknown> = {}): Promise<CheckoutSession> {
  const { session } = await core.useCases.createCheckoutSession.execute({ idempotencyKey: key, input: sessionBody(fields) });
  return session;
}

/** For the tests of anything else: on a busy machine the test itself makes the event loop lag. */
export const NEVER_BUSY = { maxEventLoopDelayMs: Number.POSITIVE_INFINITY };

/**
 * The whole application over the core above, driven with app.inject. It records metrics only when given `metrics`, and
 * takes the default number of requests at a time unless given `load`; it never refuses one for a lagging event loop.
 */
export async function createHarness(options: CoreOptions & Pick<WebDeps, "metrics" | "load"> = {}) {
  const core = createCore(options);
  const draining = { value: false };
  const app: FastifyInstance = buildApp({
    logger: createLogger("silent", "test"),
    useCases: core.useCases,
    apiKey: API_KEY,
    publicBaseUrl: PUBLIC_BASE_URL,
    clock: core.clock,
    health: { isDraining: () => draining.value },
    metrics: options.metrics,
    load: { ...NEVER_BUSY, ...options.load },
  });
  await app.ready();

  const auth = { authorization: `Bearer ${API_KEY}` };
  const call = (opts: InjectOptions) => app.inject(opts);
  /** An API call with the key. `key` is the Idempotency-Key. */
  const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, key?: string) =>
    app.inject({
      method,
      url,
      headers: { ...auth, ...(key ? { "idempotency-key": key } : {}) },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  /** POST /v1/checkout-sessions with the key and an Idempotency-Key. */
  const createSession = (key = "key-1", body: unknown = sessionBody()) => api("POST", "/v1/checkout-sessions", body, key);
  /** POST /v1/payouts with the key and an Idempotency-Key. */
  const createPayout = (key = "key-1", body: unknown = payoutBody()) => api("POST", "/v1/payouts", body, key);

  return { ...core, app, auth, call, api, createSession, createPayout, setDraining: (value: boolean) => (draining.value = value) };
}

/** A stream that keeps what is written to it, to read a logger's output. */
export function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}
