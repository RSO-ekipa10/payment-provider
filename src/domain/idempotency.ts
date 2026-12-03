import { createHash } from "node:crypto";

/** JSON whose objects list their keys sorted: two equal requests give the same text whatever order their keys came in. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The SHA-256 of a normalized request. An Idempotency-Key that comes again with the same fingerprint is a repeat of
 * the request; with another one it is the caller's mistake (409).
 */
export function fingerprint(request: unknown): string {
  return createHash("sha256").update(stableJson(request)).digest("hex");
}
