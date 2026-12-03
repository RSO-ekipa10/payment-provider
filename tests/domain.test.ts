import { describe, expect, it } from "vitest";
import { DomainError } from "../src/domain/errors.js";
import { fingerprint } from "../src/domain/idempotency.js";
import {
  validateAmount,
  validateCurrency,
  validateDestination,
  validateIdempotencyKey,
  validateMetadata,
  validateReturnUrl,
} from "../src/domain/input.js";
import { complete, decline, expire, isDue, newSession } from "../src/domain/session.js";
import { CANCEL_URL, SUCCESS_URL, sessionBody } from "./support/harness.js";

/** The domain error a call throws, to look at its code and field. */
function refusal(work: () => unknown): DomainError {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("input rules", () => {
  it("takes an amount of 1 to 1 000 000 whole cents and nothing else", () => {
    for (const amount of [1, 1250, 1_000_000]) expect(validateAmount(amount)).toBe(amount);
    for (const amount of [0, -5, 1_000_001, 12.5, "1250", null, Number.NaN]) {
      expect(refusal(() => validateAmount(amount)), String(amount)).toMatchObject({ code: "invalid_amount", field: "amount" });
    }
  });

  it("takes the currency EUR and nothing else", () => {
    expect(validateCurrency("EUR")).toBe("EUR");
    for (const currency of ["eur", "USD", "", 978]) expect(refusal(() => validateCurrency(currency)).code).toBe("invalid_currency");
  });

  it("keeps metadata to 10 text entries of at most 200 characters, and reads none as empty", () => {
    expect(validateMetadata(undefined)).toEqual({});
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`k${n}`, "v".repeat(200)]));
    expect(validateMetadata(ten)).toEqual(ten);
    expect(Object.isFrozen(validateMetadata(ten))).toBe(true);

    const refused = [
      { ...ten, k10: "one too many" },
      { "": "empty key" },
      { ["k".repeat(201)]: "long key" },
      { depositId: "x".repeat(201) },
      { depositId: 42 },
      ["not", "a", "map"],
      "text",
      null,
    ];
    for (const metadata of refused) expect(refusal(() => validateMetadata(metadata))).toMatchObject({ code: "invalid_metadata", field: "metadata" });
  });

  it("keeps a key named __proto__ as plain data", () => {
    const metadata = validateMetadata(JSON.parse('{"__proto__": "x", "depositId": "d"}'));
    expect(Object.keys(metadata)).toEqual(["__proto__", "depositId"]);
    expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
  });

  it("takes http and https return URLs in printable ASCII without a login", () => {
    for (const url of [SUCCESS_URL, "http://localhost:5173/deposits/x?state=done#top", "https://shop.example.test/%C3%A9"]) {
      expect(validateReturnUrl(url, "successUrl")).toBe(url);
    }
    const refused = [
      "javascript:alert(1)",
      "ftp://shop.example.test/",
      "/relative/path",
      "https://user:pass@shop.example.test/",
      "https://user@shop.example.test/",
      "https://shop.example.test/a b",
      "https://shop.example.test/\r\nSet-Cookie:x",
      "https://shop.example.test/é",
      `https://shop.example.test/${"a".repeat(2048)}`,
      "",
      42,
    ];
    for (const url of refused) expect(refusal(() => validateReturnUrl(url, "cancelUrl")), String(url)).toMatchObject({ code: "invalid_url", field: "cancelUrl" });
  });

  it("takes a destination of 1 to 200 characters without control characters", () => {
    expect(validateDestination("acct-42")).toBe("acct-42");
    expect(validateDestination("ü".repeat(200))).toHaveLength(200);
    for (const destination of ["", "a".repeat(201), "acct\n42", "acct\u0000", 42]) {
      expect(refusal(() => validateDestination(destination)).code).toBe("invalid_destination");
    }
  });

  it("takes an Idempotency-Key of 1 to 255 safe characters", () => {
    for (const key of ["a", "dep-018f3c1e.7a00:7000_8000", "k".repeat(255)]) expect(validateIdempotencyKey(key)).toBe(key);
    for (const key of [undefined, "", "k".repeat(256), "has space", "semi;colon", "é"]) {
      expect(refusal(() => validateIdempotencyKey(key))).toMatchObject({ code: "invalid_idempotency_key", field: "Idempotency-Key" });
    }
  });
});

describe("checkout session", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");
  const open = () => newSession(sessionBody(), { id: "cs_1", now, ttlMinutes: 30 });

  it("starts open and expires the lifetime after it was made", () => {
    expect(open()).toEqual({
      id: "cs_1",
      status: "open",
      amount: 1250,
      currency: "EUR",
      metadata: { depositId: "dep-1" },
      successUrl: SUCCESS_URL,
      cancelUrl: CANCEL_URL,
      createdAt: now,
      expiresAt: new Date("2026-11-01T10:30:00.000Z"),
    });
  });

  it("checks every field it is made of", () => {
    const fieldOf = (fields: Record<string, unknown>) => refusal(() => newSession(sessionBody(fields), { id: "cs_1", now, ttlMinutes: 30 })).field;
    expect(fieldOf({ amount: 0 })).toBe("amount");
    expect(fieldOf({ currency: "USD" })).toBe("currency");
    expect(fieldOf({ metadata: { a: 1 } })).toBe("metadata");
    expect(fieldOf({ successUrl: "nope" })).toBe("successUrl");
    expect(fieldOf({ cancelUrl: "nope" })).toBe("cancelUrl");
  });

  it("is due once it is open at or after its expiry", () => {
    const session = open();
    expect(isDue(session, new Date("2026-11-01T10:29:59.999Z"))).toBe(false);
    expect(isDue(session, session.expiresAt)).toBe(true);
    expect(isDue(complete(session), new Date("2026-11-02T00:00:00.000Z"))).toBe(false);
  });

  it("moves from open to one final state, and a final state never moves again", () => {
    const session = open();
    expect(complete(session).status).toBe("completed");
    expect(decline(session).status).toBe("declined");
    expect(expire(session).status).toBe("expired");
    expect(session.status).toBe("open");
    for (const ended of [complete(session), decline(session), expire(session)]) {
      for (const change of [complete, decline, expire]) expect(refusal(() => change(ended)).code).toBe("invalid_state");
    }
  });
});

describe("idempotency fingerprint", () => {
  it("is the same for equal requests whatever order their keys come in", () => {
    expect(fingerprint({ a: 1, b: { y: [1, { q: 2, p: 1 }], x: "s" } })).toBe(fingerprint({ b: { x: "s", y: [1, { p: 1, q: 2 }] }, a: 1 }));
    expect(fingerprint({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes with any change of a value", () => {
    const base = { amount: 1250, metadata: { depositId: "dep-1" }, list: [1, 2] };
    const changed = [
      { ...base, amount: 1251 },
      { ...base, metadata: { depositId: "dep-2" } },
      { ...base, metadata: {} },
      { ...base, list: [2, 1] },
      { ...base, extra: null },
    ];
    for (const other of changed) expect(fingerprint(other)).not.toBe(fingerprint(base));
  });
});
