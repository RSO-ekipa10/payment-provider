import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeriodicJob } from "../../src/adapters/timers.js";
import { RecordingLogger } from "../support/harness.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PeriodicJob", () => {
  it("runs on every tick, one run at a time, and stop waits for the run that is going", async () => {
    let finish: () => void = () => undefined;
    let runs = 0;
    const job = new PeriodicJob({
      name: "test",
      everyMs: 1000,
      run: () => {
        runs += 1;
        return new Promise<void>((resolve) => (finish = resolve));
      },
      logger: new RecordingLogger(),
    });
    job.start();
    job.start();

    await vi.advanceTimersByTimeAsync(999);
    expect(runs).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(1);
    // Still running: the next ticks are skipped.
    await vi.advanceTimersByTimeAsync(3000);
    expect(runs).toBe(1);

    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runs).toBe(2);

    let stopped = false;
    const stopping = job.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(2);
  });

  it("logs a run that fails and runs again at the next tick", async () => {
    const logger = new RecordingLogger();
    let runs = 0;
    const job = new PeriodicJob({
      name: "sweep",
      everyMs: 100,
      run: () => {
        runs += 1;
        return runs === 1 ? Promise.reject(new Error("store is busy")) : Promise.resolve(3);
      },
      logger,
    });
    job.start();

    await vi.advanceTimersByTimeAsync(200);
    await job.stop();

    expect(runs).toBe(2);
    expect(logger.lines).toEqual([expect.objectContaining({ level: "error", fields: expect.objectContaining({ job: "sweep" }), message: "A periodic job failed" })]);
  });

  it("can be stopped before it was started", async () => {
    const job = new PeriodicJob({ name: "idle", everyMs: 100, run: () => Promise.resolve(), logger: new RecordingLogger() });
    await expect(job.stop()).resolves.toBeUndefined();
  });
});
