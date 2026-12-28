import { initialDelivery } from "../../domain/event.js";
import type { Delivery, ProviderEvent } from "../../domain/event.js";
import type { Payout, PayoutStatus } from "../../domain/payout.js";
import type { CheckoutSession, SessionStatus } from "../../domain/session.js";
import type { Created, Store, StoredEvent, TestMode } from "../../usecases/ports.js";
import { currentTraceparent } from "../webhooks/trace.js";

/** How many sessions, and separately how many payouts, the store keeps at most. */
export const DEFAULT_CAP = 10_000;

/** How long a session or payout is kept after it was made, also when it finished at once. */
export const DEFAULT_KEEP_MS = 60 * 60_000;

/** What an Idempotency-Key remembers: the request it came with and the resource that request made. */
interface KeyEntry {
  fingerprint: string;
  id: string;
  /** The trace that first request belonged to; null when it had none. */
  traceparent: string | null;
}

/**
 * The provider's state in memory (a team decision): a restart forgets it, and the payments service expires its own
 * pending deposits. It is bounded, sessions and payouts each on their own: with `cap` of one kind stored, a new one
 * makes room by dropping the oldest finished one of that kind with its key and its events, but none younger than `keepMs`:
 * payments still reads those back, and a payout answered with 404 counts there as lost although it was paid. When there is
 * nothing to drop, the store answers "full" and the caller gets a 503, so memory never grows without end. Events live and
 * go with their session or payout, so the same caps bound them.
 */
export class MemoryStore implements Store {
  // Maps iterate in insertion order, so the first finished session found is the oldest one.
  private readonly sessions = new Map<string, CheckoutSession>();
  private readonly payouts = new Map<string, Payout>();
  /** "session:<Idempotency-Key>" or "payout:<Idempotency-Key>" to its entry: one key may serve both kinds. */
  private readonly keys = new Map<string, KeyEntry>();
  /** Resource id back to its key, so both go together. */
  private readonly keyOf = new Map<string, string>();
  private readonly events = new Map<string, StoredEvent>();
  /** The ids of the events about each session or payout. */
  private readonly eventsOf = new Map<string, string[]>();
  private testMode: TestMode = { declinePayouts: false };

  constructor(
    private readonly cap: number = DEFAULT_CAP,
    private readonly keepMs: number = DEFAULT_KEEP_MS,
  ) {}

  createSession(key: string, fingerprint: string, session: CheckoutSession): Promise<Created<CheckoutSession>> {
    return Promise.resolve(this.createIdempotent(this.sessions, `session:${key}`, fingerprint, session, (stored) => stored.status !== "open"));
  }

  getSession(id: string): Promise<CheckoutSession | null> {
    return Promise.resolve(this.sessions.get(id) ?? null);
  }

  saveSession(session: CheckoutSession, expected: SessionStatus): Promise<boolean> {
    return Promise.resolve(this.replaceIf(this.sessions, session, expected));
  }

  dueSessions(now: Date): Promise<CheckoutSession[]> {
    const due = [...this.sessions.values()].filter((session) => session.status === "open" && session.expiresAt.getTime() <= now.getTime());
    return Promise.resolve(due);
  }

  createPayout(key: string, fingerprint: string, payout: Payout): Promise<Created<Payout>> {
    return Promise.resolve(this.createIdempotent(this.payouts, `payout:${key}`, fingerprint, payout, (stored) => stored.status !== "pending"));
  }

  getPayout(id: string): Promise<Payout | null> {
    return Promise.resolve(this.payouts.get(id) ?? null);
  }

  savePayout(payout: Payout, expected: PayoutStatus): Promise<boolean> {
    return Promise.resolve(this.replaceIf(this.payouts, payout, expected));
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

  /** The `traceparent` of the request that made the session or payout, for the webhooks about it. */
  traceOf(id: string): string | null {
    return this.keys.get(this.keyOf.get(id) ?? "")?.traceparent ?? null;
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
  sizes(): { sessions: number; payouts: number; keys: number; events: number } {
    return { sessions: this.sessions.size, payouts: this.payouts.size, keys: this.keys.size, events: this.events.size };
  }

  /** A compare-and-set on the status: the replacement lands only if nobody changed the resource meanwhile. */
  private replaceIf<T extends { id: string; status: string }>(table: Map<string, T>, resource: T, expected: T["status"]): boolean {
    if (table.get(resource.id)?.status !== expected) return false;
    table.set(resource.id, resource);
    return true;
  }

  private createIdempotent<T extends { id: string; createdAt: Date }>(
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
    const madeBefore = resource.createdAt.getTime() - this.keepMs;
    if (table.size >= this.cap && !this.dropOldestFinished(table, isFinished, madeBefore)) return { kind: "full" };
    table.set(resource.id, resource);
    this.keys.set(mapKey, { fingerprint, id: resource.id, traceparent: currentTraceparent() });
    this.keyOf.set(resource.id, mapKey);
    return { kind: "created", value: resource };
  }

  private dropOldestFinished<T extends { createdAt: Date }>(table: Map<string, T>, isFinished: (stored: T) => boolean, madeBefore: number): boolean {
    for (const [id, stored] of table) {
      // The oldest come first, so everything after this one is too young as well.
      if (stored.createdAt.getTime() > madeBefore) return false;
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
