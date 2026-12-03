import { describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

// The settings production requires; none yet.
const production = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...extra });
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
  it("reads the numbers and rejects what is out of range or not a whole number", () => {
    const config = loadConfig(production({ PORT: "9090", SHUTDOWN_DELAY_MS: "1000", LOG_LEVEL: "debug" }));
    expect(config).toMatchObject({ port: 9090, shutdownDelayMs: 1000, logLevel: "debug" });
    for (const [name, value] of [["PORT", "0"], ["PORT", "70000"], ["PORT", "80.5"], ["PORT", "abc"], ["SHUTDOWN_DELAY_MS", "-1"], ["SHUTDOWN_DELAY_MS", String(MAX_SHUTDOWN_DELAY_MS + 1)]] as const) {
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
