import { describe, expect, it } from "vitest";
import { createCore, payoutBody } from "../support/harness.js";

type Core = ReturnType<typeof createCore>;

const create = (core: Core, key = "wd-1", fields: Record<string, unknown> = {}) =>
  core.useCases.createPayout.execute({ idempotencyKey: key, input: payoutBody(fields) });

describe("CreatePayout", () => {
  it("keeps a pending payout and asks for it to be settled after the delay", async () => {
    const core = createCore({ payoutDelayMs: 1500 });

    const { payout, replayed } = await create(core);

    expect(replayed).toBe(false);
    expect(payout).toMatchObject({ id: "po_000000000000000000000001", status: "pending", amount: 5000, settledAt: null });
    expect(core.scheduler.tasks.map((task) => task.delayMs)).toEqual([1500]);
    expect(core.webhooks.events).toEqual([]);
    expect(core.logger.lines).toEqual([expect.objectContaining({ message: "A payout was created", fields: { payoutId: payout.id, amount: 5000, currency: "EUR" } })]);
  });

  it("answers a repeat with the first payout and schedules nothing more, so nothing is paid twice", async () => {
    const core = createCore();
    const first = await create(core);

    const again = await create(core);

    expect(again).toEqual({ payout: first.payout, replayed: true });
    expect(core.scheduler.tasks).toHaveLength(1);
    expect(core.store.sizes()).toMatchObject({ payouts: 1, keys: 1 });
  });

  it.each([
    ["amount", { amount: 5001 }],
    ["destination", { destination: "acct-trader-2" }],
    ["metadata", { metadata: { withdrawalId: "wd-2" } }],
  ])("answers 409 for the same key with another %s", async (_field, fields) => {
    const core = createCore();
    await create(core);

    await expect(create(core, "wd-1", fields)).rejects.toMatchObject({ kind: "conflict", code: "idempotency_key_reused" });
    expect(core.scheduler.tasks).toHaveLength(1);
  });

  it("refuses a bad key and a bad body with an error naming the field", async () => {
    const core = createCore();

    await expect(core.useCases.createPayout.execute({ idempotencyKey: "", input: payoutBody() })).rejects.toMatchObject({
      kind: "validation",
      fields: [{ field: "Idempotency-Key" }],
    });
    await expect(create(core, "wd-1", { destination: "acct\n1" })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "destination" }] });
    expect(core.store.sizes().payouts).toBe(0);
    expect(core.scheduler.tasks).toEqual([]);
  });

  it("is unavailable while every stored payout is pending, and makes room once one has settled", async () => {
    const core = createCore({ cap: 2 });
    await create(core, "wd-1");
    await create(core, "wd-2");
    await expect(create(core, "wd-3")).rejects.toMatchObject({ kind: "unavailable", code: "capacity_exceeded" });

    await core.scheduler.runAll();

    await expect(create(core, "wd-3")).resolves.toMatchObject({ replayed: false });
  });
});

describe("SettlePayout", () => {
  it("pays a pending payout once its time comes and sends payout.paid", async () => {
    const core = createCore();
    const { payout } = await create(core);
    core.clock.advanceMs(2000);

    await core.scheduler.runAll();

    const paid = await core.useCases.getPayout.execute(payout.id);
    expect(paid).toMatchObject({ status: "paid", failureReason: null, settledAt: core.clock.now() });
    expect(core.webhooks.events.map((event) => [event.type, event.data])).toEqual([["payout.paid", { object: "payout", id: payout.id }]]);
    expect(core.logger.lines.at(-1)).toMatchObject({ message: "A payout ended", fields: { payoutId: payout.id, status: "paid" } });
  });

  it("fails it as declined when the test mode is on at settling time, whatever it was when the payout was made", async () => {
    const core = createCore();
    await core.useCases.setTestMode.execute({ declinePayouts: true });
    const madeWhileOn = await create(core, "wd-1");
    await core.useCases.setTestMode.execute({ declinePayouts: false });
    await core.scheduler.runAll();
    const madeWhileOff = await create(core, "wd-2");
    await core.useCases.setTestMode.execute({ declinePayouts: true });
    await core.scheduler.runAll();

    await expect(core.useCases.getPayout.execute(madeWhileOn.payout.id)).resolves.toMatchObject({ status: "paid" });
    await expect(core.useCases.getPayout.execute(madeWhileOff.payout.id)).resolves.toMatchObject({ status: "failed", failureReason: "declined" });
    expect(core.webhooks.events.map((event) => event.type)).toEqual(["payout.paid", "payout.failed"]);
  });

  it("leaves a payout that has already settled, and one that is gone, as they are", async () => {
    const core = createCore();
    const { payout } = await create(core);
    await core.useCases.settlePayout.execute(payout.id);
    await core.useCases.setTestMode.execute({ declinePayouts: true });

    await core.useCases.settlePayout.execute(payout.id);
    await core.useCases.settlePayout.execute("po_unknown");

    await expect(core.useCases.getPayout.execute(payout.id)).resolves.toMatchObject({ status: "paid" });
    expect(core.webhooks.events).toHaveLength(1);
  });

  it("sends one event when two settlements of the same payout race", async () => {
    const core = createCore();
    const { payout } = await create(core);

    await Promise.all([core.useCases.settlePayout.execute(payout.id), core.useCases.settlePayout.execute(payout.id)]);

    expect(core.webhooks.events.map((event) => event.type)).toEqual(["payout.paid"]);
  });
});

describe("GetPayout", () => {
  it("returns the payout, and 404 for one that does not exist", async () => {
    const core = createCore();
    const { payout } = await create(core);

    await expect(core.useCases.getPayout.execute(payout.id)).resolves.toEqual(payout);
    await expect(core.useCases.getPayout.execute("po_unknown")).rejects.toMatchObject({ kind: "not_found", code: "payout_not_found" });
  });
});
