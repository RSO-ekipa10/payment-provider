import { DomainError } from "./errors.js";
import { validateAmount, validateCurrency, validateMetadata, validateReturnUrl } from "./input.js";
import type { Currency } from "./input.js";

/** A session starts open and ends completed, declined or expired; those three are final. */
export type SessionStatus = "open" | "completed" | "declined" | "expired";

export interface CheckoutSession {
  /** "cs_" and 24 random base64url characters; whoever holds it can open the payment page. */
  id: string;
  status: SessionStatus;
  /** Whole cents. */
  amount: number;
  currency: Currency;
  metadata: Readonly<Record<string, string>>;
  successUrl: string;
  cancelUrl: string;
  createdAt: Date;
  expiresAt: Date;
}

/** The caller's fields as they arrived; newSession checks each one. */
export interface NewSessionInput {
  amount: unknown;
  currency: unknown;
  metadata?: unknown;
  successUrl: unknown;
  cancelUrl: unknown;
}

export function newSession(input: NewSessionInput, context: { id: string; now: Date; ttlMinutes: number }): CheckoutSession {
  const { id, now, ttlMinutes } = context;
  return {
    id,
    status: "open",
    amount: validateAmount(input.amount),
    currency: validateCurrency(input.currency),
    metadata: validateMetadata(input.metadata),
    successUrl: validateReturnUrl(input.successUrl, "successUrl"),
    cancelUrl: validateReturnUrl(input.cancelUrl, "cancelUrl"),
    createdAt: now,
    expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
  };
}

/** An open session whose time has run out, which still has to be turned into "expired". */
export function isDue(session: CheckoutSession, now: Date): boolean {
  return session.status === "open" && now.getTime() >= session.expiresAt.getTime();
}

/** The one way out of "open"; a final state never changes again. */
function endOpen(session: CheckoutSession, status: Exclude<SessionStatus, "open">): CheckoutSession {
  if (session.status !== "open") throw new DomainError("invalid_state", `The session is ${session.status} and cannot change any more`);
  return { ...session, status };
}

/** The buyer paid. */
export const complete = (session: CheckoutSession): CheckoutSession => endOpen(session, "completed");

/** The buyer declined. */
export const decline = (session: CheckoutSession): CheckoutSession => endOpen(session, "declined");

/** Nobody answered before expiresAt. */
export const expire = (session: CheckoutSession): CheckoutSession => endOpen(session, "expired");
