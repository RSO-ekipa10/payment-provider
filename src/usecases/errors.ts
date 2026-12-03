import { DomainError } from "../domain/errors.js";
import type { CheckoutSession } from "../domain/session.js";

// Errors of the use cases, free of HTTP; only src/web turns them into status codes.
export type UseCaseErrorKind = "validation" | "not_found" | "conflict" | "unavailable";

export interface FieldError {
  field: string;
  message: string;
}

export class UseCaseError extends Error {
  constructor(
    readonly kind: UseCaseErrorKind,
    /** Stable and machine-readable, e.g. "idempotency_key_reused". */
    readonly code: string,
    message: string,
    readonly fields: readonly FieldError[] = [],
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationFailed extends UseCaseError {
  constructor(fields: readonly FieldError[], message = "The request is invalid") {
    super("validation", "validation_failed", message, fields);
  }
}

export class NotFound extends UseCaseError {
  constructor(code: string, message: string) {
    super("not_found", code, message);
  }
}

export class Conflict extends UseCaseError {
  constructor(code: string, message: string) {
    super("conflict", code, message);
  }
}

/** Not now: the bounded store holds nothing but requests that are still running. */
export class Unavailable extends UseCaseError {
  constructor(code: string, message: string) {
    super("unavailable", code, message);
  }
}

/** The buyer's buttons can no longer change this session; the page shows the state it ended in. */
export class SessionNotOpen extends Conflict {
  constructor(readonly session: CheckoutSession) {
    super("session_not_open", `The payment is ${session.status} and cannot change any more`);
  }
}

/** Runs domain code; what it refuses comes out as a ValidationFailed naming the field. */
export function guardDomain<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new ValidationFailed([{ field: error.field ?? "request", message: error.message }]);
  }
}
