import type { Logger } from "pino";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMetrics } from "./adapters/metrics/metrics.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { PeriodicJob, TimerScheduler } from "./adapters/timers.js";
import { fetchPost } from "./adapters/webhooks/fetch-post.js";
import { WebhookSender } from "./adapters/webhooks/webhook-sender.js";
import type { PostFn } from "./adapters/webhooks/webhook-sender.js";
import type { Config } from "./config.js";
import { CompleteCheckout, CreateCheckoutSession, ExpireSessions, GetCheckoutSession } from "./usecases/checkout-sessions.js";
import { CreatePayout, GetPayout, SettlePayout } from "./usecases/payouts.js";
import type { Clock, UseCaseDeps } from "./usecases/ports.js";
import { GetEvent, GetTestMode, SetTestMode } from "./usecases/test-mode.js";
import { buildApp } from "./web/app.js";
import type { WebDeps } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";

// Composition root: settings -> adapters -> use cases -> web application. Nothing else wires things together;
// main.ts starts what this builds, and the flow tests build the same thing with test settings.

/** Sessions nobody opens again expire within this long after their time; reading one expires it at once. */
export const SWEEP_EVERY_MS = 60_000;

export type ProviderSettings = Pick<
  Config,
  | "version"
  | "providerApiKey"
  | "webhookSecret"
  | "webhookUrl"
  | "webhookConcurrency"
  | "publicBaseUrl"
  | "checkoutTtlMinutes"
  | "payoutDelayMs"
  | "storeCap"
  | "storeKeepMinutes"
  | "load"
>;

export interface ProviderParts {
  logger: Logger;
  /** Traces the requests; left out, only the webhooks of a traced caller are (most tests). */
  tracing?: WebDeps["tracing"];
  clock?: Clock;
  post?: PostFn;
  /** The wait before the first webhook retry; the tests shorten it. */
  retryBaseDelayMs?: number;
}

/** Builds the provider without starting anything: no port is open, no timer runs. */
export function composeProvider(settings: ProviderSettings, parts: ProviderParts) {
  const { logger } = parts;
  const clock = parts.clock ?? systemClock;
  const store = new MemoryStore(settings.storeCap, settings.storeKeepMinutes * 60_000);
  const webhooks = new WebhookSender({
    url: settings.webhookUrl,
    secret: settings.webhookSecret,
    concurrency: settings.webhookConcurrency,
    post: parts.post ?? fetchPost,
    clock,
    logger,
    // The memory store answers at once; a failure here only loses the progress that GET /v1/events shows.
    report: (eventId, delivery) => void store.setDelivery(eventId, delivery),
    traceOf: (objectId) => store.traceOf(objectId),
    ...(parts.retryBaseDelayMs === undefined ? {} : { baseDelayMs: parts.retryBaseDelayMs }),
  });
  const deps: UseCaseDeps = { store, clock, ids: randomIds, webhooks, logger };
  const scheduler = new TimerScheduler(logger);
  const expireSessions = new ExpireSessions(deps);
  const sweeper = new PeriodicJob({ name: "expire sessions", everyMs: SWEEP_EVERY_MS, run: () => expireSessions.execute(), logger });

  // The registry is the provider's own; main.ts serves it on the metrics port.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: settings.version });

  // True from the first SIGTERM on; the readiness probe reads it.
  let draining = false;
  const app = buildApp({
    logger,
    apiKey: settings.providerApiKey,
    publicBaseUrl: settings.publicBaseUrl,
    clock,
    health: { isDraining: () => draining },
    metrics,
    tracing: parts.tracing,
    load: settings.load,
    useCases: {
      createCheckoutSession: new CreateCheckoutSession(deps, settings.checkoutTtlMinutes),
      getCheckoutSession: new GetCheckoutSession(deps),
      completeCheckout: new CompleteCheckout(deps),
      createPayout: new CreatePayout(deps, scheduler, settings.payoutDelayMs, new SettlePayout(deps)),
      getPayout: new GetPayout(deps),
      getEvent: new GetEvent(deps),
      getTestMode: new GetTestMode(deps),
      setTestMode: new SetTestMode(deps),
    },
  });

  return {
    app,
    metrics,
    store,
    webhooks,
    scheduler,
    sweeper,
    expireSessions,
    drain: (): void => {
      draining = true;
    },
  };
}

export type Provider = ReturnType<typeof composeProvider>;
