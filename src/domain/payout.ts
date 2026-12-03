import { DomainError } from "./errors.js";
import { validateAmount, validateCurrency, validateDestination, validateMetadata } from "./input.js";
import type { Currency } from "./input.js";

/** A payout starts pending and ends paid or failed; those two are final. */
export type PayoutStatus = "pending" | "paid" | "failed";

/** The one way a payout fails here: the test mode declines it. */
export type PayoutFailureReason = "declined";

export interface Payout {
  /** "po_" and 24 random base64url characters. */
  id: string;
  status: PayoutStatus;
  /** Whole cents. */
  amount: number;
  currency: Currency;
  /** The receiving account, named as the caller names it. */
  destination: string;
  metadata: Readonly<Record<string, string>>;
  failureReason: PayoutFailureReason | null;
  createdAt: Date;
  /** When it became paid or failed. */
  settledAt: Date | null;
}

/** The caller's fields as they arrived; newPayout checks each one. */
export interface NewPayoutInput {
  amount: unknown;
  currency: unknown;
  destination: unknown;
  metadata?: unknown;
}

export function newPayout(input: NewPayoutInput, context: { id: string; now: Date }): Payout {
  return {
    id: context.id,
    status: "pending",
    amount: validateAmount(input.amount),
    currency: validateCurrency(input.currency),
    destination: validateDestination(input.destination),
    metadata: validateMetadata(input.metadata),
    failureReason: null,
    createdAt: context.now,
    settledAt: null,
  };
}

/** The payout ends: paid, or failed for the reason "declined" when the test mode declines it. */
export function settle(payout: Payout, declined: boolean, now: Date): Payout {
  if (payout.status !== "pending") throw new DomainError("invalid_state", `The payout is ${payout.status} and cannot change any more`);
  return declined ? { ...payout, status: "failed", failureReason: "declined", settledAt: now } : { ...payout, status: "paid", settledAt: now };
}
