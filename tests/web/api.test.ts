import { describe, expect, it } from "vitest";
import { createHarness } from "../support/harness.js";

describe("every answer", () => {
  it("carries a correlation id: the caller's, or a new one", async () => {
    const h = await createHarness();
    const mine = await h.call({ method: "GET", url: "/health/live", headers: { "x-correlation-id": "payments-req-42" } });
    expect(mine.headers["x-correlation-id"]).toBe("payments-req-42");
    const given = await h.call({ method: "GET", url: "/health/live", headers: { "x-correlation-id": "bad id with spaces\t" } });
    expect(given.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect((await h.call({ method: "GET", url: "/health/live" })).headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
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
  });
});
