import { expire, isDue } from "../domain/session.js";
import type { CheckoutSession } from "../domain/session.js";
import type { UseCaseDeps } from "./ports.js";

/**
 * A session as a log line names it: the first 6 characters of its id. The whole id opens the session's payment page,
 * so it never goes into a log.
 */
export const sessionRef = (id: string): string => id.slice(0, 6);

/**
 * A session whose time has run out turns "expired" the first time anyone reads it. The status change is a
 * compare-and-set, so only one reader makes it.
 */
export async function expireIfDue(deps: UseCaseDeps, session: CheckoutSession): Promise<CheckoutSession> {
  if (!isDue(session, deps.clock.now())) return session;
  const expired = expire(session);
  // Someone else changed it first: theirs is the state to show.
  if (!(await deps.store.saveSession(expired, "open"))) return (await deps.store.getSession(session.id)) ?? expired;
  deps.logger.info({ session: sessionRef(session.id) }, "A checkout session expired");
  return expired;
}
