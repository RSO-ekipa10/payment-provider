import type { CompleteCheckout, CreateCheckoutSession, GetCheckoutSession } from "../usecases/checkout-sessions.js";
import type { GetEvent } from "../usecases/test-mode.js";

export interface UseCases {
  createCheckoutSession: CreateCheckoutSession;
  getCheckoutSession: GetCheckoutSession;
  completeCheckout: CompleteCheckout;
  getEvent: GetEvent;
}
