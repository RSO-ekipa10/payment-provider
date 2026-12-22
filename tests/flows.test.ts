import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_BASE_URL, TestClock, payoutBody, sessionBody } from "./support/harness.js";
import { closeReceivers, startProvider, startReceiver } from "./support/live.js";
import type { LiveOptions, ReceiverOptions } from "./support/live.js";

// The deposit and the withdrawal as the payments service lives them: the provider wired as in
// production, its webhooks over HTTP to a receiver that checks every signature.

const running: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
  await closeReceivers();
});

async function setUp(options: Omit<LiveOptions, "webhookUrl"> = {}, receiverOptions: ReceiverOptions = {}) {
  const payments = await startReceiver(receiverOptions);
  const provider = await startProvider({ webhookUrl: payments.url, ...options });
  running.push(provider.stop);
  return { payments, provider };
}

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 5 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ID = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9_-]{24}$`);

describe("a deposit", () => {
  it("goes from the checkout session over the buyer's Pay to one signed, thin event, and payments reads the rest back", async () => {
    const { payments, provider } = await setUp();

    const created = await provider.api("POST", "/v1/checkout-sessions", sessionBody({ metadata: { depositId: "dep-7", tenantId: "t-1" } }), "deposit:dep-7");
    expect(created.statusCode).toBe(201);
    const session = created.json<{ id: string; url: string; successUrl: string }>();
    expect(session.id).toMatch(ID("cs"));
    expect(session.url).toBe(`${PUBLIC_BASE_URL}/checkout/${session.id}`);

    const pagePath = new URL(session.url).pathname;
    const page = await provider.call({ method: "GET", url: pagePath });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("12.50 EUR");
    const pay = await provider.call({ method: "POST", url: `${pagePath}/pay` });
    expect(pay.statusCode).toBe(303);
    expect(pay.headers.location).toBe(session.successUrl);

    await until(() => expect(payments.received).toHaveLength(1));
    const [event] = payments.events();
    expect(payments.received[0]?.verified).toBe(true);
    expect(event).toEqual({ id: expect.stringMatching(ID("evt")), type: "checkout.session.completed", created: expect.any(String), data: { object: "checkout_session", id: session.id } });
    // Thin: neither the amount nor the metadata travel in the event.
    expect(payments.received[0]?.rawBody).not.toMatch(/1250|dep-7|t-1/);

    const readBack = await provider.api("GET", `/v1/checkout-sessions/${session.id}`);
    expect(readBack.json()).toMatchObject({ status: "completed", amount: 1250, metadata: { depositId: "dep-7", tenantId: "t-1" } });
    // The receiver may have the event before the sender has read its answer.
    await until(async () =>
      expect((await provider.api("GET", `/v1/events/${event?.id}`)).json()).toMatchObject({ delivery: { status: "delivered", attempts: 1, lastStatus: 204 } }),
    );
  });

  it("ends declined when the buyer declines, and the browser goes back to the cancel URL", async () => {
    const { payments, provider } = await setUp();
    const session = (await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-8")).json<{ id: string; cancelUrl: string }>();

    const decline = await provider.call({ method: "POST", url: `/checkout/${session.id}/decline` });

    expect(decline.statusCode).toBe(303);
    expect(decline.headers.location).toBe(session.cancelUrl);
    await until(() => expect(payments.events().map((event) => event.type)).toEqual(["checkout.session.declined"]));
    expect((await provider.api("GET", `/v1/checkout-sessions/${session.id}`)).json()).toMatchObject({ status: "declined" });
  });

  it("expires when nobody pays in time: one event from the sweep, and a late buyer cannot pay any more", async () => {
    let aheadMs = 0;
    const now = () => Date.now() + aheadMs;
    const { payments, provider } = await setUp({ clock: { now: () => new Date(now()) } }, { nowMs: now });
    const session = (await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-9")).json<{ id: string }>();

    aheadMs = 30 * 60_000;
    await expect(provider.expireSessions.execute()).resolves.toBe(1);
    await expect(provider.expireSessions.execute()).resolves.toBe(0);

    await until(() => expect(payments.received).toHaveLength(1));
    expect(payments.received[0]?.verified).toBe(true);
    expect(payments.events()[0]).toMatchObject({ type: "checkout.session.expired", data: { id: session.id } });
    const late = await provider.call({ method: "POST", url: `/checkout/${session.id}/pay` });
    expect(late.statusCode).toBe(409);
    expect(late.body).toContain("expired");
    await pause(30);
    expect(payments.received).toHaveLength(1);
  });

  it("stays one session and one event when payments repeats its request and the buyer presses Pay twice", async () => {
    const { payments, provider } = await setUp();
    const first = await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-10");
    const repeated = await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-10");
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().id).toBe(first.json().id);

    const payUrl = `/checkout/${first.json().id}/pay`;
    expect((await provider.call({ method: "POST", url: payUrl })).statusCode).toBe(303);
    expect((await provider.call({ method: "POST", url: payUrl })).statusCode).toBe(409);

    await until(() => expect(payments.received).toHaveLength(1));
    await pause(30);
    expect(payments.received).toHaveLength(1);
  });

  it("reaches payments after an outage: the same event, signed anew for every attempt", async () => {
    const { payments, provider } = await setUp({}, { answer: (response, index) => response.writeHead(index < 2 ? 503 : 204).end() });
    const session = (await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-11")).json<{ id: string }>();
    await provider.call({ method: "POST", url: `/checkout/${session.id}/pay` });

    await until(() => expect(payments.received).toHaveLength(3));
    expect(new Set(payments.events().map((event) => event.id)).size).toBe(1);
    expect(payments.received.every((webhook) => webhook.verified)).toBe(true);
    const eventId = payments.events()[0]?.id ?? "";
    await until(async () =>
      expect((await provider.api("GET", `/v1/events/${eventId}`)).json()).toMatchObject({ delivery: { status: "delivered", attempts: 3, lastStatus: 204 } }),
    );
  });
});

describe("many sessions that expire at once", () => {
  it("reach payments a few at a time, all of them in the end", async () => {
    const clock = new TestClock();
    let atOnce = 0;
    let most = 0;
    const told = new Set<string>();
    const { provider } = await setUp({
      clock,
      webhookConcurrency: 3,
      post: async ({ body }) => {
        atOnce += 1;
        most = Math.max(most, atOnce);
        await pause(1);
        atOnce -= 1;
        told.add((JSON.parse(body) as { data: { id: string } }).data.id);
        return { status: 204 };
      },
    });
    const ids = new Set<string>();
    for (let n = 0; n < 40; n += 1) ids.add((await provider.api("POST", "/v1/checkout-sessions", sessionBody(), `deposit:expiring-${n}`)).json<{ id: string }>().id);

    clock.advanceMinutes(31);
    await provider.expireSessions.execute();

    await until(() => expect(told).toEqual(ids));
    expect(most).toBe(3);
  });
});

describe("a withdrawal", () => {
  it("is paid after the delay, payments hears it, and a repeated request finds the paid payout", async () => {
    const { payments, provider } = await setUp({ payoutDelayMs: 30 });
    const body = payoutBody({ metadata: { withdrawalId: "wd-3" } });

    const created = await provider.api("POST", "/v1/payouts", body, "withdrawal:wd-3");
    expect(created.statusCode).toBe(201);
    const payout = created.json<{ id: string }>();
    expect(payout.id).toMatch(ID("po"));
    expect(created.json()).toMatchObject({ status: "pending", failureReason: null, settledAt: null });

    await until(() => expect(payments.received).toHaveLength(1));
    expect(payments.received[0]?.verified).toBe(true);
    expect(payments.events()[0]).toMatchObject({ type: "payout.paid", data: { object: "payout", id: payout.id } });
    expect((await provider.api("GET", `/v1/payouts/${payout.id}`)).json()).toMatchObject({ status: "paid", metadata: { withdrawalId: "wd-3" } });

    const repeated = await provider.api("POST", "/v1/payouts", body, "withdrawal:wd-3");
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toMatchObject({ id: payout.id, status: "paid" });
    await pause(60);
    expect(payments.received).toHaveLength(1);
  });

  it("fails as declined while the test mode is on, the failure the saga compensates, and is paid again once it is off", async () => {
    const { payments, provider } = await setUp({ payoutDelayMs: 10 });
    await provider.api("PUT", "/v1/test-mode", { declinePayouts: true });

    const failing = (await provider.api("POST", "/v1/payouts", payoutBody(), "withdrawal:wd-4")).json<{ id: string }>();
    await until(() => expect(payments.received).toHaveLength(1));
    expect(payments.events()[0]).toMatchObject({ type: "payout.failed", data: { id: failing.id } });
    expect((await provider.api("GET", `/v1/payouts/${failing.id}`)).json()).toMatchObject({ status: "failed", failureReason: "declined" });

    await provider.api("PUT", "/v1/test-mode", { declinePayouts: false });
    const paid = (await provider.api("POST", "/v1/payouts", payoutBody(), "withdrawal:wd-5")).json<{ id: string }>();
    await until(() => expect(payments.received).toHaveLength(2));
    expect(payments.events()[1]).toMatchObject({ type: "payout.paid", data: { id: paid.id } });
  });

  it("settles a burst of payouts, each with its own event and a valid signature", async () => {
    const { payments, provider } = await setUp({ payoutDelayMs: 5 });

    const ids = new Set<string>();
    for (let n = 0; n < 20; n += 1) {
      ids.add((await provider.api("POST", "/v1/payouts", payoutBody({ metadata: { withdrawalId: `wd-${n}` } }), `withdrawal:burst-${n}`)).json().id);
    }

    await until(() => expect(payments.received).toHaveLength(20));
    expect(payments.received.every((webhook) => webhook.verified)).toBe(true);
    expect(new Set(payments.events().map((event) => event.id)).size).toBe(20);
    expect(new Set(payments.events().map((event) => event.data.id))).toEqual(ids);
  });
});

describe("a restart", () => {
  it("forgets the session, its page and its key: the same key then makes a new session", async () => {
    const before = await setUp();
    const session = (await before.provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-1")).json<{ id: string }>();
    await before.provider.stop();
    running.splice(running.indexOf(before.provider.stop), 1);

    const { provider } = await setUp();

    expect((await provider.api("GET", `/v1/checkout-sessions/${session.id}`)).statusCode).toBe(404);
    const page = await provider.call({ method: "GET", url: `/checkout/${session.id}` });
    expect(page.statusCode).toBe(404);
    expect(page.body).toContain("restarted");
    const again = await provider.api("POST", "/v1/checkout-sessions", sessionBody(), "deposit:dep-1");
    expect(again.statusCode).toBe(201);
    expect(again.json().id).not.toBe(session.id);
  });
});
