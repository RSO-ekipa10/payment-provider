// Typed configuration from environment variables, checked once at start. A bad or missing setting stops the start
// with one message naming every problem; values are never printed (they may be secrets).

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export interface Config {
  /** "local" relaxes the checks; every other value (default "production") requires the settings. */
  appEnv: string;
  isLocal: boolean;
  port: number;
  logLevel: string;
  /**
   * After SIGTERM the service answers 503 on the readiness probe and keeps serving for this long, so the load balancer
   * and the endpoints stop sending requests; only then does it close the server.
   */
  shutdownDelayMs: number;
}

/** Longest drain delay: with the 10 seconds a shutdown may take after it, it ends inside the chart's 30 seconds. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);

  const port = integer("PORT", 8080, 1, 65535);

  const config: Config = {
    appEnv,
    isLocal,
    port,
    logLevel,
    // A local run gets no traffic routed to it, so it does not wait.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
