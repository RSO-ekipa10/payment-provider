import { trace } from "@opentelemetry/api";
import { eventBody, initialDelivery } from "../../domain/event.js";
import type { Delivery, ProviderEvent } from "../../domain/event.js";
import { SIGNATURE_HEADER, signatureHeader } from "../../domain/signature.js";
import type { Clock, Logger, WebhookQueue } from "../../usecases/ports.js";
import { inSpan, markFailed } from "../tracing/span.js";
import { inTraceOf } from "./trace.js";

export interface PostRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/** One POST to the webhook URL: fetch-post.ts in production, a fake in most tests. */
export type PostFn = (request: PostRequest) => Promise<{ status: number }>;

export interface WebhookSenderOptions {
  url: string;
  /** Signs each request; never logged. */
  secret: string;
  post: PostFn;
  clock: Clock;
  logger: Logger;
  /** Hears after every attempt how far the delivery has got; the store keeps it for GET /v1/events/{id}. */
  report: (eventId: string, delivery: Delivery) => void;
  /** The `traceparent` kept with the event's session or payout: its webhooks belong to that trace. */
  traceOf?: (objectId: string) => string | null;
  /** Attempts in all, the first one included. */
  maxAttempts?: number;
  /** The longest wait after the first failure; it doubles with each further one. */
  baseDelayMs?: number;
  /** The limit of one attempt. */
  timeoutMs?: number;
  /** How many attempts may be under way at once; a wait for a retry is none. */
  concurrency?: number;
  /** From 0 to 1; shortens the waits. */
  random?: () => number;
}

export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 5000;
/** payments reads the object of every event back, from the 20 calls at once that its users' deposits and payouts need too. */
export const DEFAULT_CONCURRENCY = 5;

/** Why an attempt got no answer, as a short name; never the message, which may hold the address. */
function failureName(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") return cause.code;
  return error instanceof Error ? error.name : "UnknownError";
}

interface Attempt {
  startedAt: Date;
  /** Null when it got no answer; `failure` then says why. */
  status: number | null;
  failure: string | null;
}

const isSuccess = (status: number | null): boolean => status !== null && status >= 200 && status < 300;

/**
 * Delivers the events in the background. A status other than 2xx, a network error or a timeout is retried after 1 s,
 * 2 s, 4 s and so on, up to `maxAttempts` attempts; then the event is given up with an error in the log. Each wait is
 * shortened by up to half at random, so events that failed together do not come back together. Each attempt is signed
 * with its own time, so a late retry is not taken for a replay. The events of one object (a session or a payout) go out
 * one after the other in the order they came: the next waits until the one before is delivered or given up. Events of
 * different objects wait for each other only while `concurrency` attempts are under way: one sweep can expire thousands
 * of sessions, and the receiver refuses what is too much for it. All of it lives in memory; a restart drops it.
 */
export class WebhookSender implements WebhookQueue {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly random: () => number;
  /** Attempts under way, and those that wait for one of them to end. */
  private underWay = 0;
  private readonly turns: Array<() => void> = [];
  /** Per object, the end of its line of deliveries. */
  private readonly lines = new Map<string, Promise<void>>();
  /** The wake-up of every retry that is waiting. */
  private readonly waiting = new Set<() => void>();
  private stopped = false;

