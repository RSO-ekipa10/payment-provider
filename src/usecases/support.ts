import { newEvent } from "../domain/event.js";
import type { EventType, ProviderEvent } from "../domain/event.js";
import { expire, isDue } from "../domain/session.js";
import type { CheckoutSession } from "../domain/session.js";
import type { UseCaseDeps } from "./ports.js";

/**
 * A session as a log line names it: the first 6 characters of its id. The whole id opens the session's payment page,
 * so it never goes into a log.
 */
export const sessionRef = (id: string): string => id.slice(0, 6);

/** Keeps a new event about the object and hands it to the webhook sender. */
export async function recordEvent(deps: UseCaseDeps, type: EventType, objectId: string): Promise<ProviderEvent> {
  const event = newEvent(type, objectId, { id: deps.ids.newEventId(), now: deps.clock.now() });
  await deps.store.saveEvent(event);
  deps.webhooks.enqueue(event);
  return event;
}

/**
 * A session whose time has run out turns "expired" the first time anyone reads it, or at the latest at the next sweep.
 * The status change is a compare-and-set, so only one caller makes it and the event goes out once.
 */
export async function expireIfDue(deps: UseCaseDeps, session: CheckoutSession): Promise<CheckoutSession> {
  if (!isDue(session, deps.clock.now())) return session;
  const expired = expire(session);
  // Someone else changed it first: theirs is the state to show.
  if (!(await deps.store.saveSession(expired, "open"))) return (await deps.store.getSession(session.id)) ?? expired;
  await recordEvent(deps, "checkout.session.expired", session.id);
  deps.logger.info({ session: sessionRef(session.id) }, "A checkout session expired");
  return expired;
}
