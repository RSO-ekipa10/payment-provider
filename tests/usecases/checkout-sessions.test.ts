import { describe, expect, it } from "vitest";
import { createCore, openSession, sessionBody } from "../support/harness.js";

describe("CreateCheckoutSession", () => {
  it("opens a session that expires after the lifetime, queues no event, and logs it without the whole id", async () => {
    const core = createCore({ ttlMinutes: 15 });

    const { session, replayed } = await core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody() });

    expect(replayed).toBe(false);
    expect(session).toMatchObject({ id: "cs_000000000000000000000001", status: "open", amount: 1250 });
    expect(session.expiresAt.getTime() - session.createdAt.getTime()).toBe(15 * 60_000);
    expect(core.logger.lines).toEqual([expect.objectContaining({ fields: { session: "cs_000", amount: 1250, currency: "EUR" } })]);
    expect(core.webhooks.events).toEqual([]);
    expect(JSON.stringify(core.logger.lines)).not.toContain(session.id);
  });

  it("answers a repeat of key and body with the first session, whatever order the body's keys come in", async () => {
    const core = createCore();
    const first = await openSession(core, "dep-1");
    const reordered = Object.fromEntries(Object.entries(sessionBody()).reverse());

    const again = await core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: reordered as ReturnType<typeof sessionBody> });

    expect(again).toEqual({ session: first, replayed: true });
    expect(core.store.sizes()).toEqual({ sessions: 1, payouts: 0, keys: 1, events: 0 });
  });

  it("takes missing metadata for empty metadata", async () => {
    const core = createCore();
    const { metadata: _left, ...withoutMetadata } = sessionBody({ metadata: {} });
    await core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody({ metadata: {} }) });

    const again = await core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: withoutMetadata });

    expect(again.replayed).toBe(true);
  });

  it.each([
    ["amount", { amount: 1251 }],
    ["metadata", { metadata: { depositId: "dep-2" } }],
    ["successUrl", { successUrl: "https://shop.example.test/other" }],
    ["cancelUrl", { cancelUrl: "https://shop.example.test/other" }],
  ])("answers 409 for the same key with another %s", async (_field, fields) => {
    const core = createCore();
    await openSession(core, "dep-1");

    await expect(core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody(fields) })).rejects.toMatchObject({
      kind: "conflict",
      code: "idempotency_key_reused",
    });
  });

  it("makes one session of two identical requests that arrive together", async () => {
    const core = createCore();
    const create = () => core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody() });

    const [first, second] = await Promise.all([create(), create()]);

    expect(second?.session.id).toBe(first?.session.id);
    expect([first?.replayed, second?.replayed].sort()).toEqual([false, true]);
    expect(core.store.sizes().sessions).toBe(1);
  });

  it("is unavailable while the store is full of open sessions, and makes room by dropping the oldest finished one", async () => {
    const core = createCore({ cap: 2 });
    const first = await openSession(core, "k1");
    await openSession(core, "k2");
    await expect(openSession(core, "k3")).rejects.toMatchObject({ kind: "unavailable", code: "capacity_exceeded" });

    await core.useCases.completeCheckout.execute({ id: first.id, outcome: "completed" });

    await expect(openSession(core, "k3")).resolves.toMatchObject({ status: "open" });
    await expect(core.store.getSession(first.id)).resolves.toBeNull();
  });

  it("refuses a bad key and a bad body with an error naming the field", async () => {
    const { useCases, store } = createCore();

    await expect(useCases.createCheckoutSession.execute({ idempotencyKey: undefined, input: sessionBody() })).rejects.toMatchObject({
      kind: "validation",
      fields: [{ field: "Idempotency-Key" }],
    });
    await expect(useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody({ amount: 0 }) })).rejects.toMatchObject({
      kind: "validation",
      fields: [{ field: "amount" }],
    });
    expect(store.sizes().sessions).toBe(0);
  });
});

describe("GetCheckoutSession", () => {
  it("returns the session, and 404 for one that does not exist", async () => {
    const core = createCore();
    const session = await openSession(core);

    await expect(core.useCases.getCheckoutSession.execute(session.id)).resolves.toEqual(session);
    await expect(core.useCases.getCheckoutSession.execute("cs_unknown")).rejects.toMatchObject({ kind: "not_found", code: "session_not_found" });
  });

  it("turns a session past its time into expired on the first read, and only once", async () => {
    const core = createCore({ ttlMinutes: 30 });
    const session = await openSession(core);
    core.clock.advanceMinutes(29);
    await expect(core.useCases.getCheckoutSession.execute(session.id)).resolves.toMatchObject({ status: "open" });

    core.clock.advanceMinutes(1);
    const reads = await Promise.all([1, 2, 3].map(() => core.useCases.getCheckoutSession.execute(session.id)));

    expect(reads.map((read) => read.status)).toEqual(["expired", "expired", "expired"]);
    await expect(core.store.getSession(session.id)).resolves.toMatchObject({ status: "expired" });
    expect(core.logger.lines.filter((line) => line.message === "A checkout session expired")).toHaveLength(1);
    // One event, kept and queued.
    expect(core.webhooks.events).toEqual([expect.objectContaining({ type: "checkout.session.expired", data: { object: "checkout_session", id: session.id } })]);
    await expect(core.useCases.getEvent.execute(core.webhooks.events[0]?.id ?? "")).resolves.toMatchObject({ delivery: { status: "pending" } });
  });

  it("shows an expired session on a repeated create too", async () => {
    const core = createCore({ ttlMinutes: 30 });
    await openSession(core, "dep-1");
    core.clock.advanceMinutes(31);

    const again = await core.useCases.createCheckoutSession.execute({ idempotencyKey: "dep-1", input: sessionBody() });

    expect(again).toMatchObject({ replayed: true, session: { status: "expired" } });
  });
});

