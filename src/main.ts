import { MemoryStore } from "./adapters/memory/memory-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { CompleteCheckout, CreateCheckoutSession, GetCheckoutSession } from "./usecases/checkout-sessions.js";
import type { UseCaseDeps, WebhookQueue } from "./usecases/ports.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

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
  if (config.usesLocalSecrets) logger.warn({}, "PROVIDER_API_KEY is not set: using the local development value (APP_ENV=local)");
  logger.info({ cap: config.storeCap }, "Everything is kept in memory: a restart forgets every session");

  const store = new MemoryStore(config.storeCap);
  // Nothing sends the events yet: they are kept and logged.
  const webhooks: WebhookQueue = { enqueue: (event) => logger.info({ eventId: event.id, type: event.type }, "Recorded an event") };
  const deps: UseCaseDeps = { store, clock: systemClock, ids: randomIds, webhooks, logger };
  const useCases = {
    createCheckoutSession: new CreateCheckoutSession(deps, config.checkoutTtlMinutes),
    getCheckoutSession: new GetCheckoutSession(deps),
    completeCheckout: new CompleteCheckout(deps),
  };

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

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: async () => {
        await app.close();
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(process, shutdown);
}

main().catch((error: unknown) => {
  console.error("payment-provider failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
