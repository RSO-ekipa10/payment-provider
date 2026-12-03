import { describe, expect, it } from "vitest";
import { DomainError } from "../src/domain/errors.js";
import { EVENT_TYPES, eventBody, initialDelivery, newEvent, objectOf } from "../src/domain/event.js";
import { fingerprint } from "../src/domain/idempotency.js";
import {
  validateAmount,
  validateCurrency,
  validateDestination,
  validateIdempotencyKey,
  validateMetadata,
  validateReturnUrl,
} from "../src/domain/input.js";
import { newPayout, settle } from "../src/domain/payout.js";
import { complete, decline, expire, isDue, newSession } from "../src/domain/session.js";
import { sign, signatureHeader, verifySignature } from "../src/domain/signature.js";
import { readContract, schemaErrors } from "./support/contracts.js";
import { CANCEL_URL, SUCCESS_URL, payoutBody, sessionBody } from "./support/harness.js";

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

describe("payout", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");
  const later = new Date("2026-11-01T10:00:02.000Z");
  const pending = () => newPayout(payoutBody(), { id: "po_1", now });

  it("starts pending, with no reason and no settling time", () => {
    expect(pending()).toEqual({
      id: "po_1",
      status: "pending",
      amount: 5000,
      currency: "EUR",
      destination: "acct-trader-1",
      metadata: { withdrawalId: "wd-1" },
      failureReason: null,
      createdAt: now,
      settledAt: null,
    });
  });

  it("checks every field it is made of", () => {
    const fieldOf = (fields: Record<string, unknown>) => refusal(() => newPayout(payoutBody(fields), { id: "po_1", now })).field;
    expect(fieldOf({ amount: 1_000_001 })).toBe("amount");
    expect(fieldOf({ currency: "eur" })).toBe("currency");
    expect(fieldOf({ destination: "" })).toBe("destination");
    expect(fieldOf({ metadata: [] })).toBe("metadata");
  });

  it("settles once: paid, or failed as declined, and never again", () => {
    const payout = pending();
    expect(settle(payout, false, later)).toMatchObject({ status: "paid", failureReason: null, settledAt: later });
    expect(settle(payout, true, later)).toMatchObject({ status: "failed", failureReason: "declined", settledAt: later });
    expect(payout.status).toBe("pending");
    for (const ended of [settle(payout, false, later), settle(payout, true, later)]) {
      expect(refusal(() => settle(ended, false, later)).code).toBe("invalid_state");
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

describe("event", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");

  it("is thin: its type, the kind and id of its object, and when", () => {
    expect(newEvent("payout.failed", "po_1", { id: "evt_1", now })).toEqual({ id: "evt_1", type: "payout.failed", created: now, data: { object: "payout", id: "po_1" } });
    expect(EVENT_TYPES.map(objectOf)).toEqual(["checkout_session", "checkout_session", "checkout_session", "payout", "payout"]);
  });

  it("is sent as JSON with a fixed key order and no spaces, which the contract accepts", () => {
    const event = newEvent("checkout.session.completed", "cs_ZXhhbXBsZS1zZXNzaW9uLTAx", { id: "evt_ZXhhbXBsZS1ldmVudC0wMDAx", now });
    const body = eventBody(event);
    expect(body).toBe(
      `{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-11-01T10:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}`,
    );
    expect(schemaErrors("WebhookEvent", JSON.parse(body))).toEqual([]);
  });

  it("starts with a delivery nobody has tried yet", () => {
    expect(initialDelivery()).toEqual({ status: "pending", attempts: 0, lastStatus: null, lastError: null, lastAttemptAt: null, nextAttemptAt: null });
  });
});

describe("signature", () => {
  // The worked example of contracts/README.md.
  const secret = "webhook-signing-example-secret";
  const t = 1767225600;
  const body =
    '{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-01-01T00:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}';
  const v1 = "5571621af9b88abb4290b6bce6594f86ca46f6ce5140f5d346e4107b68a1a2c7";
  const header = `t=${t},v1=${v1}`;
  const verify = (fields: Partial<Parameters<typeof verifySignature>[0]> = {}) =>
    verifySignature({ secret, header, rawBody: body, nowSeconds: t, ...fields });

  it("signs the worked example of the contract to its documented value", () => {
    expect(sign(secret, t, body)).toBe(v1);
    expect(signatureHeader(secret, t, body)).toBe(header);
    expect(Buffer.byteLength(body)).toBe(182);
  });

  it("is the example that contracts/README.md shows, and the builder writes the example's event", () => {
    const guide = readContract("README.md");
    for (const value of [secret, `\`${t}\``, body, v1, header]) expect(guide).toContain(value);
    const event = newEvent("checkout.session.completed", "cs_ZXhhbXBsZS1zZXNzaW9uLTAx", { id: "evt_ZXhhbXBsZS1ldmVudC0wMDAx", now: new Date(t * 1000) });
    expect(eventBody(event)).toBe(body);
  });

  it("accepts a good signature within the tolerance on either side", () => {
    expect(verify()).toBe(true);
    expect(verify({ nowSeconds: t + 300 })).toBe(true);
    expect(verify({ nowSeconds: t - 300 })).toBe(true);
  });

  it("refuses another body, another secret, another time and a capture too old or from the future", () => {
    expect(verify({ rawBody: body.replace("completed", "declined") })).toBe(false);
    expect(verify({ rawBody: `${body}\n` })).toBe(false);
    expect(verify({ secret: "another-secret" })).toBe(false);
    expect(verify({ header: `t=${t + 1},v1=${v1}` })).toBe(false);
    expect(verify({ nowSeconds: t + 301 })).toBe(false);
    expect(verify({ nowSeconds: t - 301 })).toBe(false);
  });

  it.each([undefined, "", "v1=" + v1, `t=${t}`, `t=soon,v1=${v1}`, `t=${t},v1=${v1.toUpperCase()}`, `t=${t},v1=${v1.slice(1)}`, `t=${t}v1=${v1}`])(
    "refuses the header %j",
    (malformed) => {
      expect(verify({ header: malformed })).toBe(false);
    },
  );

  it("accepts the event when one of several v1 values matches, as during a secret rotation", () => {
    const old = sign("the-old-secret", t, body);
    expect(verify({ header: `t=${t},v1=${old},v1=${v1}` })).toBe(true);
    expect(verify({ header: `t=${t},v1=${old}` })).toBe(false);
  });
});
