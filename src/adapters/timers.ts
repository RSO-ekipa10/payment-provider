import type { Logger } from "../usecases/ports.js";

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