describe("CompleteCheckout", () => {
  it.each([
    ["completed", "completed"],
    ["declined", "declined"],
  ] as const)("ends an open session as %s", async (outcome, status) => {
    const core = createCore();
    const session = await openSession(core);

    await expect(core.useCases.completeCheckout.execute({ id: session.id, outcome })).resolves.toMatchObject({ id: session.id, status });

    await expect(core.store.getSession(session.id)).resolves.toMatchObject({ status });
    expect(core.logger.lines.at(-1)).toMatchObject({ fields: { session: "cs_000", outcome } });
    expect(core.webhooks.types()).toEqual([`checkout.session.${status}`]);
    await expect(core.store.getEvent(core.webhooks.events[0]?.id ?? "")).resolves.not.toBeNull();
  });

  it("changes a session once: any later button answers SessionNotOpen with the state it ended in", async () => {
    const core = createCore();
    const session = await openSession(core);
    await core.useCases.completeCheckout.execute({ id: session.id, outcome: "declined" });

    for (const outcome of ["completed", "declined"] as const) {
      await expect(core.useCases.completeCheckout.execute({ id: session.id, outcome })).rejects.toMatchObject({
        kind: "conflict",
        code: "session_not_open",
        session: { status: "declined" },
      });
    }
    expect(core.webhooks.types()).toEqual(["checkout.session.declined"]);
  });

  it("lets only one of two clicks at the same moment win, and shows the loser the winner's result", async () => {
    const core = createCore();
    const session = await openSession(core);

    const settled = await Promise.allSettled([
      core.useCases.completeCheckout.execute({ id: session.id, outcome: "completed" }),
      core.useCases.completeCheckout.execute({ id: session.id, outcome: "declined" }),
    ]);

    const won = settled.find((result) => result.status === "fulfilled");
    const lost = settled.find((result) => result.status === "rejected");
    expect(won).toBeDefined();
    expect(lost).toMatchObject({ reason: { code: "session_not_open", session: { status: won?.status === "fulfilled" ? won.value.status : "" } } });
    expect(core.webhooks.events).toHaveLength(1);
  });

  it("does not pay a session past its time: it expires, and the buyer learns so", async () => {
    const core = createCore({ ttlMinutes: 30 });
    const session = await openSession(core);
    core.clock.advanceMinutes(30);

    await expect(core.useCases.completeCheckout.execute({ id: session.id, outcome: "completed" })).rejects.toMatchObject({
      code: "session_not_open",
      session: { status: "expired" },
    });
    await expect(core.store.getSession(session.id)).resolves.toMatchObject({ status: "expired" });
    expect(core.webhooks.types()).toEqual(["checkout.session.expired"]);
  });

  it("answers not_found for a session nobody knows", async () => {
    const core = createCore();

    await expect(core.useCases.completeCheckout.execute({ id: "cs_unknown", outcome: "completed" })).rejects.toMatchObject({
      kind: "not_found",
      code: "session_not_found",
    });
  });
});

describe("ExpireSessions (the sweep)", () => {
  it("expires every open session past its time, with one event each, and leaves the rest alone", async () => {
    const core = createCore({ ttlMinutes: 30 });
    const old = await openSession(core, "k1");
    const paid = await openSession(core, "k2");
    await core.useCases.completeCheckout.execute({ id: paid.id, outcome: "completed" });
    core.clock.advanceMinutes(20);
    const young = await openSession(core, "k3");
    core.clock.advanceMinutes(10);

    await expect(core.useCases.expireSessions.execute()).resolves.toBe(1);
    await expect(core.useCases.expireSessions.execute()).resolves.toBe(0);

    await expect(core.store.getSession(old.id)).resolves.toMatchObject({ status: "expired" });
    await expect(core.store.getSession(paid.id)).resolves.toMatchObject({ status: "completed" });
    await expect(core.store.getSession(young.id)).resolves.toMatchObject({ status: "open" });
    expect(core.webhooks.types()).toEqual(["checkout.session.completed", "checkout.session.expired"]);
  });
});

describe("GetEvent", () => {
  it("returns a kept event with its delivery, and not_found for one nobody knows", async () => {
    const core = createCore();
    const session = await openSession(core);
    await core.useCases.completeCheckout.execute({ id: session.id, outcome: "completed" });
    const [event] = core.webhooks.events;

    await expect(core.useCases.getEvent.execute(event?.id ?? "")).resolves.toEqual({ event, delivery: expect.objectContaining({ attempts: 0 }) });
    await expect(core.useCases.getEvent.execute("evt_unknown")).rejects.toMatchObject({ kind: "not_found", code: "event_not_found" });
  });
});
