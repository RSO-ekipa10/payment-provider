// Typed configuration, checked once at start: environment variables, and for the secrets the files of SECRETS_DIR, which
// a local run does without. A bad or missing setting stops the start with one message naming every problem; values are
// never printed (they may be secrets).

import { SecretFilesError, withSecretFiles } from "./secret-files.js";

/** The file in RUNTIME_CONFIG_DIR with the runtime key LOG_LEVEL (ADR-037). */
export const RUNTIME_CONFIG_FILE_NAME = "runtime.json";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export interface Config {
  /** "local" relaxes the checks; every other value (default "production") requires the settings. */
  appEnv: string;
  isLocal: boolean;
  /** The commit the image was built from, set by the image itself; "unknown" for any other build. */
  version: string;
  port: number;
  /** Where the listener of GET /metrics binds; never the API port. */
  metricsPort: number;
  logLevel: string;
  /** The environment set LOG_LEVEL, so the mounted file does not change it. */
  logLevelFixed: boolean;
  /** The mounted directory of runtime.json; null: no file is read. */
  runtimeConfigDir: string | null;
  /** The file is also read this often, since a ConfigMap update swaps a link that a watch can miss. */
  runtimeConfigPollMs: number;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  /** The one merchant's API key. */
  providerApiKey: string;
  /** Signs the webhooks. */
  webhookSecret: string;
  /** True when the API key or the webhook secret is the local development value (APP_ENV=local only). */
  usesLocalSecrets: boolean;
  /** Where the events are posted. */
  webhookUrl: string;
  /** How many events are posted at the same time. */
  webhookConcurrency: number;
  /** Where browsers reach the payment pages, without a trailing slash; every session's "url" starts with it. */
  publicBaseUrl: string;
  checkoutTtlMinutes: number;
  /** How long a payout stays pending before it is paid or declined. */
  payoutDelayMs: number;
  /** How many sessions, and how many payouts, the in-memory store keeps at most. */
  storeCap: number;
  storeKeepMinutes: number;
  /** When the service refuses requests at the door: too many in progress, or an event loop that lags this much. */
  load: { maxInFlight: number; maxEventLoopDelayMs: number };
  /**
   * After SIGTERM the service answers 503 on the readiness probe and keeps serving for this long, so the load balancer
   * and the endpoints stop sending requests; only then does it close the server.
   */
  shutdownDelayMs: number;
}

/** Longest drain delay: with the 10 seconds a shutdown may take after it, it ends inside the chart's 30 seconds. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

/** The shortest secret production accepts. */
export const MIN_SECRET_LENGTH = 16;

export const LOCAL_API_KEY = "provider-local-api-key"; // hooks:allow local development only
export const LOCAL_WEBHOOK_SECRET = "provider-local-webhook-secret"; // hooks:allow local development only

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  let settings = env;
  try {
    settings = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    problems.push(error.message);
  }
  const text = (name: string): string | undefined => {
    const value = settings[name]?.trim();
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
  const metricsPort = integer("METRICS_PORT", 9464, 1, 65535);
  // The gateway routes to the API port, so /metrics must not be reachable there; and two listeners need two ports.
  if (metricsPort === port) problems.push("METRICS_PORT must differ from PORT (the API port never serves /metrics)");

  /** An http or https address without query or fragment; one with a login is named too, never shown. */
  const address = (name: string, value: string): string => {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (url === null || !["http:", "https:"].includes(url.protocol) || url.search !== "" || url.hash !== "") {
      problems.push(`${name} must be an http or https URL without a query or a fragment`);
    } else if (url.username !== "" || url.password !== "") {
      // It would end up in logs, in every session's "url" and in redirects.
      problems.push(`${name} must not contain a user name or a password`);
    }
    return value;
  };

  let usesLocalSecrets = false;
  /** Production needs a value of some length that is not the local one; a local run may fall back to `local`. */
  const secret = (name: string, local: string, what: string): string => {
    const value = text(name);
    if (value === undefined) {
      if (isLocal) usesLocalSecrets = true;
      else problems.push(`${name} is required (${what}); only APP_ENV=local may leave it out`);
      return local;
    }
    if (!isLocal && value.length < MIN_SECRET_LENGTH) problems.push(`${name} must have at least ${MIN_SECRET_LENGTH} characters`);
    if (!isLocal && value === local) problems.push(`${name} must not be the local development value`);
    return value;
  };
  const providerApiKey = secret("PROVIDER_API_KEY", LOCAL_API_KEY, "the key the payments service sends as a bearer token");
  const webhookSecret = secret("WEBHOOK_SECRET", LOCAL_WEBHOOK_SECRET, "the secret that signs the webhooks");
  const webhookUrl = address("WEBHOOK_URL", text("WEBHOOK_URL") ?? "http://payments:8080/v1/webhooks/payment-provider");

  const publicText = text("PUBLIC_BASE_URL");
  if (publicText === undefined && !isLocal) {
    problems.push("PUBLIC_BASE_URL is required (where browsers reach the payment pages); only APP_ENV=local may leave it out");
  }
  const publicBaseUrl = publicText === undefined ? `http://localhost:${port}` : address("PUBLIC_BASE_URL", publicText).replace(/\/+$/, "");
  const tracesText = text("OTEL_EXPORTER_OTLP_ENDPOINT");

  const config: Config = {
    appEnv,
    isLocal,
    version: text("SERVICE_VERSION") ?? "unknown",
    port,
    metricsPort,
    logLevel,
    logLevelFixed: text("LOG_LEVEL") !== undefined,
    runtimeConfigDir: text("RUNTIME_CONFIG_DIR") ?? null,
    runtimeConfigPollMs: integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000),
    tracesEndpoint: tracesText === undefined ? null : address("OTEL_EXPORTER_OTLP_ENDPOINT", tracesText),
    providerApiKey,
    webhookSecret,
    usesLocalSecrets,
    webhookUrl,
    webhookConcurrency: integer("WEBHOOK_CONCURRENCY", 5, 1, 100),
    publicBaseUrl,
    checkoutTtlMinutes: integer("CHECKOUT_TTL_MINUTES", 30, 1, 1440),
    payoutDelayMs: integer("PAYOUT_DELAY_MS", 2000, 0, 3_600_000),
    storeCap: integer("STORE_CAP", 10_000, 10, 1_000_000),
    storeKeepMinutes: integer("STORE_KEEP_MINUTES", 60, 0, 1440),
    load: {
      maxInFlight: integer("MAX_REQUESTS_IN_FLIGHT", 100, 1, 10_000),
      maxEventLoopDelayMs: integer("MAX_EVENT_LOOP_DELAY_MS", 500, 20, 10_000),
    },
    // A local run gets no traffic routed to it, so it does not wait.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
