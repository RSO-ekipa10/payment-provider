import { NotFound } from "./errors.js";
import type { StoredEvent, TestMode, UseCaseDeps } from "./ports.js";

/** GET /v1/test-mode */
export class GetTestMode {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(): Promise<TestMode> {
    return this.deps.store.getTestMode();
  }
}

/** PUT /v1/test-mode: for demonstrations, to make the withdrawal saga fail on purpose. */
export class SetTestMode {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ declinePayouts }: TestMode): Promise<TestMode> {
    await this.deps.store.setTestMode({ declinePayouts });
    this.deps.logger.info({ declinePayouts }, "The test mode changed");
    return this.deps.store.getTestMode();
  }
}

/** GET /v1/events/{id}: an event as it is sent, with its delivery. */
export class GetEvent {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(id: string): Promise<StoredEvent> {
    const stored = await this.deps.store.getEvent(id);
    if (stored === null) throw new NotFound("event_not_found", "No such event");
    return stored;
  }
}
