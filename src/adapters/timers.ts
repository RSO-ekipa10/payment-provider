import type { Logger, Scheduler } from "../usecases/ports.js";

/** Runs each task once, after its delay. A task that fails is logged and stops nothing. */
export class TimerScheduler implements Scheduler {
  private readonly waiting = new Set<NodeJS.Timeout>();
  private readonly running = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly logger: Logger) {}

  after(delayMs: number, task: () => Promise<void> | void): void {
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.waiting.delete(timer);
      const run: Promise<void> = Promise.resolve()
        .then(task)
        .catch((error: unknown) => this.logger.error({ err: error }, "A scheduled task failed"))
        .finally(() => this.running.delete(run));
      this.running.add(run);
    }, delayMs);
    // A task still waiting must not keep the process alive.
    timer.unref();
    this.waiting.add(timer);
  }

  /** Drops the tasks that have not started, with a log line, and waits for those that run now. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.waiting) clearTimeout(timer);
    if (this.waiting.size > 0) this.logger.warn({ dropped: this.waiting.size }, "Scheduled tasks were dropped at shutdown");
    this.waiting.clear();
    await Promise.all(this.running);
  }
}

/** Runs a job on every tick, one run at a time: while a run is going, the tick is skipped. */
export class PeriodicJob {
  private ticker: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly options: { name: string; everyMs: number; run: () => Promise<unknown>; logger: Logger }) {}

  start(): void {
    if (this.ticker !== null) return;
    this.ticker = setInterval(() => this.tick(), this.options.everyMs);
    // The schedule alone must not keep the process alive.
    this.ticker.unref();
  }

  /** Ends the schedule and waits for the run that is going. */
  async stop(): Promise<void> {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
    await this.running;
  }

  private tick(): void {
    if (this.running !== null) return;
    const { name, run, logger } = this.options;
    this.running = run()
      .then(
        () => undefined,
        (error: unknown) => logger.error({ err: error, job: name }, "A periodic job failed"),
      )
      .finally(() => {
        this.running = null;
      });
  }
}
