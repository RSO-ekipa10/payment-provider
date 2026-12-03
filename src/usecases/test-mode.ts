import { NotFound } from "./errors.js";
import type { StoredEvent, UseCaseDeps } from "./ports.js";

/** GET /v1/events/{id}: an event as it is sent, with its delivery. */
export class GetEvent {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(id: string): Promise<StoredEvent> {
    const stored = await this.deps.store.getEvent(id);
    if (stored === null) throw new NotFound("event_not_found", "No such event");
    return stored;
  }
}
