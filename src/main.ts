import { join } from "node:path";
import { logLevelFile } from "./adapters/config/log-level-file.js";
import { startMetricsServer } from "./adapters/metrics/metrics.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { composeProvider } from "./compose.js";
import { ConfigError, LOG_LEVELS, RUNTIME_CONFIG_FILE_NAME, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { tenantOfRequest } from "./web/auth.js";

// Starts what compose.ts builds and stops it again on a signal; process-level things only.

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
  const logger = createLogger(config.logLevel, config.version);
  logger.info({ appEnv: config.appEnv }, "Starting payment-provider");
  const tracing = await startTracing({ service: "payment-provider", version: config.version, endpoint: config.tracesEndpoint, tenantOf: tenantOfRequest, logger });
  const levelFile = logLevelFile({
    path: config.runtimeConfigDir === null || config.logLevelFixed ? null : join(config.runtimeConfigDir, RUNTIME_CONFIG_FILE_NAME),
    pollMs: config.runtimeConfigPollMs,
    logger,
    levels: LOG_LEVELS,
  });
  await levelFile.start();
  if (config.usesLocalSecrets) {
    logger.warn({}, "PROVIDER_API_KEY or WEBHOOK_SECRET is not set: using the local development value (APP_ENV=local)");
  }
  logger.info({ cap: config.storeCap }, "Everything is kept in memory: a restart forgets every session and payout");

  const provider = composeProvider(config, { logger, tracing });

  // A listener of its own: the API port, which the gateway routes to, never serves /metrics.
  const metricsServer = await startMetricsServer(provider.metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");

  await provider.app.listen({ host: "0.0.0.0", port: config.port });
  provider.sweeper.start();

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: provider.drain,
      // The API first: a scrape that comes while it closes still reads the requests that were in flight.
      closeServer: async () => {
        await provider.app.close();
        await metricsServer.close();
      },
      stopSweeper: () => provider.sweeper.stop(),
      stopPayouts: () => provider.scheduler.stop(),
      stopWebhooks: () => provider.webhooks.stop(),
      stopTracing: () => {
        levelFile.stop();
        return tracing.stop();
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
