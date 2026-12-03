import { DomainError } from "./errors.js";

// What a caller may send. The routes check the JSON first (src/web/schemas.ts) and the domain checks again, so the
// rules hold for every caller of a use case, not just the HTTP one.

/** Whole cents, from 0.01 to 10 000.00, in the one currency there is. */
export const MIN_AMOUNT = 1;
export const MAX_AMOUNT = 1_000_000;
export const CURRENCIES = ["EUR"] as const;
export type Currency = (typeof CURRENCIES)[number];

export const MAX_METADATA_KEYS = 10;
export const MAX_METADATA_LENGTH = 200;
export const MAX_DESTINATION_LENGTH = 200;
export const MAX_URL_LENGTH = 2048;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

const IDEMPOTENCY_KEY = new RegExp(`^[A-Za-z0-9_.:-]{1,${MAX_IDEMPOTENCY_KEY_LENGTH}}$`);
// Printable ASCII and nothing else: a return URL goes into a Location header as it is.
const PRINTABLE_ASCII = /^[\x21-\x7E]+$/;

export function validateAmount(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= MIN_AMOUNT && value <= MAX_AMOUNT) return value;
  throw new DomainError("invalid_amount", `amount must be a whole number of cents from ${MIN_AMOUNT} to ${MAX_AMOUNT}`, "amount");
}

export function validateCurrency(value: unknown): Currency {
  const currency = CURRENCIES.find((known) => known === value);
  if (currency !== undefined) return currency;
  throw new DomainError("invalid_currency", `currency must be one of: ${CURRENCIES.join(", ")}`, "currency");
}

/** Text to text, up to 10 entries; a key has 1 to 200 characters, a value up to 200. A missing map is an empty one. */
export function validateMetadata(value: unknown): Readonly<Record<string, string>> {
  const refuse = (message: string): never => {
    throw new DomainError("invalid_metadata", message, "metadata");
  };
  if (value === undefined) return Object.freeze({});
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("metadata must be an object of text values");
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_KEYS) refuse(`metadata may hold at most ${MAX_METADATA_KEYS} keys`);
  for (const [key, text] of entries) {
    if (key.length < 1 || key.length > MAX_METADATA_LENGTH) refuse(`a metadata key has 1 to ${MAX_METADATA_LENGTH} characters`);
    // Only the start of a long key goes into the message.
    if (typeof text !== "string" || text.length > MAX_METADATA_LENGTH) {
      refuse(`metadata "${key.slice(0, 40)}" must be text of at most ${MAX_METADATA_LENGTH} characters`);
    }
  }
  return Object.freeze(Object.fromEntries(entries) as Record<string, string>);
}

/** Where the payment page sends the buyer next: http or https, printable ASCII, no login in it. */
export function validateReturnUrl(value: unknown, field: string): string {
  const refuse = (reason: string): never => {
    throw new DomainError("invalid_url", `${field} ${reason}`, field);
  };
  if (typeof value !== "string" || value === "") return refuse("must be an http or https URL");
  if (value.length > MAX_URL_LENGTH) return refuse(`must have at most ${MAX_URL_LENGTH} characters`);
  if (!PRINTABLE_ASCII.test(value)) return refuse("must be printable ASCII (percent-encode anything else)");
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return refuse("must be an http or https URL");
  if (url.username !== "" || url.password !== "") return refuse("must not contain a user name or password");
  return value;
}

/** The account a payout goes to: 1 to 200 characters without control characters. */
export function validateDestination(value: unknown): string {
  if (typeof value === "string" && value.length >= 1 && value.length <= MAX_DESTINATION_LENGTH && !/\p{Cc}/u.test(value)) return value;
  throw new DomainError("invalid_destination", `destination must be an account id of 1 to ${MAX_DESTINATION_LENGTH} characters`, "destination");
}

/** The Idempotency-Key header: 1 to 255 of the letters, digits and . _ : - */
export function validateIdempotencyKey(value: unknown): string {
  if (typeof value === "string" && IDEMPOTENCY_KEY.test(value)) return value;
  throw new DomainError(
    "invalid_idempotency_key",
    `Idempotency-Key is required: 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} letters, digits and . _ : -`,
    "Idempotency-Key",
  );
}
