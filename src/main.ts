import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration -> adapters -> web application. Nothing else wires things together.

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

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildApp({ logger, health: { isDraining: () => shuttingDown } });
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
