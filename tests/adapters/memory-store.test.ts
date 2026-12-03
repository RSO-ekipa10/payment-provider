import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { initialDelivery, newEvent } from "../../src/domain/event.js";
import { complete, newSession } from "../../src/domain/session.js";
import type { CheckoutSession } from "../../src/domain/session.js";
import { sessionBody } from "../support/harness.js";

const now = new Date("2026-11-01T10:00:00.000Z");
const session = (n: number): CheckoutSession => newSession(sessionBody(), { id: `cs_${n}`, now, ttlMinutes: 30 });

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
    expect(store.sizes()).toEqual({ sessions: 1, keys: 1, events: 0 });
  });

  it("lists the open sessions that are due at a moment", async () => {
    const store = new MemoryStore();
    for (const n of [1, 2]) await store.createSession(`k${n}`, "f", session(n));
    await store.saveSession(complete(session(2)), "open");

    await expect(store.dueSessions(new Date("2026-11-01T10:29:59.999Z"))).resolves.toEqual([]);
    await expect(store.dueSessions(new Date("2026-11-01T10:30:00.000Z"))).resolves.toEqual([session(1)]);
  });

  it("is full while every session is open, and makes room by dropping the oldest finished one with its key and events", async () => {
    const store = new MemoryStore(3);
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
    expect(store.sizes()).toEqual({ sessions: 3, keys: 3, events: 0 });
  });

  it("stays within its cap however many requests come", async () => {
    const store = new MemoryStore(5);
    for (let n = 1; n <= 200; n += 1) {
      const created = await store.createSession(`k${n}`, "f", session(n));
      if (created.kind === "created") await store.saveSession(complete(created.value), "open");
    }
    expect(store.sizes()).toEqual({ sessions: 5, keys: 5, events: 0 });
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
