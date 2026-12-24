import type { Logger } from "./usecases/ports.js";

/** The longest that closing the server may take, counted after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** What a shutdown does, step by step. The composition root passes the real steps, the tests pass fakes. */
export interface ShutdownSteps {
  /** From now on readiness answers 503; requests are still served. */
  drain(): void;
  /** Stops accepting requests and finishes the ones in flight. */
  closeServer(): Promise<void>;
  /** Stops the sweep that expires sessions, after the run that is going. */
  stopSweeper(): Promise<void>;
  /** Drops the payouts waiting to settle and waits for a settlement that runs now. */
  stopPayouts(): Promise<void>;
  /** Stops the webhook sender: waiting retries are dropped, an attempt in flight finishes. */
  stopWebhooks(): Promise<void>;
  /** Sends the traces of all of the above, for a limited time. */
  stopTracing(): Promise<void>;
}

export interface ShutdownOptions {
  logger: Logger;
  /** How long the service keeps working after readiness turned 503, so the load balancer stops sending requests. */
  delayMs: number;
  /** Hard limit for the steps after the delay; past it the process exits with 1. Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit in production. */
  exit: (code: number) => void;
}

/**
 * Graceful shutdown on SIGTERM (Kubernetes) or SIGINT (a terminal), in two parts. The drain: readiness answers 503 at
 * once and the service keeps working for `delayMs`, because the load balancer needs a moment to stop sending requests
 * (without it, requests that arrive while the server closes fail with 502). Then the steps: stop accepting requests,
 * finish the ones in flight, and only then stop the sweep, the payout timers and the webhook sender, which those last
 * requests may still have fed, and last the tracing. A timer started with the drain exits with 1 when all of it takes
 * longer than `delayMs` plus `timeoutMs`, and it never keeps the process alive. A failing step exits with 1 as well. A
 * second signal changes nothing.
 *
 * The dependencies come in as arguments, so the order and the timing can be tested with fake timers.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();
    try {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      await steps.closeServer();
      await steps.stopSweeper();
      await steps.stopPayouts();
      await steps.stopWebhooks();
      await steps.stopTracing();
      logger.info({}, "Stopped");
      clearTimeout(hardExit);
      exit(0);
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      clearTimeout(hardExit);
      exit(1);
    }
  };
}

/** The part of `process` that delivers signals; the tests use an EventEmitter. */
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/**
 * Runs the shutdown on SIGTERM and SIGINT. The listeners stay registered: with `once`, a second signal would find no
 * listener and Node would end the process at once (exit 143) in the middle of the shutdown. The shutdown itself
 * ignores the repeat.
 */
export function registerShutdownSignals(source: SignalSource, shutdown: (signal: string) => Promise<void>): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    source.on(signal, () => void shutdown(signal));
  }
}
