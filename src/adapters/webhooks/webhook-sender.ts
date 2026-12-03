import { eventBody, initialDelivery } from "../../domain/event.js";
import type { Delivery, ProviderEvent } from "../../domain/event.js";
import { SIGNATURE_HEADER, signatureHeader } from "../../domain/signature.js";
import type { Clock, Logger, WebhookQueue } from "../../usecases/ports.js";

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
  /** Attempts in all, the first one included. */
  maxAttempts?: number;
  /** The wait after the first failure; each further wait is twice the one before. */
  baseDelayMs?: number;
  /** The limit of one attempt. */
  timeoutMs?: number;
}

export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_TIMEOUT_MS = 5000;

/** Why an attempt got no answer, as a short name; never the message, which may hold the address. */
function failureName(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") return cause.code;
  return error instanceof Error ? error.name : "UnknownError";
}

const isSuccess = (status: number | null): boolean => status !== null && status >= 200 && status < 300;

/**
 * Delivers the events in the background. A status other than 2xx, a network error or a timeout is retried after 1 s,
 * 2 s, 4 s and so on, up to `maxAttempts` attempts; then the event is given up with an error in the log. Each attempt
 * is signed with its own time, so a late retry is not taken for a replay. The events of one object (a session or a
 * payout) go out one after the other in the order they came: the next waits until the one before is delivered or
 * given up. Events of different objects never wait for each other. All of it lives in memory; a restart drops it.
 */
export class WebhookSender implements WebhookQueue {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  /** Per object, the end of its line of deliveries. */
  private readonly lines = new Map<string, Promise<void>>();
  /** The wake-up of every retry that is waiting. */
  private readonly waiting = new Set<() => void>();
  private stopped = false;

  constructor(private readonly options: WebhookSenderOptions) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  enqueue(event: ProviderEvent): void {
    const { logger } = this.options;
    if (this.stopped) {
      logger.warn({ eventId: event.id, type: event.type }, "The webhook sender has stopped; this event is not sent");
      return;
    }
    const object = event.data.id;
    const line: Promise<void> = (this.lines.get(object) ?? Promise.resolve())
      .then(() => this.deliver(event))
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

  private async attempt(body: string, at: Date): Promise<{ status: number | null; failure: string | null }> {
    const { url, secret, post } = this.options;
    const headers = { "content-type": "application/json", [SIGNATURE_HEADER]: signatureHeader(secret, Math.floor(at.getTime() / 1000), body) };
    try {
      const { status } = await post({ url, headers, body, timeoutMs: this.timeoutMs });
      return { status, failure: null };
    } catch (error) {
      return { status: null, failure: failureName(error) };
    }
  }

  private async deliver(event: ProviderEvent): Promise<void> {
    const { clock, logger, report } = this.options;
    // Made once: every attempt sends the same bytes, only the signature time changes.
    const body = eventBody(event);
    const about = { eventId: event.id, type: event.type };
    let delivery = initialDelivery();
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (this.stopped) return this.notSent(event, delivery.attempts);
      const startedAt = clock.now();
      const { status, failure } = await this.attempt(body, startedAt);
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
      const waitMs = this.baseDelayMs * 2 ** (attempt - 1);
      report(event.id, { ...delivery, status: "pending", nextAttemptAt: new Date(clock.now().getTime() + waitMs) });
      logger.warn({ ...about, attempt, lastStatus: status, failure, retryInMs: waitMs }, "A webhook attempt failed and will be repeated");
      await this.wait(waitMs);
    }
  }
}
