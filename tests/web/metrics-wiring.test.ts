import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { NO_TENANT } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { startProvider } from "../support/live.js";
import { requestsCounted } from "../support/metrics.js";

// Where the metrics are wired. src/compose.ts is run for real; the metrics lines of src/main.ts are read as text.

const source = (path: string): string => readFileSync(new URL(`../../src/${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");

const running: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

/** The provider as src/compose.ts builds it. Nothing here makes an event, so the webhook address is never called. */
async function composed() {
  const provider = await startProvider({ webhookUrl: "http://127.0.0.1:9/unused" });
  running.push(provider.stop);
  return provider;
}

describe("tenantOfRequest", () => {
  it("is null without looking at the request: it takes no argument", () => {
    expect(tenantOfRequest()).toBeNull();
    expect(tenantOfRequest).toHaveLength(0);
  });
});

describe("the provider of src/compose.ts", () => {
  it("counts what it answers on the registry it hands out, under the tenant none", async () => {
    const provider = await composed();

    expect((await provider.api("GET", "/v1/test-mode")).statusCode).toBe(200);
    expect((await provider.call({ method: "GET", url: "/v1/test-mode" })).statusCode).toBe(401);

    expect(await requestsCounted(provider.metrics.registry, { method: "GET", route: "/v1/test-mode", status_code: "200", tenant: NO_TENANT })).toBe(1);
    expect(await requestsCounted(provider.metrics.registry, { method: "GET", route: "/v1/test-mode", status_code: "401", tenant: NO_TENANT })).toBe(1);
    expect(await requestsCounted(provider.metrics.registry)).toBe(2);
  });

  it("counts the readiness probe turning 503 once it drains", async () => {
    const provider = await composed();

    expect((await provider.call({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
    provider.drain();
    expect((await provider.call({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);

    expect(await requestsCounted(provider.metrics.registry, { route: "/health/ready", status_code: "200" })).toBe(1);
    expect(await requestsCounted(provider.metrics.registry, { route: "/health/ready", status_code: "503" })).toBe(1);
  });

  it("gives every provider a registry of its own", async () => {
    const [one, other] = [await composed(), await composed()];
    await one.call({ method: "GET", url: "/health/live" });

    expect(await requestsCounted(one.metrics.registry)).toBe(1);
    expect(await requestsCounted(other.metrics.registry)).toBe(0);
  });

  it("takes the tenant label from tenantOfRequest and the version from the settings", async () => {
    expect(source("compose.ts")).toContain("const metrics = createMetrics({ tenantOf: tenantOfRequest, version: settings.version });");
    expect(await (await composed()).metrics.registry.metrics()).toContain('service_info{version="test"} 1');
  });
});

describe("src/main.ts", () => {
  const main = source("main.ts");

  it("serves the composed provider's registry on METRICS_PORT, before the API listens", () => {
    const listener = main.indexOf("startMetricsServer(provider.metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("provider.app.listen("));
  });

  it("closes the listener in the shutdown, once the API server is closed", () => {
    expect(main).toContain("closeServer: async () => { await provider.app.close(); await metricsServer.close(); },");
  });
});
