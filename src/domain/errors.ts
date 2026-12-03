/** What the domain refuses, each with a stable code; the use cases turn them into errors a caller can act on. */
export type DomainErrorCode =
  | "invalid_amount"
  | "invalid_currency"
  | "invalid_metadata"
  | "invalid_url"
  | "invalid_destination"
  | "invalid_idempotency_key"
  | "invalid_state";

export class DomainError extends Error {
  override name = "DomainError";

  constructor(
    readonly code: DomainErrorCode,
    message: string,
    /** The request field at fault, when there is one. */
    readonly field?: string,
  ) {
    super(message);
  }
}
