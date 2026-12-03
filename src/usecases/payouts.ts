import { fingerprint } from "../domain/idempotency.js";
import { validateIdempotencyKey } from "../domain/input.js";
import { newPayout, settle } from "../domain/payout.js";
import type { NewPayoutInput, Payout } from "../domain/payout.js";
import { Conflict, NotFound, Unavailable, guardDomain } from "./errors.js";
import type { Scheduler, UseCaseDeps } from "./ports.js";
import { recordEvent } from "./support.js";

/**
 * A pending payout ends: paid, or failed for the reason "declined" when the test mode declines payouts at this moment
 * (not when the payout was made). A payout that is no longer pending stays as it is.
 */
export class SettlePayout {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(id: string): Promise<void> {
    const { store, clock, logger } = this.deps;
    const payout = await store.getPayout(id);
    if (payout?.status !== "pending") return;
    const { declinePayouts } = await store.getTestMode();
    const settled = settle(payout, declinePayouts, clock.now());
    if (!(await store.savePayout(settled, "pending"))) return;
    await recordEvent(this.deps, settled.status === "paid" ? "payout.paid" : "payout.failed", settled.id);
    logger.info({ payoutId: settled.id, status: settled.status }, "A payout ended");
  }
}

export interface CreatedPayout {
  payout: Payout;
  /** The same Idempotency-Key and body came before, and this is the payout made then. */
  replayed: boolean;
}

/** POST /v1/payouts: keeps a pending payout and settles it `settleAfterMs` later. */
export class CreatePayout {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly scheduler: Scheduler,
    private readonly settleAfterMs: number,
    private readonly settlement: SettlePayout,
  ) {}

  async execute(request: { idempotencyKey: unknown; input: NewPayoutInput }): Promise<CreatedPayout> {
    const { store, clock, ids, logger } = this.deps;
    const key = guardDomain(() => validateIdempotencyKey(request.idempotencyKey));
    const payout = guardDomain(() => newPayout(request.input, { id: ids.newPayoutId(), now: clock.now() }));
    const { amount, currency, destination, metadata } = payout;
    const result = await store.createPayout(key, fingerprint({ amount, currency, destination, metadata }), payout);

    switch (result.kind) {
      case "created":
        // Only a new payout is settled: a repeat must not pay twice.
        this.scheduler.after(this.settleAfterMs, () => this.settlement.execute(payout.id));
        logger.info({ payoutId: payout.id, amount, currency }, "A payout was created");
        return { payout: result.value, replayed: false };
      case "replayed":
        return { payout: result.value, replayed: true };
      case "mismatch":
        throw new Conflict("idempotency_key_reused", "This Idempotency-Key was used for a request with another body");
      case "full":
        throw new Unavailable("capacity_exceeded", "The provider holds too many pending payouts; try again later");
    }
  }
}

/** GET /v1/payouts/{id} */
export class GetPayout {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(id: string): Promise<Payout> {
    const payout = await this.deps.store.getPayout(id);
    if (payout === null) throw new NotFound("payout_not_found", "No such payout");
    return payout;
  }
}
