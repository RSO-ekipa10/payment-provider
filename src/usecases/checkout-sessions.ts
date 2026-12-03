import { fingerprint } from "../domain/idempotency.js";
import { validateIdempotencyKey } from "../domain/input.js";
import { complete, decline, newSession } from "../domain/session.js";
import type { CheckoutSession, NewSessionInput } from "../domain/session.js";
import { Conflict, NotFound, SessionNotOpen, Unavailable, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { expireIfDue, recordEvent, sessionRef } from "./support.js";

export interface CreatedSession {
  session: CheckoutSession;
  /** The same Idempotency-Key and body came before, and this is the session made then. */
  replayed: boolean;
}

const sessionNotFound = (): NotFound => new NotFound("session_not_found", "No such checkout session");

/** POST /v1/checkout-sessions */
export class CreateCheckoutSession {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly ttlMinutes: number,
  ) {}

  async execute(request: { idempotencyKey: unknown; input: NewSessionInput }): Promise<CreatedSession> {
    const { store, clock, ids, logger } = this.deps;
    const key = guardDomain(() => validateIdempotencyKey(request.idempotencyKey));
    const session = guardDomain(() => newSession(request.input, { id: ids.newSessionId(), now: clock.now(), ttlMinutes: this.ttlMinutes }));
    // Two requests are the same when every field the caller chose is, after the domain has normalized it.
    const { amount, currency, metadata, successUrl, cancelUrl } = session;
    const result = await store.createSession(key, fingerprint({ amount, currency, metadata, successUrl, cancelUrl }), session);

    switch (result.kind) {
      case "created":
        logger.info({ session: sessionRef(session.id), amount, currency }, "A checkout session was created");
        return { session: result.value, replayed: false };
      case "replayed":
        return { session: await expireIfDue(this.deps, result.value), replayed: true };
      case "mismatch":
        throw new Conflict("idempotency_key_reused", "This Idempotency-Key was used for a request with another body");
      case "full":
        throw new Unavailable("capacity_exceeded", "The provider holds too many open payments; try again later");
    }
  }
}

/** GET /v1/checkout-sessions/{id} */
export class GetCheckoutSession {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(id: string): Promise<CheckoutSession> {
    const session = await this.deps.store.getSession(id);
    if (session === null) throw sessionNotFound();
    return expireIfDue(this.deps, session);
  }
}

export type CheckoutOutcome = "completed" | "declined";

/** The buyer's two buttons. Only an open session changes; any other answers SessionNotOpen with its final state. */
export class CompleteCheckout {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(request: { id: string; outcome: CheckoutOutcome }): Promise<CheckoutSession> {
    const { store, logger } = this.deps;
    const found = await store.getSession(request.id);
    if (found === null) throw sessionNotFound();
    // A session past its time is expired first, so it is never paid late.
    const session = await expireIfDue(this.deps, found);
    if (session.status !== "open") throw new SessionNotOpen(session);

    const ended = request.outcome === "completed" ? complete(session) : decline(session);
    if (!(await store.saveSession(ended, "open"))) {
      // Two clicks at once: the other one won, and its result is what the buyer sees.
      throw new SessionNotOpen((await store.getSession(request.id)) ?? session);
    }
    await recordEvent(this.deps, request.outcome === "completed" ? "checkout.session.completed" : "checkout.session.declined", ended.id);
    logger.info({ session: sessionRef(ended.id), outcome: request.outcome }, "A checkout session ended");
    return ended;
  }
}

/** The sweep: every open session past its time becomes "expired", with its event. Returns how many it expired. */
export class ExpireSessions {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(): Promise<number> {
    let expired = 0;
    for (const session of await this.deps.store.dueSessions(this.deps.clock.now())) {
      if ((await expireIfDue(this.deps, session)).status === "expired") expired += 1;
    }
    return expired;
  }
}
