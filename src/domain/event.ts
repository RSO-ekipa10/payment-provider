/** What the provider tells the webhook URL about. */
export const EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.declined",
  "checkout.session.expired",
  "payout.paid",
  "payout.failed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export type EventObject = "checkout_session" | "payout";

/**
 * A thin event, as the big providers send them: what happened, and to which object. The receiver reads the object back
 * through the API, so an event replayed or made up carries no state of its own.
 */
export interface ProviderEvent {
  /** "evt_" and 24 random base64url characters. */
  id: string;
  type: EventType;
  created: Date;
  data: { object: EventObject; id: string };
}

export const objectOf = (type: EventType): EventObject => (type.startsWith("payout.") ? "payout" : "checkout_session");

export function newEvent(type: EventType, objectId: string, context: { id: string; now: Date }): ProviderEvent {
  return { id: context.id, type, created: context.now, data: { object: objectOf(type), id: objectId } };
}

/**
 * The text that is signed and sent as the body: a fixed key order, no spaces. A receiver checks the signature over the
 * bytes it received, never over a copy it parsed and serialized again.
 */
export function eventBody({ id, type, created, data }: ProviderEvent): string {
  return JSON.stringify({ id, type, created: created.toISOString(), data: { object: data.object, id: data.id } });
}

/** How far the delivery of one event to the webhook URL has got. */
export interface Delivery {
  /** pending while attempts go on or have not started, delivered after a 2xx, failed once the last attempt failed. */
  status: "pending" | "delivered" | "failed";
  attempts: number;
  /** The HTTP status of the last attempt; null before the first and when it got no answer. */
  lastStatus: number | null;
  /** Why the last attempt got no answer, as a short name such as "TimeoutError". */
  lastError: string | null;
  lastAttemptAt: Date | null;
  /** When the next attempt starts, while one is waiting. */
  nextAttemptAt: Date | null;
}

export const initialDelivery = (): Delivery => ({
  status: "pending",
  attempts: 0,
  lastStatus: null,
  lastError: null,
  lastAttemptAt: null,
  nextAttemptAt: null,
});
