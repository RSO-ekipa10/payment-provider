import { Writable } from "node:stream";
import type { FastifyInstance, InjectOptions } from "fastify";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { CheckoutSession, NewSessionInput } from "../../src/domain/session.js";
import { createLogger } from "../../src/logger.js";
import { CompleteCheckout, CreateCheckoutSession, GetCheckoutSession } from "../../src/usecases/checkout-sessions.js";
import type { Clock, IdGenerator, Logger, UseCaseDeps } from "../../src/usecases/ports.js";
import { buildApp } from "../../src/web/app.js";

export const API_KEY = "test-api-key-0123456789";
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
  private readonly pad = (n: number): string => String(n).padStart(24, "0");
  newSessionId(): string {
    this.sessions += 1;
    return `cs_${this.pad(this.sessions)}`;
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

export interface CoreOptions {
  /** Sessions the store keeps at most. */
  cap?: number;
  /** Lifetime of a session. */
  ttlMinutes?: number;
}

/** The use cases over the in-memory store, with a clock, ids and a logger the test can look into. */
export function createCore(options: CoreOptions = {}) {
  const store = new MemoryStore(options.cap);
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const deps: UseCaseDeps = { store, clock, ids, logger };
  const useCases = {
    createCheckoutSession: new CreateCheckoutSession(deps, options.ttlMinutes ?? 30),
    getCheckoutSession: new GetCheckoutSession(deps),
    completeCheckout: new CompleteCheckout(deps),
  };
  return { store, clock, ids, logger, deps, useCases };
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

/** Opens a session through the use case and returns it. */
export async function openSession(core: ReturnType<typeof createCore>, key = "key-1", fields: Record<string, unknown> = {}): Promise<CheckoutSession> {
  const { session } = await core.useCases.createCheckoutSession.execute({ idempotencyKey: key, input: sessionBody(fields) });
  return session;
}

/** The whole application over the core above, driven with app.inject. */
export async function createHarness(options: CoreOptions = {}) {
  const core = createCore(options);
  const draining = { value: false };
  const app: FastifyInstance = buildApp({
    logger: createLogger("silent"),
    useCases: core.useCases,
    apiKey: API_KEY,
    publicBaseUrl: PUBLIC_BASE_URL,
    health: { isDraining: () => draining.value },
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

  return { ...core, app, auth, call, api, createSession, setDraining: (value: boolean) => (draining.value = value) };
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
