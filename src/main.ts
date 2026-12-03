import { MemoryStore } from "./adapters/memory/memory-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { PeriodicJob, TimerScheduler } from "./adapters/timers.js";
import { fetchPost } from "./adapters/webhooks/fetch-post.js";
import { WebhookSender } from "./adapters/webhooks/webhook-sender.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { CompleteCheckout, CreateCheckoutSession, ExpireSessions, GetCheckoutSession } from "./usecases/checkout-sessions.js";
import { CreatePayout, GetPayout, SettlePayout } from "./usecases/payouts.js";
import type { UseCaseDeps } from "./usecases/ports.js";
import { GetEvent, GetTestMode, SetTestMode } from "./usecases/test-mode.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

// Sessions nobody opens again expire within this long after their time; reading one expires it at once.
const SWEEP_EVERY_MS = 60_000;

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting payment-provider");
  if (config.usesLocalSecrets) {
    logger.warn({}, "PROVIDER_API_KEY or WEBHOOK_SECRET is not set: using the local development value (APP_ENV=local)");
  }
  logger.info({ cap: config.storeCap }, "Everything is kept in memory: a restart forgets every session and payout");

  const store = new MemoryStore(config.storeCap);
  const webhooks = new WebhookSender({
    url: config.webhookUrl,
    secret: config.webhookSecret,
    post: fetchPost,
    clock: systemClock,
    logger,
    // The memory store answers at once; a failure here only loses the progress that GET /v1/events shows.
    report: (eventId, delivery) => void store.setDelivery(eventId, delivery),
  });
  const deps: UseCaseDeps = { store, clock: systemClock, ids: randomIds, webhooks, logger };
  // Settles the payouts after their delay.
  const scheduler = new TimerScheduler(logger);
  const useCases = {
    createCheckoutSession: new CreateCheckoutSession(deps, config.checkoutTtlMinutes),
    getCheckoutSession: new GetCheckoutSession(deps),
    completeCheckout: new CompleteCheckout(deps),
    createPayout: new CreatePayout(deps, scheduler, config.payoutDelayMs, new SettlePayout(deps)),
    getPayout: new GetPayout(deps),
    getEvent: new GetEvent(deps),
    getTestMode: new GetTestMode(deps),
    setTestMode: new SetTestMode(deps),
  };
  const expireSessions = new ExpireSessions(deps);
  const sweeper = new PeriodicJob({ name: "expire sessions", everyMs: SWEEP_EVERY_MS, run: () => expireSessions.execute(), logger });

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildApp({
    logger,
    useCases,
    apiKey: config.providerApiKey,
    publicBaseUrl: config.publicBaseUrl,
    health: { isDraining: () => shuttingDown },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
  sweeper.start();

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: async () => {
        await app.close();
      },
      stopSweeper: () => sweeper.stop(),
      stopPayouts: () => scheduler.stop(),
      stopWebhooks: () => webhooks.stop(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(process, shutdown);
}

main().catch((error: unknown) => {
  console.error("payment-provider failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
