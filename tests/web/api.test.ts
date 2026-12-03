import { describe, expect, it } from "vitest";
import { API_KEY, CANCEL_URL, PUBLIC_BASE_URL, SUCCESS_URL, createHarness, payoutBody, sessionBody } from "../support/harness.js";

describe("every answer", () => {
  it("carries a correlation id: the caller's, or a new one", async () => {
    const h = await createHarness();
    const mine = await h.call({ method: "GET", url: "/health/live", headers: { "x-correlation-id": "payments-req-42" } });
    expect(mine.headers["x-correlation-id"]).toBe("payments-req-42");
    const given = await h.call({ method: "GET", url: "/health/live", headers: { "x-correlation-id": "bad id with spaces\t" } });
    expect(given.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect((await h.call({ method: "GET", url: "/health/live" })).headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("must not be sniffed or cached", async () => {
    const h = await createHarness();
    const response = await h.api("GET", "/v1/test-mode");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("is a problem for a route that does not exist", async () => {
    const h = await createHarness();
    for (const [method, url] of [["GET", "/v1/nothing"], ["GET", "/"], ["DELETE", "/v1/payouts/po_1"], ["GET", "/checkout"], ["GET", "/v1/checkout-sessions"]] as const) {
      const response = await h.api(method, url);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.headers["content-type"]).toContain("application/problem+json");
      expect(response.json()).toMatchObject({ status: 404, code: "not_found" });
    }
  });
});

describe("health", () => {
  it("is ready until the process drains, then 503 while the rest of the API still answers", async () => {
    const h = await createHarness();
    expect((await h.call({ method: "GET", url: "/health/ready" })).json()).toEqual({ status: "up" });
    h.setDraining(true);
    const draining = await h.call({ method: "GET", url: "/health/ready" });
    expect(draining.statusCode).toBe(503);
    expect(draining.json()).toMatchObject({ code: "shutting_down" });
    expect((await h.call({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await h.call({ method: "GET", url: "/health/startup" })).statusCode).toBe(200);
    expect((await h.api("GET", "/v1/test-mode")).statusCode).toBe(200);
  });
});

describe("the API key", () => {
  it("is not needed for the health probes and the payment page", async () => {
    const h = await createHarness();
    for (const url of ["/health/startup", "/health/ready", "/health/live"]) expect((await h.call({ method: "GET", url })).statusCode, url).toBe(200);
    expect((await h.call({ method: "GET", url: "/checkout/cs_000000000000000000000001" })).statusCode).toBe(404);
  });

  it("answers 401 with a problem and a Bearer challenge on every /v1 route the application has, before the body is read", async () => {
    const h = await createHarness();
    const routes = h.app.registeredRoutes.filter((route) => route.url.startsWith("/v1/"));
    expect(routes.length).toBeGreaterThanOrEqual(5);
    for (const { method, url } of routes) {
      const path = url.replace(/:\w+/g, "x_1");
      const response = await h.call({ method: method, url: path, headers: { "idempotency-key": "k" }, payload: { not: "valid" } });
      expect(response.statusCode, `${method} ${path}`).toBe(401);
      expect(response.headers["content-type"]).toContain("application/problem+json");
      expect(response.headers["www-authenticate"]).toBe('Bearer realm="payment-provider"');
      expect(response.json()).toMatchObject({ status: 401, code: "unauthorized", title: "Unauthorized", instance: path });
    }
    expect(h.store.sizes().sessions).toBe(0);
  });

  it("guards every path under /v1, one without a route too: 401 without the key, 404 with it", async () => {
    const h = await createHarness();
    const unknown = [
      ["GET", "/v1/nothing"],
      ["GET", "/v1/"],
      ["GET", "/v1/test-mode/extra"],
      ["DELETE", "/v1/test-mode"],
      ["GET", "/v1/checkout-sessions"],
      ["POST", "/v1/nothing"],
      ["GET", "/v1/nothing?a=1"],
    ] as const;
    for (const [method, url] of unknown) {
      const refused = await h.call({ method, url });
      expect(refused.statusCode, `${method} ${url} without the key`).toBe(401);
      expect(refused.json()).toMatchObject({ code: "unauthorized", instance: url.split("?")[0] });
      expect((await h.api(method, url)).json(), `${method} ${url} with the key`).toMatchObject({ status: 404, code: "not_found" });
    }
    // HEAD has no body to read: only the status.
    expect((await h.call({ method: "HEAD", url: "/v1/test-mode" })).statusCode).toBe(401);
    expect((await h.call({ method: "HEAD", url: "/v1/test-mode", headers: h.auth })).statusCode).toBe(404);
    expect((await h.call({ method: "GET", url: "/nothing" })).statusCode).toBe(404);
  });

  it("does not let an escaped path reach a /v1 route without the key", async () => {
    const h = await createHarness();
    // The router decodes %-escapes before it matches: "/%76%31/..." is /v1/...
    for (const url of ["/%76%31/test-mode", "/v%31/test-mode", "/v1/test%2Dmode", "/%76%31/nothing"]) {
      expect((await h.call({ method: "GET", url })).statusCode, url).toBe(401);
    }
    expect((await h.api("GET", "/%76%31/test-mode")).statusCode).toBe(200);
  });

  it.each([
    ["a wrong key", "Bearer wrong-key"],
    ["an empty token", "Bearer "],
    ["the scheme alone", "Bearer"],
    ["a longer key", `Bearer ${API_KEY}x`],
    ["a shorter key", `Bearer ${API_KEY.slice(0, -1)}`],
    ["the key in upper case", `Bearer ${API_KEY.toUpperCase()}`],
    ["another scheme", `Basic ${API_KEY}`],
    ["no scheme", API_KEY],
    ["two tokens", `Bearer ${API_KEY} extra`],
  ])("refuses %s", async (_name, authorization) => {
    const h = await createHarness();
    expect((await h.call({ method: "GET", url: "/v1/test-mode", headers: { authorization } })).statusCode).toBe(401);
  });

  it("takes the key whatever the case of the scheme, and never repeats a key in an answer", async () => {
    const h = await createHarness();
    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      expect((await h.call({ method: "GET", url: "/v1/test-mode", headers: { authorization: `${scheme} ${API_KEY}` } })).statusCode).toBe(200);
    }
    const guess = await h.call({ method: "GET", url: "/v1/test-mode", headers: { authorization: "Bearer secret-guess-123" } });
    expect(guess.body).not.toContain("secret-guess-123");
    expect(guess.body).not.toContain(API_KEY);
  });
});

describe("test mode", () => {
  it("starts with payouts that are paid and switches both ways", async () => {
    const h = await createHarness();
    expect((await h.api("GET", "/v1/test-mode")).json()).toEqual({ declinePayouts: false });
    expect((await h.api("PUT", "/v1/test-mode", { declinePayouts: true })).json()).toEqual({ declinePayouts: true });
    expect((await h.api("GET", "/v1/test-mode")).json()).toEqual({ declinePayouts: true });
    expect((await h.api("PUT", "/v1/test-mode", { declinePayouts: false })).json()).toEqual({ declinePayouts: false });
  });

  it("answers 400 to anything but exactly one boolean switch, and changes nothing", async () => {
    const h = await createHarness();
    for (const payload of [{}, { declinePayouts: "true" }, { declinePayouts: 1 }, { declinePayouts: null }, { declinePayouts: true, extra: 1 }]) {
      expect((await h.api("PUT", "/v1/test-mode", payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await h.api("GET", "/v1/test-mode")).json()).toEqual({ declinePayouts: false });
  });
});

describe("POST /v1/checkout-sessions", () => {
  it("answers 201 with the session, its page and its expiry", async () => {
    const h = await createHarness();

    const response = await h.createSession("dep-1", sessionBody({ metadata: { depositId: "dep-1", tenantId: "tenant-1" } }));

    expect(response.statusCode).toBe(201);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json()).toEqual({
      id: "cs_000000000000000000000001",
      object: "checkout_session",
      url: `${PUBLIC_BASE_URL}/checkout/cs_000000000000000000000001`,
      status: "open",
      amount: 1250,
      currency: "EUR",
      metadata: { depositId: "dep-1", tenantId: "tenant-1" },
      successUrl: SUCCESS_URL,
      cancelUrl: CANCEL_URL,
      createdAt: "2026-11-01T10:00:00.000Z",
      expiresAt: "2026-11-01T10:30:00.000Z",
    });
  });

  it("answers a repeated key and body with 200 and the same session, and another body with 409", async () => {
    const h = await createHarness();
    const first = await h.createSession("dep-1");

    const again = await h.createSession("dep-1");
    const other = await h.createSession("dep-1", sessionBody({ amount: 1251 }));

    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(other.statusCode).toBe(409);
    expect(other.headers["content-type"]).toContain("application/problem+json");
    expect(other.json()).toMatchObject({ code: "idempotency_key_reused", type: "urn:chance:payment-provider:problem:idempotency-key-reused" });
    expect(h.store.sizes().sessions).toBe(1);
  });

  it("answers 400 for a missing or malformed Idempotency-Key", async () => {
    const h = await createHarness();
    for (const key of [undefined, "has space", "x".repeat(256), "semi;colon"]) {
      const headers = { ...h.auth, ...(key === undefined ? {} : { "idempotency-key": key }) };
      const response = await h.call({ method: "POST", url: "/v1/checkout-sessions", headers, payload: sessionBody() });
      expect(response.statusCode, String(key)).toBe(400);
      expect(response.json()).toMatchObject({ code: "validation_failed", errors: [{ field: "Idempotency-Key" }] });
    }
    expect(h.store.sizes().sessions).toBe(0);
  });

  it.each([
    ["an amount of 0", { amount: 0 }, "amount"],
    ["an amount over 1 000 000", { amount: 1_000_001 }, "amount"],
    ["a fractional amount", { amount: 12.5 }, "amount"],
    ["an amount as text", { amount: "1250" }, "amount"],
    ["another currency", { currency: "USD" }, "currency"],
    ["11 metadata entries", { metadata: Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`k${n}`, "v"])) }, "metadata"],
    ["a long metadata value", { metadata: { a: "v".repeat(201) } }, "metadata.a"],
    ["a metadata value that is no text", { metadata: { a: 5 } }, "metadata.a"],
    ["metadata that is no object", { metadata: "text" }, "metadata"],
    ["an ftp success URL", { successUrl: "ftp://shop.example.test" }, "successUrl"],
    ["a script as success URL", { successUrl: "javascript:alert(1)" }, "successUrl"],
    ["a cancel URL with a space", { cancelUrl: "https://shop.example.test/a b" }, "cancelUrl"],
    ["a cancel URL with a login", { cancelUrl: "https://user:pw@shop.example.test/" }, "cancelUrl"],
    ["a URL over 2048 characters", { successUrl: `https://shop.example.test/${"a".repeat(2048)}` }, "successUrl"],
    ["a field nobody knows", { surprise: true }, "surprise"],
  ])("answers 400 naming the field for %s", async (_name, change, field) => {
    const h = await createHarness();

    const response = await h.createSession("dep-1", sessionBody(change));

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ status: 400, code: "validation_failed", instance: "/v1/checkout-sessions" });
    expect(response.json().errors.map((error: { field: string }) => error.field)).toContain(field);
    expect(h.store.sizes().sessions).toBe(0);
  });

  it("answers 400 for a missing field, 415 for a body that is no JSON and 413 for one over 16 KiB", async () => {
    const h = await createHarness();
    for (const missing of ["amount", "currency", "successUrl", "cancelUrl"]) {
      const { [missing]: _left, ...rest } = sessionBody();
      expect((await h.createSession("dep-1", rest)).json(), missing).toMatchObject({ status: 400, errors: [{ field: missing }] });
    }
    const post = (contentType: string) =>
      h.call({ method: "POST", url: "/v1/checkout-sessions", headers: { ...h.auth, "idempotency-key": "k", "content-type": contentType }, payload: "amount=1" });
    for (const contentType of ["application/xml", "application/octet-stream", "application/x-www-form-urlencoded"]) {
      const response = await post(contentType);
      expect(response.statusCode, contentType).toBe(415);
      expect(response.headers["content-type"]).toContain("application/problem+json");
    }
    // Fastify reads plain text as a string, which is no body object: 400.
    expect((await post("text/plain")).statusCode).toBe(400);
    const big = await h.createSession("dep-1", sessionBody({ metadata: { a: "v".repeat(17 * 1024) } }));
    expect(big.statusCode).toBe(413);
    expect((await h.createSession("dep-1", [1, 2])).statusCode).toBe(400);
  });

  it("answers 503 with Retry-After while the store is full of open sessions", async () => {
    const h = await createHarness({ cap: 2 });
    await h.createSession("k1");
    await h.createSession("k2");

    const full = await h.createSession("k3");

    expect(full.statusCode).toBe(503);
    expect(full.headers["retry-after"]).toBe("60");
    expect(full.json()).toMatchObject({ code: "capacity_exceeded" });
  });
});

describe("GET /v1/checkout-sessions/{id}", () => {
  it("returns the session, and expired once its time has run out", async () => {
    const h = await createHarness();
    const { id } = (await h.createSession()).json<{ id: string }>();

    expect((await h.api("GET", `/v1/checkout-sessions/${id}`)).json()).toMatchObject({ id, status: "open" });
    h.clock.advanceMinutes(30);
    expect((await h.api("GET", `/v1/checkout-sessions/${id}`)).json()).toMatchObject({ id, status: "expired" });
  });

  it("answers 404 for an unknown id, 400 for one over 64 characters and 414 for one over 100", async () => {
    const h = await createHarness();
    const unknown = await h.api("GET", "/v1/checkout-sessions/cs_unknown");
    expect(unknown.json()).toMatchObject({ status: 404, code: "session_not_found" });
    expect((await h.api("GET", `/v1/checkout-sessions/${"a".repeat(65)}`)).json()).toMatchObject({ status: 400, errors: [{ field: "id" }] });
    const tooLong = await h.api("GET", `/v1/checkout-sessions/${"a".repeat(101)}`);
    expect(tooLong.statusCode).toBe(414);
    // A fixed text: Fastify's own message would repeat the whole URL.
    expect(tooLong.json()).toMatchObject({ code: "uri_too_long", detail: "A path parameter is too long" });
  });
});

describe("POST /v1/payouts", () => {
  it("answers 201 with the pending payout, 200 with the same one for a repeat, and 409 for another body", async () => {
    const h = await createHarness();

    const created = await h.createPayout("wd-1");
    const again = await h.createPayout("wd-1");
    const other = await h.createPayout("wd-1", payoutBody({ amount: 5001 }));

    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({
      id: "po_000000000000000000000001",
      object: "payout",
      status: "pending",
      amount: 5000,
      currency: "EUR",
      destination: "acct-trader-1",
      metadata: { withdrawalId: "wd-1" },
      failureReason: null,
      createdAt: "2026-11-01T10:00:00.000Z",
      settledAt: null,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(created.json());
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ code: "idempotency_key_reused" });
  });

  it("does not mix up a session and a payout made with the same Idempotency-Key", async () => {
    const h = await createHarness();

    expect((await h.createSession("same-key")).statusCode).toBe(201);
    expect((await h.createPayout("same-key")).statusCode).toBe(201);
    expect(h.store.sizes()).toMatchObject({ sessions: 1, payouts: 1 });
  });

  it.each([
    ["no destination", { destination: undefined }, "destination"],
    ["an empty destination", { destination: "" }, "destination"],
    ["a destination over 200 characters", { destination: "a".repeat(201) }, "destination"],
    ["a destination that is no text", { destination: 42 }, "destination"],
    ["an amount of 0", { amount: 0 }, "amount"],
    ["another currency", { currency: "USD" }, "currency"],
    ["a field nobody knows", { surprise: true }, "surprise"],
  ])("answers 400 naming the field for %s", async (_name, change, field) => {
    const h = await createHarness();

    const response = await h.createPayout("wd-1", JSON.parse(JSON.stringify(payoutBody(change))));

    expect(response.statusCode).toBe(400);
    expect(response.json().errors.map((error: { field: string }) => error.field)).toContain(field);
    expect(h.store.sizes().payouts).toBe(0);
    expect(h.scheduler.tasks).toEqual([]);
  });

  it("answers 400 without an Idempotency-Key and 401 without the API key", async () => {
    const h = await createHarness();
    const noKey = await h.call({ method: "POST", url: "/v1/payouts", headers: h.auth, payload: payoutBody() });
    expect(noKey.json()).toMatchObject({ status: 400, errors: [{ field: "Idempotency-Key" }] });
    const noAuth = await h.call({ method: "POST", url: "/v1/payouts", headers: { "idempotency-key": "wd-1" }, payload: payoutBody() });
    expect(noAuth.statusCode).toBe(401);
    expect(h.store.sizes().payouts).toBe(0);
  });

  it("answers 503 with Retry-After while every stored payout is pending", async () => {
    const h = await createHarness({ cap: 1 });
    await h.createPayout("wd-1");

    const full = await h.createPayout("wd-2");

    expect(full.statusCode).toBe(503);
    expect(full.headers["retry-after"]).toBe("60");
  });
});

describe("GET /v1/payouts/{id}", () => {
  it("shows the payout pending, then paid with the time it settled", async () => {
    const h = await createHarness();
    const { id } = (await h.createPayout()).json<{ id: string }>();
    expect((await h.api("GET", `/v1/payouts/${id}`)).json()).toMatchObject({ id, status: "pending", settledAt: null });

    h.clock.advanceMs(2000);
    await h.scheduler.runAll();

    expect((await h.api("GET", `/v1/payouts/${id}`)).json()).toMatchObject({ id, status: "paid", failureReason: null, settledAt: "2026-11-01T10:00:02.000Z" });
  });

  it("shows it failed as declined after the test mode was switched on", async () => {
    const h = await createHarness();
    const { id } = (await h.createPayout()).json<{ id: string }>();
    await h.api("PUT", "/v1/test-mode", { declinePayouts: true });

    await h.scheduler.runAll();

    expect((await h.api("GET", `/v1/payouts/${id}`)).json()).toMatchObject({ status: "failed", failureReason: "declined" });
    expect(h.webhooks.events.map((event) => [event.type, event.data.id])).toEqual([["payout.failed", id]]);
  });

  it("answers 404 for an unknown payout, and 401 without the key", async () => {
    const h = await createHarness();
    expect((await h.api("GET", "/v1/payouts/po_unknown")).json()).toMatchObject({ status: 404, code: "payout_not_found" });
    expect((await h.call({ method: "GET", url: "/v1/payouts/po_unknown" })).statusCode).toBe(401);
  });
});

describe("GET /v1/events/{id}", () => {
  it("shows an event as it is sent, with its delivery, after the buyer paid", async () => {
    const h = await createHarness();
    const { id } = (await h.createSession()).json<{ id: string }>();
    await h.call({ method: "POST", url: `/checkout/${id}/pay` });
    const [event] = h.webhooks.events;

    const response = await h.api("GET", `/v1/events/${event?.id ?? ""}`);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      id: event?.id,
      type: "checkout.session.completed",
      created: "2026-11-01T10:00:00.000Z",
      data: { object: "checkout_session", id },
      delivery: { status: "pending", attempts: 0, lastStatus: null, lastError: null, lastAttemptAt: null, nextAttemptAt: null },
    });
  });

  it("answers 404 for an unknown event, and 401 without the key", async () => {
    const h = await createHarness();
    expect((await h.api("GET", "/v1/events/evt_unknown")).json()).toMatchObject({ status: 404, code: "event_not_found" });
    expect((await h.call({ method: "GET", url: "/v1/events/evt_unknown" })).statusCode).toBe(401);
  });
});
