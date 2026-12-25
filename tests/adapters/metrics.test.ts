import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSED_REQUEST, METRICS_PATH, NO_TENANT, UNMATCHED_ROUTE, createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { Metrics, MetricsOptions, MetricsServer } from "../../src/adapters/metrics/metrics.js";
import { apiKeyAuth, tenantOfRequest } from "../../src/web/auth.js";
import { registerProblemHandlers } from "../../src/web/problems.js";
import { API_KEY } from "../support/harness.js";
import { parseSamples, requestsCounted, scrape } from "../support/metrics.js";

// The metrics module on a small application of its own, behind the provider's real key check and problem handlers.
// How the provider itself is counted is in tests/web/metrics.test.ts.

const KEY = { authorization: `Bearer ${API_KEY}` };
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface Setup {
  tenantOf?: MetricsOptions["tenantOf"];
  /** Runs before every route, as the key check of the real application does. */
  before?: () => Promise<void>;
}

function setUp({ tenantOf = tenantOfRequest, before }: Setup = {}): { metrics: Metrics; app: FastifyInstance } {
  const metrics = createMetrics({ tenantOf, version: "c0ffee" });
  const app = Fastify({ logger: false });
  apps.push(app);
  metrics.attach(app);
  registerProblemHandlers(app);
  if (before) app.addHook("onRequest", before);
  const guarded = { onRequest: apiKeyAuth(API_KEY) };
  app.get("/plain", () => ({ ok: true }));
  app.get("/v1/widgets/:id", guarded, () => ({ ok: true }));
  app.post("/v1/widgets", guarded, (_request, reply) => reply.code(201).send({ ok: true }));
  app.get("/v1/missing/:id", (_request, reply) => reply.code(404).send({ found: false }));
  app.get("/v1/crash", () => {
    throw new Error("the handler broke");
  });
  app.get("/v1/slow", async () => {
    await wait(80);
    return { ok: true };
  });
  return { metrics, app };
}

describe("http_requests_total", () => {
  it("has one series per method, route template, status code and tenant", async () => {
    const { metrics, app } = setUp();

    const response = await app.inject({ method: "GET", url: "/v1/widgets/17", headers: KEY });

    expect(response.statusCode).toBe(200);
    expect(await scrape(metrics.registry, "http_requests_total")).toEqual([
      { name: "http_requests_total", labels: { method: "GET", route: "/v1/widgets/:id", status_code: "200", tenant: NO_TENANT }, value: 1 },
    ]);
  });

  it("adds up the requests that share their labels", async () => {
    const { metrics, app } = setUp();
    for (const id of ["a", "b", "c", "d"]) await app.inject({ method: "GET", url: `/v1/widgets/${id}`, headers: KEY });

    const series = await scrape(metrics.registry, "http_requests_total");
    expect(series).toHaveLength(1);
    expect(series[0]?.value).toBe(4);
  });

  it("lets no id, path or query string of a request into a label", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "GET", url: "/v1/widgets/cs_leaky-1?page=leaky-2", headers: KEY });
    await app.inject({ method: "GET", url: "/somewhere/leaky-3?next=leaky-4" });

    expect(await metrics.registry.metrics()).not.toContain("leaky");
  });

  it("counts a path without a route as unmatched, with the 404 it got", async () => {
    const { metrics, app } = setUp();

    expect((await app.inject({ method: "GET", url: METRICS_PATH })).statusCode).toBe(404);

    expect(await scrape(metrics.registry, "http_requests_total")).toEqual([
      { name: "http_requests_total", labels: { method: "GET", route: UNMATCHED_ROUTE, status_code: "404", tenant: NO_TENANT }, value: 1 },
    ]);
  });

  it("keeps the template of a route that answers 404 by itself", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "GET", url: "/v1/missing/9" });

    expect(await requestsCounted(metrics.registry, { route: "/v1/missing/:id", status_code: "404" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { route: UNMATCHED_ROUTE })).toBe(0);
  });

  it("tells the answers apart by status code: 201, the 401 of a missing key, the 500 of a broken handler", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "POST", url: "/v1/widgets", headers: KEY, payload: {} });
    await app.inject({ method: "POST", url: "/v1/widgets", payload: {} });
    await app.inject({ method: "GET", url: "/v1/crash" });

    expect(await requestsCounted(metrics.registry, { method: "POST", route: "/v1/widgets", status_code: "201" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { method: "POST", route: "/v1/widgets", status_code: "401" })).toBe(1);
    expect(await requestsCounted(metrics.registry, { method: "GET", route: "/v1/crash", status_code: "500" })).toBe(1);
    expect(await requestsCounted(metrics.registry)).toBe(3);
  });
});

