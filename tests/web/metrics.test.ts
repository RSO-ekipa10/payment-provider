import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_TENANT, UNMATCHED_ROUTE, createMetrics } from "../../src/adapters/metrics/metrics.js";
import type { Metrics } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { createHarness, payoutBody, sessionBody } from "../support/harness.js";
import { requestsCounted } from "../support/metrics.js";

// The request metrics of the whole application: the API with its key, the public payment page and the probes.

let metrics: Metrics;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  h = await createHarness({ metrics });
});
afterAll(async () => {
  await h.app.close();
});

const counted = (labels: Record<string, string>): Promise<number> => requestsCounted(metrics.registry, { tenant: NO_TENANT, ...labels });

describe("the request metrics of the provider", () => {
  it("counts an API call under its route and none, whatever tenantId its metadata names", async () => {
    const created = await h.createSession("metrics-1", sessionBody({ metadata: { depositId: "dep-1", tenantId: "tenant-of-the-body" } }));

    expect(created.statusCode).toBe(201);
    expect(await counted({ method: "POST", route: "/v1/checkout-sessions", status_code: "201" })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain("tenant-of-the-body");
  });

  it("tells a repeated request from the first one by its 200", async () => {
    expect((await h.createPayout("metrics-2")).statusCode).toBe(201);
    expect((await h.createPayout("metrics-2")).statusCode).toBe(200);

    expect(await counted({ method: "POST", route: "/v1/payouts", status_code: "201" })).toBe(1);
    expect(await counted({ method: "POST", route: "/v1/payouts", status_code: "200" })).toBe(1);
  });

  it("uses the template of the routes that carry an id: sessions, payouts and events", async () => {
    const session = (await h.createSession("metrics-3")).json<{ id: string }>();
    const payout = (await h.createPayout("metrics-4")).json<{ id: string }>();

    expect((await h.api("GET", `/v1/checkout-sessions/${session.id}`)).statusCode).toBe(200);
    expect((await h.api("GET", `/v1/payouts/${payout.id}`)).statusCode).toBe(200);
    expect((await h.api("GET", "/v1/events/evt_unknown")).statusCode).toBe(404);

    expect(await counted({ method: "GET", route: "/v1/checkout-sessions/:id", status_code: "200" })).toBe(1);
    expect(await counted({ method: "GET", route: "/v1/payouts/:id", status_code: "200" })).toBe(1);
    expect(await counted({ method: "GET", route: "/v1/events/:id", status_code: "404" })).toBe(1);
    const text = await metrics.registry.metrics();
    for (const id of [session.id, payout.id, "evt_unknown"]) expect(text).not.toContain(id);
  });

  it("counts the payment page and its buttons without the session id, which is the link to pay", async () => {
    const { id } = (await h.createSession("metrics-5")).json<{ id: string }>();

    expect((await h.call({ method: "GET", url: `/checkout/${id}` })).statusCode).toBe(200);
    expect((await h.call({ method: "POST", url: `/checkout/${id}/pay` })).statusCode).toBe(303);
    expect((await h.call({ method: "POST", url: `/checkout/${id}/decline` })).statusCode).toBe(409);

    expect(await counted({ method: "GET", route: "/checkout/:id", status_code: "200" })).toBe(1);
    expect(await counted({ method: "POST", route: "/checkout/:id/pay", status_code: "303" })).toBe(1);
    expect(await counted({ method: "POST", route: "/checkout/:id/decline", status_code: "409" })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain(id);
  });

  it("counts a wrong and a missing key as the 401 of the route that was asked", async () => {
    const wrong = await h.call({ method: "POST", url: "/v1/payouts", headers: { authorization: "Bearer not-the-key" }, payload: payoutBody() });
    const missing = await h.call({ method: "GET", url: "/v1/test-mode" });

    expect([wrong.statusCode, missing.statusCode]).toEqual([401, 401]);
    expect(await counted({ method: "POST", route: "/v1/payouts", status_code: "401" })).toBe(1);
    expect(await counted({ method: "GET", route: "/v1/test-mode", status_code: "401" })).toBe(1);
  });

  it("counts a body the schema turns away as a 400 of its route", async () => {
    expect((await h.api("PUT", "/v1/test-mode", { declinePayouts: "yes" })).statusCode).toBe(400);

    expect(await counted({ method: "PUT", route: "/v1/test-mode", status_code: "400" })).toBe(1);
  });

  it("counts a /v1 path without a route as unmatched: 404 with the key, 401 without", async () => {
    expect((await h.api("GET", "/v1/nothing/hidden-path-1")).statusCode).toBe(404);
    expect((await h.call({ method: "GET", url: "/v1/nothing/hidden-path-2?and=hidden-path-3" })).statusCode).toBe(401);

    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "404" })).toBe(1);
    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "401" })).toBe(1);
    expect(await metrics.registry.metrics()).not.toContain("hidden-path");
  });

  it("counts the probes under their own routes, the 503 of a draining service too", async () => {
    expect((await h.call({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    h.setDraining(true);
    expect((await h.call({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    h.setDraining(false);

    expect(await counted({ method: "GET", route: "/health/live", status_code: "200" })).toBe(1);
    expect(await counted({ method: "GET", route: "/health/ready", status_code: "503" })).toBe(1);
  });

  it("serves no /metrics on the API port: a problem 404 like any unknown path, counted as unmatched", async () => {
    const before = await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "404" });

    const response = await h.call({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).not.toContain("http_requests_total");
    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "404" })).toBe(before + 1);
  });

  it.each([
    ["the page of an id that does not decode", "/checkout/%zz", 400],
    ["an id that is too long", `/v1/checkout-sessions/${"b".repeat(101)}`, 414],
  ])("counts %s as unmatched, though Fastify refuses it before the key check", async (_case, url, status) => {
    expect((await h.api("GET", url)).statusCode).toBe(status);

    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: String(status) })).toBe(1);
    expect(await metrics.registry.metrics()).not.toMatch(/%zz|bbbb/);
  });

  it("has no series with another tenant than none", async () => {
    expect(await requestsCounted(metrics.registry)).toBe(await counted({}));
  });

  it("answers the same when nothing records", async () => {
    const plain = await createHarness();

    expect((await plain.call({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await plain.call({ method: "GET", url: "/metrics" })).statusCode).toBe(404);
    await plain.app.close();
  });
});
