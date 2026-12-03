import type { CheckoutSession, SessionStatus } from "../domain/session.js";

// What the use cases need from outside; the adapters implement it.

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** "cs_" and 24 random base64url characters. */
  newSessionId(): string;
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

/**
 * The provider's state. Each method is atomic towards the others, so two requests with one key never make two
 * resources. The adapter is bounded: to make room it drops the oldest finished resource together with its key.
 */
export interface Store {
  /** Stores the session under the key, unless the key was used: then the earlier session, or "mismatch". */
  createSession(key: string, fingerprint: string, session: CheckoutSession): Promise<Created<CheckoutSession>>;
  getSession(id: string): Promise<CheckoutSession | null>;
  /** Replaces the session only while it still has the status `expected`; false when it changed meanwhile or is gone. */
  saveSession(session: CheckoutSession, expected: SessionStatus): Promise<boolean>;
}

/** What the use cases of the requests need. */
export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
