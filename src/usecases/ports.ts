import type { Delivery, ProviderEvent } from "../domain/event.js";
import type { Payout, PayoutStatus } from "../domain/payout.js";
import type { CheckoutSession, SessionStatus } from "../domain/session.js";

// What the use cases need from outside; the adapters implement it.

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** "cs_" and 24 random base64url characters. */
  newSessionId(): string;
  /** "po_" and 24 random base64url characters. */
  newPayoutId(): string;
  /** "evt_" and 24 random base64url characters. */
  newEventId(): string;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

/**
 * How an idempotent create ended: a new resource, a repeat of an earlier request (the resource as it is now), a key
 * that an earlier request with another body used, or a store full of resources that are still running.
 */
export type Created<T> = { kind: "created" | "replayed"; value: T } | { kind: "mismatch" } | { kind: "full" };

export interface TestMode {
  /** While true, every payout that settles fails with the reason "declined". */
  declinePayouts: boolean;
}

/** An event as the store keeps it, with how far its delivery has got. */
export interface StoredEvent {
  event: ProviderEvent;
  delivery: Delivery;
}

/**
 * The provider's state. Each method is atomic towards the others, so two requests with one key never make two
 * resources. The adapter is bounded, sessions and payouts each on their own: to make room it drops the oldest finished
 * one with its key and its events.
 */
export interface Store {
  /** Stores the session under the key, unless the key was used: then the earlier session, or "mismatch". */
  createSession(key: string, fingerprint: string, session: CheckoutSession): Promise<Created<CheckoutSession>>;
  getSession(id: string): Promise<CheckoutSession | null>;
  /** Replaces the session only while it still has the status `expected`; false when it changed meanwhile or is gone. */
  saveSession(session: CheckoutSession, expected: SessionStatus): Promise<boolean>;
  /** The open sessions whose expiresAt is at or before `now`. */
  dueSessions(now: Date): Promise<CheckoutSession[]>;

  createPayout(key: string, fingerprint: string, payout: Payout): Promise<Created<Payout>>;
  getPayout(id: string): Promise<Payout | null>;
  /** Replaces the payout only while it still has the status `expected`; false when it changed meanwhile or is gone. */
  savePayout(payout: Payout, expected: PayoutStatus): Promise<boolean>;

  /** Keeps the event with a delivery that has not started. */
  saveEvent(event: ProviderEvent): Promise<void>;
  getEvent(id: string): Promise<StoredEvent | null>;
  /** Records how far an event's delivery has got; an event that is gone is skipped. */
  setDelivery(eventId: string, delivery: Delivery): Promise<void>;

  getTestMode(): Promise<TestMode>;
  setTestMode(mode: TestMode): Promise<void>;
}

/** Runs a task once, later: timers in production, a hand-driven list in the tests. */
export interface Scheduler {
  after(delayMs: number, task: () => Promise<void> | void): void;
}

/** Hands an event to the webhook sender, which works in the background: it never throws and never makes the caller wait. */
export interface WebhookQueue {
  enqueue(event: ProviderEvent): void;
}

/** What the use cases of the requests and of the background jobs need. */
export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  webhooks: WebhookQueue;
  logger: Logger;
}
