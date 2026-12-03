import { createHmac, timingSafeEqual } from "node:crypto";

/** The header that carries a webhook's signature. */
export const SIGNATURE_HEADER = "Provider-Signature";

/** How far the signature time may be from the receiver's clock before the receiver refuses it. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

/** The hex HMAC-SHA256 of "<timestamp>.<raw body>" under the webhook secret. */
export const sign = (secret: string, timestamp: number, rawBody: string): string =>
  createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");

/** "t=<unix seconds>,v1=<hex HMAC>", the value of the Provider-Signature header. */
export const signatureHeader = (secret: string, timestamp: number, rawBody: string): string => `t=${timestamp},v1=${sign(secret, timestamp, rawBody)}`;

export interface VerifyOptions {
  secret: string;
  /** The Provider-Signature header as it arrived. */
  header: string | undefined;
  /** The body exactly as it arrived. */
  rawBody: string;
  /** The receiver's clock in unix seconds. */
  nowSeconds: number;
  toleranceSeconds?: number;
}

/**
 * What a receiver checks; payments keeps its own copy, this one pins the scheme down and tests the sender. The header
 * passes only when it is well formed, its time is within the tolerance and one of its v1 values is the HMAC (during a
 * rotation two are sent). The comparisons take the same time whatever they find.
 */
export function verifySignature({ secret, header, rawBody, nowSeconds, toleranceSeconds = DEFAULT_TOLERANCE_SECONDS }: VerifyOptions): boolean {
  if (header === undefined || header === "") return false;
  let timestamp: number | null = null;
  const signatures: Buffer[] = [];
  for (const field of header.split(",")) {
    const at = field.indexOf("=");
    if (at < 0) return false;
    const [name, value] = [field.slice(0, at).trim(), field.slice(at + 1).trim()];
    if (name === "t" && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) signatures.push(Buffer.from(value, "hex"));
  }
  if (timestamp === null || signatures.length === 0 || Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, timestamp, rawBody), "hex");
  // Every candidate is compared, also after a match.
  return signatures.map((candidate) => timingSafeEqual(candidate, expected)).includes(true);
}