  constructor(private readonly options: WebhookSenderOptions) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.random = options.random ?? Math.random;
  }

  enqueue(event: ProviderEvent): void {
    const { logger } = this.options;
    if (this.stopped) {
      logger.warn({ eventId: event.id, type: event.type }, "The webhook sender has stopped; this event is not sent");
      return;
    }
    const object = event.data.id;
    // Asked now: the store may drop the object before its last attempt.
    const traceparent = this.options.traceOf?.(object) ?? null;
    const line: Promise<void> = (this.lines.get(object) ?? Promise.resolve())
      .then(() => inTraceOf(traceparent, () => this.deliver(event)))
      .catch((error: unknown) => logger.error({ eventId: event.id, type: event.type, failure: failureName(error) }, "Delivering a webhook crashed"))
      .then(() => {
        // The last one out closes the line.
        if (this.lines.get(object) === line) this.lines.delete(object);
      });
    this.lines.set(object, line);
  }

  /** How many objects have events queued, waiting for a retry or in flight. */
  pending(): number {
    return this.lines.size;
  }

  /**
   * Stops: waiting retries are dropped with a log line, an attempt in flight runs to its end (at most the attempt
   * timeout) and is not repeated, and nothing new is taken.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const wake of this.waiting) wake();
    this.waiting.clear();
    await Promise.all(this.lines.values());
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      // A waiting retry must not keep a stopping process alive.
      timer.unref();
      this.waiting.add(wake);
    });
  }

  private notSent(event: ProviderEvent, attempts: number): void {
    this.options.logger.warn({ eventId: event.id, type: event.type, attempts }, "A webhook was not delivered: the service is stopping");
  }

  /** Runs `work` as soon as fewer than `concurrency` others run; those that wait go in the order they came. */
  private async inTurn<T>(work: () => Promise<T> | T): Promise<T> {
    if (this.underWay < this.concurrency) this.underWay += 1;
    else await new Promise<void>((resolve) => this.turns.push(resolve));
    try {
      return await work();
    } finally {
      // The place goes straight to the next one, so nobody who comes in between can take it.
      const next = this.turns.shift();
      if (next === undefined) this.underWay -= 1;
      else next();
    }
  }

  private async attempt(body: string): Promise<Attempt> {
    const { url, secret, post, clock } = this.options;
    const startedAt = clock.now();
    const headers = { "content-type": "application/json", [SIGNATURE_HEADER]: signatureHeader(secret, Math.floor(startedAt.getTime() / 1000), body) };
    try {
      const { status } = await post({ url, headers, body, timeoutMs: this.timeoutMs });
      return { startedAt, status, failure: null };
    } catch (error) {
      return { startedAt, status: null, failure: failureName(error) };
    }
  }

  /** An attempt with a span of its own around that of the POST, which knows neither the event nor how often it was sent. */
  private tracedAttempt({ type }: ProviderEvent, body: string, attempt: number): Promise<Attempt> {
    const attributes = attempt === 1 ? {} : { "http.request.resend_count": attempt - 1 };
    return inSpan(`webhook ${type}`, { attributes }, async () => {
      const span = trace.getActiveSpan();
      const made = await this.attempt(body);
      if (span !== undefined && !isSuccess(made.status)) markFailed(span, made.failure ?? String(made.status));
      return made;
    });
  }

  private async deliver(event: ProviderEvent): Promise<void> {
    const { clock, logger, report } = this.options;
    // Made once: every attempt sends the same bytes, only the signature time changes.
    const body = eventBody(event);
    const about = { eventId: event.id, type: event.type };
    let delivery = initialDelivery();
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      // stop() may come while this waits for its turn, and the signature needs the time it really goes out.
      const made = await this.inTurn(() => (this.stopped ? null : this.tracedAttempt(event, body, attempt)));
      if (made === null) return this.notSent(event, delivery.attempts);
      const { startedAt, status, failure } = made;
      delivery = { ...delivery, attempts: attempt, lastStatus: status, lastError: failure, lastAttemptAt: startedAt, nextAttemptAt: null };

      if (isSuccess(status)) {
        report(event.id, { ...delivery, status: "delivered" });
        logger.info({ ...about, attempts: attempt }, "A webhook was delivered");
        return;
      }
      if (attempt === this.maxAttempts) {
        report(event.id, { ...delivery, status: "failed" });
        logger.error({ ...about, attempts: attempt, lastStatus: status, failure }, "A webhook was given up after its last attempt");
        return;
      }
      // stop() may have come during the attempt and has woken the waits there were; one started now would hold it up
      // for up to a minute, past the hard exit of the shutdown.
      if (this.stopped) return this.notSent(event, attempt);
      const waitMs = Math.round(this.baseDelayMs * 2 ** (attempt - 1) * (0.5 + this.random() / 2));
      report(event.id, { ...delivery, status: "pending", nextAttemptAt: new Date(clock.now().getTime() + waitMs) });
      logger.warn({ ...about, attempt, lastStatus: status, failure, retryInMs: waitMs }, "A webhook attempt failed and will be repeated");
      await this.wait(waitMs);
    }
  }
}