describe("the tenant label", () => {
  it("is none with the right key and without one: the key names a merchant, not a tenant", async () => {
    const { metrics, app } = setUp();
    expect((await app.inject({ method: "GET", url: "/v1/widgets/1", headers: KEY })).statusCode).toBe(200);
    for (const headers of [{}, { authorization: "Bearer some-other-key" }, { authorization: `Basic ${API_KEY}` }]) {
      expect((await app.inject({ method: "GET", url: "/v1/widgets/1", headers })).statusCode).toBe(401);
    }

    expect(await requestsCounted(metrics.registry, { status_code: "200", tenant: NO_TENANT })).toBe(1);
    expect(await requestsCounted(metrics.registry, { status_code: "401", tenant: NO_TENANT })).toBe(3);
  });

  it("takes nothing from headers, the query or a body, the tenantId of a session's metadata included", async () => {
    const { metrics, app } = setUp();
    const claimed = { "x-tenant-id": "acme", "x-tenant": "acme", tenant: "acme" };
    await app.inject({ method: "GET", url: "/plain?tenant=acme&tenantId=acme", headers: claimed });
    await app.inject({ method: "POST", url: "/v1/widgets", headers: { ...KEY, ...claimed }, payload: { tenantId: "acme", metadata: { tenantId: "acme" } } });

    expect(await metrics.registry.metrics()).not.toContain("acme");
    expect(await requestsCounted(metrics.registry, { tenant: NO_TENANT })).toBe(2);
  });

  it("is whatever tenant the service reads off the request it verified", async () => {
    const { metrics, app } = setUp({ tenantOf: () => "acme" });
    await app.inject({ method: "GET", url: "/plain" });

    expect(await requestsCounted(metrics.registry, { route: "/plain", tenant: "acme" })).toBe(1);
  });

  it.each<[string, MetricsOptions["tenantOf"]]>([
    ["null", () => null],
    ["undefined", () => undefined],
    ["an empty string", () => ""],
    [
      "an error",
      () => {
        throw new Error("nothing verified on this request");
      },
    ],
  ])("is none when the service answers %s, and the request still counts", async (_answer, tenantOf) => {
    const { metrics, app } = setUp({ tenantOf });

    expect((await app.inject({ method: "GET", url: "/plain" })).statusCode).toBe(200);

    expect(await requestsCounted(metrics.registry, { route: "/plain", tenant: NO_TENANT })).toBe(1);
  });
});

describe("http_request_duration_seconds", () => {
  it("observes a request once, under its method, route and status code, in prom-client's default buckets", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "GET", url: "/plain" });

    const labels = { method: "GET", route: "/plain", status_code: "200" };
    expect(await scrape(metrics.registry, "http_request_duration_seconds_count")).toEqual([{ name: "http_request_duration_seconds_count", labels, value: 1 }]);
    const buckets = await scrape(metrics.registry, "http_request_duration_seconds_bucket", labels);
    expect(buckets.map((bucket) => bucket.labels["le"])).toEqual(["0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "2.5", "5", "10", "+Inf"]);
    expect(buckets.at(-1)?.value).toBe(1);
  });

  it("puts all tenants into the same series", async () => {
    const { metrics, app } = setUp({ tenantOf: ({ headers }) => String(headers["x-test-tenant"]) });
    for (const tenant of ["acme", "globex"]) await app.inject({ method: "GET", url: "/plain", headers: { "x-test-tenant": tenant } });

    expect((await scrape(metrics.registry, "http_requests_total")).map(({ labels }) => labels["tenant"])).toEqual(["acme", "globex"]);
    expect((await scrape(metrics.registry, "http_request_duration_seconds_count")).map(({ value }) => value)).toEqual([2]);
  });

  it("counts in seconds: 80 ms of work are past the 50 ms bucket", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "GET", url: "/v1/slow" });

    const bucket = async (le: string) => (await scrape(metrics.registry, "http_request_duration_seconds_bucket", { route: "/v1/slow", le }))[0]?.value;
    expect(await bucket("0.05")).toBe(0);
    expect(await bucket("+Inf")).toBe(1);
    const [sum] = await scrape(metrics.registry, "http_request_duration_seconds_sum", { route: "/v1/slow" });
    // A timer may fire a few milliseconds early.
    expect(sum?.value).toBeGreaterThanOrEqual(0.07);
    expect(sum?.value).toBeLessThan(5);
  });

  it("runs from the arrival of the request, so what happens before the route is inside", async () => {
    const { metrics, app } = setUp({ before: () => wait(80) });

    expect((await app.inject({ method: "GET", url: "/v1/widgets/1", headers: KEY })).statusCode).toBe(200);

    const [sum] = await scrape(metrics.registry, "http_request_duration_seconds_sum", { route: "/v1/widgets/:id" });
    expect(sum?.value).toBeGreaterThanOrEqual(0.07);
  });
});

