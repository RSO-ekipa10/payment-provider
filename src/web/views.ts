import type { Payout } from "../domain/payout.js";
import type { CheckoutSession } from "../domain/session.js";
import type { StoredEvent } from "../usecases/ports.js";

// The JSON the API answers with: dates as ISO text, and an "object" field naming the kind.

export const checkoutUrl = (publicBaseUrl: string, sessionId: string): string => `${publicBaseUrl}/checkout/${encodeURIComponent(sessionId)}`;

export function sessionView(session: CheckoutSession, publicBaseUrl: string) {
  const { id, status, amount, currency, metadata, successUrl, cancelUrl, createdAt, expiresAt } = session;
  return {
    id,
    object: "checkout_session" as const,
    url: checkoutUrl(publicBaseUrl, id),
    status,
    amount,
    currency,
    metadata,
    successUrl,
    cancelUrl,
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

const isoOrNull = (date: Date | null): string | null => date?.toISOString() ?? null;

export function payoutView(payout: Payout) {
  const { id, status, amount, currency, destination, metadata, failureReason, createdAt, settledAt } = payout;
  return {
    id,
    object: "payout" as const,
    status,
    amount,
    currency,
    destination,
    metadata,
    failureReason,
    createdAt: createdAt.toISOString(),
    settledAt: isoOrNull(settledAt),
  };
}

export function eventView({ event, delivery }: StoredEvent) {
  return {
    id: event.id,
    type: event.type,
    created: event.created.toISOString(),
    data: { object: event.data.object, id: event.data.id },
    delivery: {
      status: delivery.status,
      attempts: delivery.attempts,
      lastStatus: delivery.lastStatus,
      lastError: delivery.lastError,
      lastAttemptAt: isoOrNull(delivery.lastAttemptAt),
      nextAttemptAt: isoOrNull(delivery.nextAttemptAt),
    },
  };
}
