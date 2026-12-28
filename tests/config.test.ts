import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, LOCAL_API_KEY, LOCAL_WEBHOOK_SECRET, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

// The settings production requires, with values that pass.
const production = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  PROVIDER_API_KEY: "prod-api-key-0123456789",
  WEBHOOK_SECRET: "prod-webhook-secret-0123456789",
  PUBLIC_BASE_URL: "https://chance.example.test",
  ...extra,
});
const problemsOf = (env: NodeJS.ProcessEnv): string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
};

describe("loadConfig", () => {
  it("accepts a production setting and fills in the defaults", () => {
    expect(loadConfig(production())).toEqual({
      appEnv: "production",
      isLocal: false,
      version: "unknown",
      port: 8080,
      metricsPort: 9464,
      logLevel: "info",
      logLevelFixed: false,
      runtimeConfigDir: null,
      runtimeConfigPollMs: 10_000,
      tracesEndpoint: null,
      providerApiKey: "prod-api-key-0123456789",
      webhookSecret: "prod-webhook-secret-0123456789",
      usesLocalSecrets: false,
      webhookUrl: "http://payments:8080/v1/webhooks/payment-provider",
      webhookConcurrency: 5,
      publicBaseUrl: "https://chance.example.test",
      checkoutTtlMinutes: 30,
      storeCap: 10_000,
      storeKeepMinutes: 60,
      load: { maxInFlight: 100, maxEventLoopDelayMs: 500 },
      payoutDelayMs: 2000,
      shutdownDelayMs: 5000,
    });
  });

  it("lets the mounted file change the log level, unless the environment set it", () => {
    expect(loadConfig(production())).toMatchObject({ runtimeConfigDir: null, logLevelFixed: false });
    const mounted = loadConfig(production({ RUNTIME_CONFIG_DIR: "/etc/payment-provider/runtime", RUNTIME_CONFIG_POLL_MS: "2000", LOG_LEVEL: "info" }));
    expect(mounted).toMatchObject({ runtimeConfigDir: "/etc/payment-provider/runtime", runtimeConfigPollMs: 2000, logLevelFixed: true });
    expect(problemsOf(production({ RUNTIME_CONFIG_POLL_MS: "10" }))).toEqual(["RUNTIME_CONFIG_POLL_MS must be an integer from 1000 to 3600000"]);
  });

  it("lets only APP_ENV=local leave out the secrets and the public address, and says it used a local secret", () => {
    expect(loadConfig({ APP_ENV: "local", PORT: "8082" })).toMatchObject({
      providerApiKey: LOCAL_API_KEY,
      webhookSecret: LOCAL_WEBHOOK_SECRET,
      usesLocalSecrets: true,
      publicBaseUrl: "http://localhost:8082",
    });
    expect(loadConfig({ APP_ENV: "local", PROVIDER_API_KEY: "short", WEBHOOK_SECRET: "short" })).toMatchObject({ usesLocalSecrets: false });
    expect(loadConfig({ APP_ENV: "local", PROVIDER_API_KEY: "short" })).toMatchObject({ webhookSecret: LOCAL_WEBHOOK_SECRET, usesLocalSecrets: true });
  });

  it("requires both secrets and the public address everywhere else", () => {
    expect(problemsOf({})).toEqual([
      expect.stringContaining("PROVIDER_API_KEY is required"),
      expect.stringContaining("WEBHOOK_SECRET is required"),
      expect.stringContaining("PUBLIC_BASE_URL is required"),
    ]);
    expect(problemsOf({ APP_ENV: "dev" })).toHaveLength(3);
  });

  it.each([
    ["PROVIDER_API_KEY", LOCAL_API_KEY],
    ["WEBHOOK_SECRET", LOCAL_WEBHOOK_SECRET],
  ])("refuses a short %s and the local one, without printing either", (name, local) => {
    expect(problemsOf(production({ [name]: "short-value" }))).toEqual([`${name} must have at least 16 characters`]);
    const problems = problemsOf(production({ [name]: local }));
    expect(problems).toEqual([`${name} must not be the local development value`]);
    expect(problems.join()).not.toContain(local);
  });

  it("takes another webhook URL, with the rules of the public address", () => {
    expect(loadConfig(production({ WEBHOOK_URL: "https://payments.example.test/hooks" })).webhookUrl).toBe("https://payments.example.test/hooks");
    expect(problemsOf(production({ WEBHOOK_URL: "https://payments.example.test/hooks?token=1" }))).toEqual([
      "WEBHOOK_URL must be an http or https URL without a query or a fragment",
    ]);
    const login = problemsOf(production({ WEBHOOK_URL: "https://user:hunter2@payments.example.test/" }));
    expect(login).toEqual(["WEBHOOK_URL must not contain a user name or a password"]);
    expect(login.join()).not.toContain("hunter2");
  });

  it("takes the public address without its trailing slashes, and refuses anything but a plain http or https URL", () => {
    expect(loadConfig(production({ PUBLIC_BASE_URL: "https://chance.example.test/pay//" })).publicBaseUrl).toBe("https://chance.example.test/pay");
    for (const url of ["ftp://chance.example.test", "chance.example.test", "https://chance.example.test/?x=1", "https://chance.example.test/#top"]) {
      expect(problemsOf(production({ PUBLIC_BASE_URL: url })), url).toEqual(["PUBLIC_BASE_URL must be an http or https URL without a query or a fragment"]);
    }
  });

  it("refuses a public address with a login, and does not print it", () => {
    const problems = problemsOf(production({ PUBLIC_BASE_URL: "https://admin:hunter2@chance.example.test" }));
    expect(problems).toEqual(["PUBLIC_BASE_URL must not contain a user name or a password"]);
    expect(problems.join()).not.toContain("hunter2");
  });

  it("reads the numbers and rejects what is out of range or not a whole number", () => {
    const config = loadConfig(production({ PORT: "9090", SHUTDOWN_DELAY_MS: "1000", LOG_LEVEL: "debug", CHECKOUT_TTL_MINUTES: "5", STORE_CAP: "50", PAYOUT_DELAY_MS: "0", WEBHOOK_CONCURRENCY: "2" }));
    expect(config).toMatchObject({ port: 9090, shutdownDelayMs: 1000, logLevel: "debug", checkoutTtlMinutes: 5, storeCap: 50, payoutDelayMs: 0, webhookConcurrency: 2 });
    const refused = [
      ["PORT", "0"],
      ["PORT", "70000"],
      ["PORT", "80.5"],
      ["PORT", "abc"],
      ["WEBHOOK_CONCURRENCY", "0"],
      ["WEBHOOK_CONCURRENCY", "101"],
      ["MAX_REQUESTS_IN_FLIGHT", "0"],
      ["MAX_EVENT_LOOP_DELAY_MS", "19"],
      ["SHUTDOWN_DELAY_MS", "-1"],
      ["SHUTDOWN_DELAY_MS", String(MAX_SHUTDOWN_DELAY_MS + 1)],
      ["CHECKOUT_TTL_MINUTES", "0"],
      ["CHECKOUT_TTL_MINUTES", "1441"],
      ["STORE_CAP", "9"],
      ["STORE_CAP", "1000001"],
      ["PAYOUT_DELAY_MS", "-1"],
      ["PAYOUT_DELAY_MS", "3600001"],
    ] as const;
    for (const [name, value] of refused) {
      expect(problemsOf(production({ [name]: value })), `${name}=${value}`).toEqual([expect.stringContaining(`${name} must be an integer`)]);
    }
  });

  it("puts the metrics listener on 9464 unless METRICS_PORT says otherwise, in production and locally", () => {
    expect(loadConfig(production()).metricsPort).toBe(9464);
    expect(loadConfig({ APP_ENV: "local" }).metricsPort).toBe(9464);
    expect(loadConfig(production({ METRICS_PORT: "9100" }))).toMatchObject({ port: 8080, metricsPort: 9100 });
    for (const value of ["0", "65536", "9464.5", "metrics"]) {
      expect(problemsOf(production({ METRICS_PORT: value })), value).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
    }
  });

  it("refuses the same port for the API and the metrics, whichever of the two was moved", () => {
    const same = ["METRICS_PORT must differ from PORT (the API port never serves /metrics)"];
    expect(problemsOf(production({ METRICS_PORT: "8080" }))).toEqual(same);
    expect(problemsOf(production({ PORT: "9464" }))).toEqual(same);
    expect(problemsOf(production({ PORT: "7000", METRICS_PORT: "7000" }))).toEqual(same);
    expect(loadConfig(production({ PORT: "9464", METRICS_PORT: "8080" }))).toMatchObject({ port: 9464, metricsPort: 8080 });
  });

  it("waits 5 seconds after SIGTERM by default, and not at all in a local run", () => {
    expect(loadConfig(production()).shutdownDelayMs).toBe(5000);
    expect(loadConfig({ APP_ENV: "local" }).shutdownDelayMs).toBe(0);
  });

  it("takes the version the image was built with, and calls an empty one unknown", () => {
    expect(loadConfig(production({ SERVICE_VERSION: "4f2e1b3" })).version).toBe("4f2e1b3");
    expect(loadConfig(production({ SERVICE_VERSION: "" })).version).toBe("unknown");
  });

  it("sends traces nowhere unless it is told where, and takes a plain http or https URL only", () => {
    expect(loadConfig(production({ OTEL_EXPORTER_OTLP_ENDPOINT: "" })).tracesEndpoint).toBeNull();
    expect(loadConfig(production({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318" })).tracesEndpoint).toBe("http://tempo:4318");
    for (const url of ["tempo:4318", "grpc://tempo:4317", "http://someone:leaked@tempo:4318"]) {
      const problems = problemsOf(production({ OTEL_EXPORTER_OTLP_ENDPOINT: url }));
      expect(problems, url).toEqual([expect.stringContaining("OTEL_EXPORTER_OTLP_ENDPOINT must")]);
      expect(problems.join()).not.toContain("leaked");
    }
  });

  it("rejects an unknown log level and a malformed APP_ENV", () => {
    expect(problemsOf(production({ LOG_LEVEL: "loud" }))).toEqual([expect.stringContaining("LOG_LEVEL must be one of")]);
    expect(problemsOf(production({ APP_ENV: "Prod Env" }))).toEqual(["APP_ENV must be lowercase letters, digits and dashes"]);
  });

  it("names every problem at once and never prints a value", () => {
    const env = { APP_ENV: "Leaked Env", PORT: "nope", LOG_LEVEL: "shouting", SHUTDOWN_DELAY_MS: "forever" };
    let message = "";
    try {
      loadConfig(env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Invalid configuration:/);
    for (const name of ["APP_ENV", "PORT", "LOG_LEVEL", "SHUTDOWN_DELAY_MS"]) expect(message).toContain(name);
    for (const value of ["Leaked Env", "nope", "shouting", "forever"]) expect(message).not.toContain(value);
  });

  it("trims the values", () => {
    expect(loadConfig(production({ PORT: "  9091\n", LOG_LEVEL: " warn ", APP_ENV: "\tdev ", SHUTDOWN_DELAY_MS: " 200 " }))).toMatchObject({
      port: 9091,
      logLevel: "warn",
      appEnv: "dev",
      shutdownDelayMs: 200,
    });
  });
});

describe("the settings in files of SECRETS_DIR", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "payment-provider-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("give both secrets, before variables of the same names", () => {
    writeFileSync(join(dir, "PROVIDER_API_KEY"), "api-key-of-the-file-0123\n");
    writeFileSync(join(dir, "WEBHOOK_SECRET"), "webhook-secret-of-the-file-0123\n");

    const config = loadConfig(production({ SECRETS_DIR: dir }));

    expect(config).toMatchObject({ providerApiKey: "api-key-of-the-file-0123", webhookSecret: "webhook-secret-of-the-file-0123" });
  });

  it("are held to the same rules: too short a key is refused, and not shown", () => {
    writeFileSync(join(dir, "PROVIDER_API_KEY"), "short-one");

    expect(problemsOf(production({ SECRETS_DIR: dir })).join()).toMatch(/^PROVIDER_API_KEY must (?!.*short-one)/);
  });

  it("stop the start when the directory is not there, with its name beside the other problems", () => {
    const gone = join(dir, "gone");
    expect(problemsOf({ ...production(), SECRETS_DIR: gone, PORT: "none" })).toEqual([
      `SECRETS_DIR: the directory ${gone} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });
});