describe("a client that does not wait for its answer", () => {
  /** Sends a request to a handler that is still busy, hangs up, and lets the handler answer afterwards. */
  async function abandon(request: string, route: string): Promise<{ metrics: Metrics; waited: number }> {
    const { metrics, app } = setUp();
    let reached = (): void => undefined;
    const busy = new Promise<void>((resolve) => (reached = resolve));
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const handler = async () => {
      reached();
      await answered;
      return { ok: true };
    };
    app.route({ method: ["GET", "POST"], url: "/v1/busy", handler });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const client = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    client.write(request);
    await busy;
    await wait(60);
    client.destroy();
    await vi.waitFor(async () => expect(await requestsCounted(metrics.registry, { route })).toBe(1));
    answer();
    await wait(30);
    const [sum] = await scrape(metrics.registry, "http_request_duration_seconds_sum", { route });
    return { metrics, waited: sum?.value ?? 0 };
  }

  it.each([
    ["a payout's POST", "POST /v1/busy HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}"],
    ["a GET", "GET /v1/busy HTTP/1.1\r\nhost: x\r\n\r\n"],
  ])("counts %s once, as 499 and with the time it waited", async (_case, request) => {
    const { metrics, waited } = await abandon(request, "/v1/busy");

    expect(await requestsCounted(metrics.registry, { status_code: String(CLIENT_CLOSED_REQUEST) })).toBe(1);
    expect(await requestsCounted(metrics.registry)).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(0.055);
  });

  it("does not count an answered request again when its connection closes", async () => {
    const { metrics, app } = setUp();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const client = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    client.write("GET /plain HTTP/1.1\r\nhost: x\r\n\r\n");
    await once(client, "data");
    client.destroy();
    await wait(50);

    expect(await requestsCounted(metrics.registry, { status_code: "200" })).toBe(1);
    expect(await requestsCounted(metrics.registry)).toBe(1);
  });
});

describe("the registry", () => {
  it("carries prom-client's process metrics next to the two request metrics", async () => {
    const text = await setUp().metrics.registry.metrics();

    expect(text).toContain("# TYPE http_requests_total counter");
    expect(text).toContain("# TYPE http_request_duration_seconds histogram");
    expect(text).toContain("# TYPE process_cpu_seconds_total counter");
    expect(text).toContain("# TYPE nodejs_eventloop_lag_seconds gauge");
  });

  it("says which version runs before the first request", async () => {
    const samples = parseSamples(await setUp().metrics.registry.metrics());
    expect(samples.filter(({ name }) => name === "service_info")).toEqual([{ name: "service_info", labels: { version: "c0ffee" }, value: 1 }]);
  });

  it("is not shared: what one createMetrics call counted, another does not show", async () => {
    const one = setUp();
    const other = setUp();
    await one.app.inject({ method: "GET", url: "/plain" });

    expect(await requestsCounted(one.metrics.registry)).toBe(1);
    expect(await requestsCounted(other.metrics.registry)).toBe(0);
  });

  it("has no database pool series here: the provider passes no pool", async () => {
    expect(await setUp().metrics.registry.metrics()).not.toContain("db_pool");
  });

  it("would report a pool it was given as it is at each scrape", async () => {
    const pool = { totalCount: 4, idleCount: 1, waitingCount: 2 };
    const { registry } = createMetrics({ tenantOf: tenantOfRequest, version: "c0ffee", pool });
    const poolSeries = async () => parseSamples(await registry.metrics()).filter((sample) => sample.name.startsWith("db_pool_"));

    expect(await poolSeries()).toEqual([
      { name: "db_pool_connections", labels: { state: "total" }, value: 4 },
      { name: "db_pool_connections", labels: { state: "idle" }, value: 1 },
      { name: "db_pool_waiting_clients", labels: {}, value: 2 },
    ]);

    Object.assign(pool, { idleCount: 4, waitingCount: 0 });

    expect((await poolSeries()).map((sample) => sample.value)).toEqual([4, 4, 0]);
  });
});

