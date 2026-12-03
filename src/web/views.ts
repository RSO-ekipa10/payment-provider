import type { CheckoutSession } from "../domain/session.js";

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
