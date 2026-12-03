import type { CreateCheckoutSession, GetCheckoutSession } from "../usecases/checkout-sessions.js";

export interface UseCases {
  createCheckoutSession: CreateCheckoutSession;
  getCheckoutSession: GetCheckoutSession;
}