describe("the metrics listener", () => {
  const listeners: MetricsServer[] = [];
  afterEach(async () => {
    await Promise.all(listeners.splice(0).map((listener) => listener.close().catch(() => undefined)));
  });

  /** Starts a listener on a free loopback port; `url` builds an address on it. */
  async function serve(metrics: Metrics): Promise<{ listener: MetricsServer; url: (path: string) => string }> {
    const listener = await startMetricsServer(metrics.registry, { port: 0, host: "127.0.0.1" });
    listeners.push(listener);
    return { listener, url: (path) => `http://127.0.0.1:${listener.port}${path}` };
  }

  it("answers GET /metrics with what the application recorded, in the Prometheus text format", async () => {
    const { metrics, app } = setUp();
    await app.inject({ method: "GET", url: "/v1/widgets/3", headers: KEY });
    const { url } = await serve(metrics);

    const response = await fetch(url("/metrics"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const body = await response.text();
    expect(body).toContain("# HELP http_requests_total ");
    expect(body).toContain('http_requests_total{method="GET",route="/v1/widgets/:id",status_code="200",tenant="none"} 1');
    expect(body).toContain('http_request_duration_seconds_count{method="GET",route="/v1/widgets/:id",status_code="200"} 1');
    expect(body).toContain("process_cpu_seconds_total");
  });

  it("keeps its own scrapes out of the request count", async () => {
    const { metrics } = setUp();
    const { url } = await serve(metrics);
    await (await fetch(url("/metrics"))).text();
    await (await fetch(url("/metrics"))).text();

    expect(await requestsCounted(metrics.registry)).toBe(0);
  });

  it("looks at the path only, whatever query string follows it", async () => {
    const { url } = await serve(setUp().metrics);

    const response = await fetch(url("/metrics?name[]=http_requests_total"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("# TYPE http_requests_total counter");
  });

  it.each(["/", "/metrics/", "/METRICS", "/metrics/more", "/metrics2", "//metrics", "/health/ready", "/v1/test-mode", "/checkout/cs_1"])(
    "answers 404 and no metrics on %s",
    async (path) => {
      const { url } = await serve(setUp().metrics);

      const response = await fetch(url(path));

      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found\n");
    },
  );

  it.each(["POST", "PUT", "DELETE", "HEAD"])("answers 405 with Allow: GET to %s /metrics", async (method) => {
    const { url } = await serve(setUp().metrics);

    const response = await fetch(url("/metrics"), { method });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(await response.text()).not.toContain("# TYPE");
  });

  it("answers 500 without the reason when the registry cannot be read", async () => {
    const { metrics } = setUp();
    vi.spyOn(metrics.registry, "metrics").mockRejectedValue(new Error("collector 7 failed on a secret detail"));
    const { url } = await serve(metrics);

    const response = await fetch(url("/metrics"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("The metrics could not be collected\n");
  });

  it("tells which port it got, and does not start on one that is taken", async () => {
    const { metrics } = setUp();
    const { listener } = await serve(metrics);

    expect(listener.port).toBeGreaterThan(0);
    await expect(startMetricsServer(metrics.registry, { port: listener.port, host: "127.0.0.1" })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("binds every interface when no host is given, as a Pod needs", async () => {
    const listener = await startMetricsServer(setUp().metrics.registry, { port: 0 });
    listeners.push(listener);

    expect((await fetch(`http://127.0.0.1:${listener.port}/metrics`)).status).toBe(200);
  });

  it("closes without waiting for a scraper's idle connection, and then answers nothing", async () => {
    const { listener, url } = await serve(setUp().metrics);
    await (await fetch(url("/metrics"), { headers: { connection: "keep-alive" } })).text();
    const started = Date.now();

    await listener.close();

    expect(Date.now() - started).toBeLessThan(500);
    await expect(fetch(url("/metrics"))).rejects.toThrow();
  });

  it("waits a second for a scrape it is still answering, then cuts it", async () => {
    const { metrics } = setUp();
    let reached = (): void => undefined;
    const collecting = new Promise<void>((resolve) => (reached = resolve));
    // A collection that never ends.
    vi.spyOn(metrics.registry, "metrics").mockImplementation(() => {
      reached();
      return new Promise<string>(() => undefined);
    });
    const { listener, url } = await serve(metrics);
    const outcome = fetch(url("/metrics")).then(
      () => "answered",
      () => "cut",
    );
    await collecting;
    const started = Date.now();

    await listener.close();

    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(950);
    expect(took).toBeLessThan(3000);
    await expect(outcome).resolves.toBe("cut");
  });
});
