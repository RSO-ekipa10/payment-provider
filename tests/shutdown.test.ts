import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import { RecordingLogger, createHarness } from "./support/harness.js";

const ORDER = ["drain", "closeServer", "stopSweeper", "stopPayouts", "stopWebhooks", "stopTracing"];

/** Steps that only note their name; `overrides` replace single steps. */
function recordingSteps(order: string[], overrides: Partial<ShutdownSteps> = {}): ShutdownSteps {
  return {
    drain: () => {
      order.push("drain");
    },
    closeServer: () => {
      order.push("closeServer");
      return Promise.resolve();
    },
    stopSweeper: () => {
      order.push("stopSweeper");
      return Promise.resolve();
    },
    stopPayouts: () => {
      order.push("stopPayouts");
      return Promise.resolve();
    },
    stopWebhooks: () => {
      order.push("stopWebhooks");
      return Promise.resolve();
    },
    stopTracing: () => {
      order.push("stopTracing");
      return Promise.resolve();
    },
    ...overrides,
  };
}

// Only the timers of the shutdown are faked: the application under test needs the real setImmediate and Date.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("graceful shutdown", () => {
  it("drains at once, keeps serving for the delay, then closes the server and exits with 0", async () => {
    vi.useRealTimers(); // the harness builds the application first
    const h = await createHarness();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const order: string[] = [];
    const exit = vi.fn();
    const logger = new RecordingLogger();
    const shutdown = createShutdown(
      recordingSteps(order, {
        drain: () => {
          order.push("drain");
          h.setDraining(true);
        },
        closeServer: async () => {
          order.push("closeServer");
          await h.app.close();
        },
      }),
      { logger, delayMs: 5000, exit },
    );

    const done = shutdown("SIGTERM");

    // Readiness turned 503 in the same moment; nothing is closed yet.
    expect(order).toEqual(["drain"]);
    expect(logger.lines[0]).toMatchObject({ level: "info", fields: { signal: "SIGTERM", delayMs: 5000 } });
    await vi.advanceTimersByTimeAsync(4999);
    expect(order).toEqual(["drain"]);
    // A millisecond before the delay is over the service still answers: not ready, but alive.
    const ready = await h.call({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({ code: "shutting_down" });
    expect((await h.call({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(order).toEqual(ORDER);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(logger.lines.map((line) => line.message)).toEqual(["Shutting down: the readiness probe now answers 503", "Stopped"]);
    // The hard-exit timer is gone after a clean stop.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exits only when the server has finished closing", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const exit = vi.fn();
    const shutdown = createShutdown(
      recordingSteps(order, {
        closeServer: async () => {
          order.push("closeServer");
          await gate;
          order.push("closeServer finished");
        },
      }),
      { logger: new RecordingLogger(), delayMs: 0, exit },
    );

    const done = shutdown("SIGINT");
    await vi.advanceTimersByTimeAsync(0);

    // Requests in flight are still finishing: no exit yet.
    expect(order).toEqual(["drain", "closeServer"]);
    expect(exit).not.toHaveBeenCalled();
    release();
    await done;
    expect(order).toEqual(["drain", "closeServer", "closeServer finished", "stopSweeper", "stopPayouts", "stopWebhooks", "stopTracing"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("does not wait at all without a delay, and ignores a second signal", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown(recordingSteps(order), { logger: new RecordingLogger(), delayMs: 0, exit });

    await shutdown("SIGTERM");
    await shutdown("SIGINT");

    expect(order).toEqual(ORDER);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("keeps listening to the signals after the first one, so that a second SIGTERM or a SIGINT does not kill the process", async () => {
    // With process.once the listener would be gone after the first signal, and Node would end the process on the
    // next one (exit 143) in the middle of the shutdown. The listener stays; createShutdown ignores the repeat.
    const signals = new EventEmitter();
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = vi.fn(createShutdown(recordingSteps(order), { logger: new RecordingLogger(), delayMs: 0, exit }));
    registerShutdownSignals(signals, shutdown);

    signals.emit("SIGTERM");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(0);

    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);
    expect(shutdown.mock.calls.map(([signal]) => signal)).toEqual(["SIGTERM", "SIGTERM", "SIGINT"]);
    expect(order).toEqual(ORDER);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("exits with 1 when the steps take longer than the delay plus the timeout, and not earlier", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const logger = new RecordingLogger();
    const timers: Array<{ ms: number | undefined; timer: NodeJS.Timeout }> = [];
    const fakeSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((handler: () => void, ms?: number) => {
      const timer = fakeSetTimeout(handler, ms);
      timers.push({ ms, timer });
      return timer;
    });
    // The server never finishes closing (a connection that does not end).
    const shutdown = createShutdown(recordingSteps(order, { closeServer: () => new Promise<void>(() => undefined) }), { logger, delayMs: 2000, exit });

    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(2000 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(order).toEqual(["drain"]);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", message: "Shutdown took too long; exiting" });
    // A finished process must not be kept alive by the timer: it is unref'd.
    const hardExit = timers.find((entry) => entry.ms === 2000 + SHUTDOWN_TIMEOUT_MS);
    expect(hardExit?.timer.hasRef()).toBe(false);
  });

  it("takes the timeout from the options", async () => {
    const exit = vi.fn();
    const shutdown = createShutdown(recordingSteps([], { closeServer: () => new Promise<void>(() => undefined) }), {
      logger: new RecordingLogger(),
      delayMs: 0,
      timeoutMs: 250,
      exit,
    });

    void shutdown("SIGTERM");
    await vi.advanceTimersByTimeAsync(249);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits with 1 when a step fails and logs why", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const logger = new RecordingLogger();
    const failure = new Error("the server cannot close");
    const shutdown = createShutdown(
      recordingSteps(order, {
        closeServer: () => {
          order.push("closeServer");
          return Promise.reject(failure);
        },
      }),
      { logger, delayMs: 0, exit },
    );

    await shutdown("SIGTERM");

    expect(order).toEqual(["drain", "closeServer"]);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", message: "Shutdown failed", fields: { err: failure } });
    expect(vi.getTimerCount()).toBe(0);
  });
});
