import { initialDelivery } from "../../domain/event.js";
import type { Delivery, ProviderEvent } from "../../domain/event.js";
import type { CheckoutSession, SessionStatus } from "../../domain/session.js";
import type { Created, Store, StoredEvent, TestMode } from "../../usecases/ports.js";

/** How many sessions the store keeps at most. */
export const DEFAULT_CAP = 10_000;

/** What an Idempotency-Key remembers: the request it came with and the resource that request made. */
interface KeyEntry {
  fingerprint: string;
  id: string;
}

/**
 * The provider's state in memory (a team decision): a restart forgets it, and the payments service expires its own
 * pending deposits. It is bounded: with `cap` sessions stored, a new one makes room by dropping the oldest finished
 * session with its key and its events. When every stored session is still open there is nothing to drop, the store
 * answers "full" and the caller gets a 503, so memory never grows without end. Events live and go with their session,
 * so the same cap bounds them.
 */
export class MemoryStore implements Store {
  // Maps iterate in insertion order, so the first finished session found is the oldest one.
  private readonly sessions = new Map<string, CheckoutSession>();
  /** "session:<Idempotency-Key>" to its entry. */
  private readonly keys = new Map<string, KeyEntry>();
  /** Session id back to its key, so both go together. */
  private readonly keyOf = new Map<string, string>();
  private readonly events = new Map<string, StoredEvent>();
  /** The ids of the events about each session. */
  private readonly eventsOf = new Map<string, string[]>();
  private testMode: TestMode = { declinePayouts: false };

  constructor(private readonly cap: number = DEFAULT_CAP) {}

  createSession(key: string, fingerprint: string, session: CheckoutSession): Promise<Created<CheckoutSession>> {
    return Promise.resolve(this.createIdempotent(this.sessions, `session:${key}`, fingerprint, session, (stored) => stored.status !== "open"));
  }

  getSession(id: string): Promise<CheckoutSession | null> {
    return Promise.resolve(this.sessions.get(id) ?? null);
  }

  saveSession(session: CheckoutSession, expected: SessionStatus): Promise<boolean> {
    if (this.sessions.get(session.id)?.status !== expected) return Promise.resolve(false);
    this.sessions.set(session.id, session);
    return Promise.resolve(true);
  }

  dueSessions(now: Date): Promise<CheckoutSession[]> {
    const due = [...this.sessions.values()].filter((session) => session.status === "open" && session.expiresAt.getTime() <= now.getTime());
    return Promise.resolve(due);
  }

  saveEvent(event: ProviderEvent): Promise<void> {
    this.events.set(event.id, { event, delivery: initialDelivery() });
    this.eventsOf.set(event.data.id, [...(this.eventsOf.get(event.data.id) ?? []), event.id]);
    return Promise.resolve();
  }

  getEvent(id: string): Promise<StoredEvent | null> {
    return Promise.resolve(this.events.get(id) ?? null);
  }

  setDelivery(eventId: string, delivery: Delivery): Promise<void> {
    const stored = this.events.get(eventId);
    // The session may have been dropped while its event was still being delivered.
    if (stored !== undefined) this.events.set(eventId, { event: stored.event, delivery });
    return Promise.resolve();
  }

  // Copies both ways: a caller holding the object cannot change the switch behind the store's back.
  getTestMode(): Promise<TestMode> {
    return Promise.resolve({ ...this.testMode });
  }

  setTestMode({ declinePayouts }: TestMode): Promise<void> {
    this.testMode = { declinePayouts };
    return Promise.resolve();
  }

  /** How much is held, for the tests. */
  sizes(): { sessions: number; keys: number; events: number } {
    return { sessions: this.sessions.size, keys: this.keys.size, events: this.events.size };
  }

  private createIdempotent<T extends { id: string }>(
    table: Map<string, T>,
    mapKey: string,
    fingerprint: string,
    resource: T,
    isFinished: (stored: T) => boolean,
  ): Created<T> {
    const entry = this.keys.get(mapKey);
    const earlier = entry === undefined ? undefined : table.get(entry.id);
    if (entry !== undefined && earlier !== undefined) {
      return entry.fingerprint === fingerprint ? { kind: "replayed", value: earlier } : { kind: "mismatch" };
    }
    if (table.size >= this.cap && !this.dropOldestFinished(table, isFinished)) return { kind: "full" };
    table.set(resource.id, resource);
    this.keys.set(mapKey, { fingerprint, id: resource.id });
    this.keyOf.set(resource.id, mapKey);
    return { kind: "created", value: resource };
  }

  private dropOldestFinished<T>(table: Map<string, T>, isFinished: (stored: T) => boolean): boolean {
    for (const [id, stored] of table) {
      if (!isFinished(stored)) continue;
      table.delete(id);
      const mapKey = this.keyOf.get(id);
      if (mapKey !== undefined) this.keys.delete(mapKey);
      this.keyOf.delete(id);
      for (const eventId of this.eventsOf.get(id) ?? []) this.events.delete(eventId);
      this.eventsOf.delete(id);
      return true;
    }
    return false;
  }
}
