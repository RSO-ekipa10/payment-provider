import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { initialDelivery, newEvent } from "../../src/domain/event.js";
import { newPayout, settle } from "../../src/domain/payout.js";
import type { Payout } from "../../src/domain/payout.js";
import { complete, newSession } from "../../src/domain/session.js";
import type { CheckoutSession } from "../../src/domain/session.js";
import { payoutBody, sessionBody } from "../support/harness.js";

const now = new Date("2026-11-01T10:00:00.000Z");
const session = (n: number): CheckoutSession => newSession(sessionBody(), { id: `cs_${n}`, now, ttlMinutes: 30 });
const payout = (n: number): Payout => newPayout(payoutBody(), { id: `po_${n}`, now });

describe("MemoryStore", () => {
  it("stores and reads a session, and replaces it only while it has the expected status", async () => {
    const store = new MemoryStore();
    await store.createSession("k1", "f1", session(1));
    const paid = complete(session(1));

    await expect(store.getSession("cs_1")).resolves.toEqual(session(1));
    await expect(store.saveSession(paid, "open")).resolves.toBe(true);
    await expect(store.saveSession(session(1), "open")).resolves.toBe(false);
    await expect(store.saveSession(session(2), "open")).resolves.toBe(false);
    await expect(store.getSession("cs_1")).resolves.toEqual(paid);
    await expect(store.getSession("cs_2")).resolves.toBeNull();
  });

  it("answers a known key with the earlier session, or with mismatch for another request", async () => {
    const store = new MemoryStore();
    await store.createSession("k1", "f1", session(1));

    await expect(store.createSession("k1", "f1", session(2))).resolves.toEqual({ kind: "replayed", value: session(1) });
    await expect(store.createSession("k1", "f2", session(2))).resolves.toEqual({ kind: "mismatch" });
    expect(store.sizes()).toEqual({ sessions: 1, payouts: 0, keys: 1, events: 0 });
  });

  it("lists the open sessions that are due at a moment", async () => {
    const store = new MemoryStore();
    for (const n of [1, 2]) await store.createSession(`k${n}`, "f", session(n));
    await store.saveSession(complete(session(2)), "open");

    await expect(store.dueSessions(new Date("2026-11-01T10:29:59.999Z"))).resolves.toEqual([]);
    await expect(store.dueSessions(new Date("2026-11-01T10:30:00.000Z"))).resolves.toEqual([session(1)]);
  });

  it("is full while every session is open, and makes room by dropping the oldest finished one with its key and events", async () => {
    const store = new MemoryStore(3, 0);
    for (const n of [1, 2, 3]) await store.createSession(`k${n}`, "f", session(n));
    await store.saveEvent(newEvent("checkout.session.completed", "cs_2", { id: "evt_2", now }));
    await store.saveEvent(newEvent("checkout.session.completed", "cs_3", { id: "evt_3", now }));
    await expect(store.createSession("k4", "f", session(4))).resolves.toEqual({ kind: "full" });

    await store.saveSession(complete(session(3)), "open");
    await store.saveSession(complete(session(2)), "open");
    await expect(store.createSession("k4", "f", session(4))).resolves.toMatchObject({ kind: "created" });

    // Session 2 was the oldest finished one (insertion order, not finishing order): it went with its key.
    await expect(store.getSession("cs_2")).resolves.toBeNull();
    await expect(store.getEvent("evt_2")).resolves.toBeNull();
    await expect(store.getSession("cs_3")).resolves.not.toBeNull();
    await expect(store.getEvent("evt_3")).resolves.not.toBeNull();
    // So k2 is unknown again and makes a new session, for which session 3 now makes room.
    await expect(store.createSession("k2", "f", session(5))).resolves.toEqual({ kind: "created", value: session(5) });
    await expect(store.getSession("cs_3")).resolves.toBeNull();
    expect(store.sizes()).toEqual({ sessions: 3, payouts: 0, keys: 3, events: 0 });
  });

  it("stays within its cap however many requests come", async () => {
    const store = new MemoryStore(5, 0);
    for (let n = 1; n <= 200; n += 1) {
      const created = await store.createSession(`k${n}`, "f", session(n));
      if (created.kind === "created") await store.saveSession(complete(created.value), "open");
    }
    expect(store.sizes()).toEqual({ sessions: 5, payouts: 0, keys: 5, events: 0 });
  });

  it("keeps a finished one for its hour even when it is full, and lets it go after that", async () => {
    const store = new MemoryStore(1, 60 * 60_000);
    await store.createPayout("p1", "f", payout(1));
    await store.savePayout(settle(payout(1), false, now), "pending");
    const later = (minutes: number): Payout => ({ ...payout(2), createdAt: new Date(now.getTime() + minutes * 60_000) });

    await expect(store.createPayout("p2", "f", later(59))).resolves.toEqual({ kind: "full" });
    await expect(store.getPayout("po_1")).resolves.toMatchObject({ status: "paid" });
    await expect(store.createPayout("p2", "f", later(60))).resolves.toMatchObject({ kind: "created" });
    await expect(store.getPayout("po_1")).resolves.toBeNull();
  });

  it("keeps payouts beside sessions: one Idempotency-Key may name one of each", async () => {
    const store = new MemoryStore();
    await store.createSession("k1", "f-session", session(1));

    await expect(store.createPayout("k1", "f-payout", payout(1))).resolves.toEqual({ kind: "created", value: payout(1) });
    await expect(store.createPayout("k1", "f-payout", payout(2))).resolves.toEqual({ kind: "replayed", value: payout(1) });
    await expect(store.createPayout("k1", "f-session", payout(2))).resolves.toEqual({ kind: "mismatch" });
    await expect(store.getPayout("po_1")).resolves.toEqual(payout(1));
    await expect(store.getPayout("cs_1")).resolves.toBeNull();
    expect(store.sizes()).toEqual({ sessions: 1, payouts: 1, keys: 2, events: 0 });
  });

  it("settles a payout only while it is still pending", async () => {
    const store = new MemoryStore();
    await store.createPayout("k1", "f", payout(1));
    const paid = settle(payout(1), false, now);

    await expect(store.savePayout(paid, "pending")).resolves.toBe(true);
    await expect(store.savePayout(settle(payout(1), true, now), "pending")).resolves.toBe(false);
    await expect(store.getPayout("po_1")).resolves.toEqual(paid);
  });

  it("caps payouts on their own: pending ones are never dropped, the oldest settled one is", async () => {
    const store = new MemoryStore(2, 0);
    for (const n of [1, 2]) await store.createSession(`s${n}`, "f", session(n));
    for (const n of [1, 2]) await store.createPayout(`p${n}`, "f", payout(n));
    await store.saveEvent(newEvent("payout.paid", "po_1", { id: "evt_po_1", now }));

    // The two pending payouts fill the payouts' cap; the open sessions count against their own.
    await expect(store.createPayout("p3", "f", payout(3))).resolves.toEqual({ kind: "full" });
    await store.savePayout(settle(payout(1), false, now), "pending");
    await expect(store.createPayout("p3", "f", payout(3))).resolves.toEqual({ kind: "created", value: payout(3) });

    await expect(store.getPayout("po_1")).resolves.toBeNull();
    await expect(store.getEvent("evt_po_1")).resolves.toBeNull();
    expect(store.sizes()).toEqual({ sessions: 2, payouts: 2, keys: 4, events: 0 });
  });

  it("keeps an event with a delivery not yet started, records its progress, and skips an event that is gone", async () => {
    const store = new MemoryStore();
    const event = newEvent("checkout.session.expired", "cs_1", { id: "evt_1", now });
    await store.saveEvent(event);
    await expect(store.getEvent("evt_1")).resolves.toEqual({ event, delivery: initialDelivery() });

    const delivered = { ...initialDelivery(), status: "delivered" as const, attempts: 1, lastStatus: 204, lastAttemptAt: now };
    await store.setDelivery("evt_1", delivered);
    await store.setDelivery("evt_gone", delivered);

    await expect(store.getEvent("evt_1")).resolves.toEqual({ event, delivery: delivered });
    await expect(store.getEvent("evt_gone")).resolves.toBeNull();
  });

  it("keeps the test mode as a copy, both ways", async () => {
    const store = new MemoryStore();
    const mode = { declinePayouts: true };
    await store.setTestMode(mode);
    mode.declinePayouts = false;

    const read = await store.getTestMode();
    read.declinePayouts = false;

    await expect(store.getTestMode()).resolves.toEqual({ declinePayouts: true });
  });
});
