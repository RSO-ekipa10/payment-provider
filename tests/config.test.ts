import { describe, expect, it } from "vitest";
import { ConfigError, LOCAL_API_KEY, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

// The settings production requires, with values that pass.
const production = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  PROVIDER_API_KEY: "prod-api-key-0123456789",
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
      port: 8080,
      logLevel: "info",
      providerApiKey: "prod-api-key-0123456789",
      usesLocalSecrets: false,
      publicBaseUrl: "https://chance.example.test",
      checkoutTtlMinutes: 30,
      storeCap: 10_000,
      shutdownDelayMs: 5000,
    });
  });

  it("lets only APP_ENV=local leave out the key and the public address, and says it used the local key", () => {
    expect(loadConfig({ APP_ENV: "local", PORT: "8082" })).toMatchObject({
      providerApiKey: LOCAL_API_KEY,
      usesLocalSecrets: true,
      publicBaseUrl: "http://localhost:8082",
    });
    expect(loadConfig({ APP_ENV: "local", PROVIDER_API_KEY: "short" })).toMatchObject({ providerApiKey: "short", usesLocalSecrets: false });
  });

  it("requires the key and the public address everywhere else", () => {
    expect(problemsOf({})).toEqual([expect.stringContaining("PROVIDER_API_KEY is required"), expect.stringContaining("PUBLIC_BASE_URL is required")]);
    expect(problemsOf({ APP_ENV: "dev" })).toHaveLength(2);
  });

  it("refuses a short key and the local one, without printing either", () => {
    expect(problemsOf(production({ PROVIDER_API_KEY: "short-key" }))).toEqual(["PROVIDER_API_KEY must have at least 16 characters"]);
    const problems = problemsOf(production({ PROVIDER_API_KEY: LOCAL_API_KEY }));
    expect(problems).toEqual(["PROVIDER_API_KEY must not be the local development value"]);
    expect(problems.join()).not.toContain(LOCAL_API_KEY);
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
    const config = loadConfig(production({ PORT: "9090", SHUTDOWN_DELAY_MS: "1000", LOG_LEVEL: "debug", CHECKOUT_TTL_MINUTES: "5", STORE_CAP: "50" }));
    expect(config).toMatchObject({ port: 9090, shutdownDelayMs: 1000, logLevel: "debug", checkoutTtlMinutes: 5, storeCap: 50 });
    const refused = [
      ["PORT", "0"],
      ["PORT", "70000"],
      ["PORT", "80.5"],
      ["PORT", "abc"],
      ["SHUTDOWN_DELAY_MS", "-1"],
      ["SHUTDOWN_DELAY_MS", String(MAX_SHUTDOWN_DELAY_MS + 1)],
      ["CHECKOUT_TTL_MINUTES", "0"],
      ["CHECKOUT_TTL_MINUTES", "1441"],
      ["STORE_CAP", "9"],
      ["STORE_CAP", "1000001"],
    ] as const;
    for (const [name, value] of refused) {
      expect(problemsOf(production({ [name]: value })), `${name}=${value}`).toEqual([expect.stringContaining(`${name} must be an integer`)]);
    }
  });

  it("waits 5 seconds after SIGTERM by default, and not at all in a local run", () => {
    expect(loadConfig(production()).shutdownDelayMs).toBe(5000);
    expect(loadConfig({ APP_ENV: "local" }).shutdownDelayMs).toBe(0);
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
