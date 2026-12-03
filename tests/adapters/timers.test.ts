import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeriodicJob, TimerScheduler } from "../../src/adapters/timers.js";
import { RecordingLogger } from "../support/harness.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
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

describe("TimerScheduler", () => {
  it("runs each task once after its delay", async () => {
    const scheduler = new TimerScheduler(new RecordingLogger());
    const ran: string[] = [];
    scheduler.after(2000, () => void ran.push("late"));
    scheduler.after(500, () => void ran.push("early"));

    await vi.advanceTimersByTimeAsync(499);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ran).toEqual(["early"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ran).toEqual(["early", "late"]);
  });

  it("logs a task that fails and keeps running the others", async () => {
    const logger = new RecordingLogger();
    const scheduler = new TimerScheduler(logger);
    let ran = false;
    scheduler.after(10, () => Promise.reject(new Error("store is busy")));
    scheduler.after(20, () => {
      ran = true;
    });

    await vi.advanceTimersByTimeAsync(20);

    expect(ran).toBe(true);
    expect(logger.lines).toEqual([expect.objectContaining({ level: "error", message: "A scheduled task failed" })]);
  });

  it("at stop drops what has not started, says how many, waits for what runs, and takes nothing new", async () => {
    const logger = new RecordingLogger();
    const scheduler = new TimerScheduler(logger);
    let finish: () => void = () => undefined;
    const ran: string[] = [];
    scheduler.after(10, () => {
      ran.push("running");
      return new Promise<void>((resolve) => (finish = resolve));
    });
    for (const delay of [1000, 2000]) scheduler.after(delay, () => void ran.push("dropped"));
    await vi.advanceTimersByTimeAsync(10);

    let stopped = false;
    const stopping = scheduler.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    scheduler.after(10, () => void ran.push("after stop"));
    await vi.advanceTimersByTimeAsync(5000);

    expect(ran).toEqual(["running"]);
    expect(logger.lines).toEqual([expect.objectContaining({ level: "warn", fields: { dropped: 2 }, message: "Scheduled tasks were dropped at shutdown" })]);
  });

  it("stops quietly when nothing waits", async () => {
    const logger = new RecordingLogger();
    await new TimerScheduler(logger).stop();
    expect(logger.lines).toEqual([]);
  });
});
