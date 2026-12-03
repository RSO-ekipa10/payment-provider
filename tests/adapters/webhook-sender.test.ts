import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BASE_DELAY_MS, DEFAULT_MAX_ATTEMPTS, DEFAULT_TIMEOUT_MS, WebhookSender } from "../../src/adapters/webhooks/webhook-sender.js";
import type { PostRequest, WebhookSenderOptions } from "../../src/adapters/webhooks/webhook-sender.js";
import { eventBody, newEvent } from "../../src/domain/event.js";
import type { Delivery, EventType } from "../../src/domain/event.js";
import { SIGNATURE_HEADER, verifySignature } from "../../src/domain/signature.js";
import { RecordingLogger, TestClock, WEBHOOK_SECRET } from "../support/harness.js";

const URL = "http://payments.test/v1/webhooks/payment-provider";

let eventCount = 0;
const event = (objectId = "cs_1", type: EventType = "checkout.session.completed") =>
  newEvent(type, objectId, { id: `evt_${String((eventCount += 1)).padStart(24, "0")}`, now: new Date("2026-11-01T10:00:00.000Z") });

/** A sender whose POST answers with the statuses given, one per call (the last one for every call after). */
function sender(answers: Array<number | Error>, options: Partial<WebhookSenderOptions> = {}) {
  const clock = new TestClock();
  const logger = new RecordingLogger();
  const posts: Array<PostRequest & { at: Date }> = [];
  const reports: Array<[string, Delivery]> = [];
  const post = vi.fn((request: PostRequest) => {
    posts.push({ ...request, at: clock.now() });
    const answer = answers[Math.min(posts.length - 1, answers.length - 1)];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ status: answer ?? 204 });
  });
  const webhooks = new WebhookSender({ url: URL, secret: WEBHOOK_SECRET, post, clock, logger, report: (id, delivery) => reports.push([id, delivery]), ...options });
  return { webhooks, clock, logger, posts, reports, post };
}

const finalReport = (reports: Array<[string, Delivery]>, id: string) => reports.filter(([eventId]) => eventId === id).at(-1)?.[1];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("WebhookSender", () => {
  it("has the documented defaults: 8 attempts, 1 second before the first retry, 5 seconds per attempt", () => {
    expect([DEFAULT_MAX_ATTEMPTS, DEFAULT_BASE_DELAY_MS, DEFAULT_TIMEOUT_MS]).toEqual([8, 1000, 5000]);
  });

  it("posts the event's exact body with a signature a receiver accepts, and reports it delivered", async () => {
    const { webhooks, posts, reports, logger, clock } = sender([204]);
    const sent = event();

    webhooks.enqueue(sent);
    await vi.runAllTimersAsync();

    expect(posts).toHaveLength(1);
    const [request] = posts;
    expect(request).toMatchObject({ url: URL, body: eventBody(sent), timeoutMs: 5000, headers: { "content-type": "application/json" } });
    const header = request?.headers[SIGNATURE_HEADER];
    expect(verifySignature({ secret: WEBHOOK_SECRET, header, rawBody: request?.body ?? "", nowSeconds: clock.now().getTime() / 1000 })).toBe(true);
    expect(finalReport(reports, sent.id)).toMatchObject({ status: "delivered", attempts: 1, lastStatus: 204, lastError: null, nextAttemptAt: null });
    expect(logger.lines).toEqual([expect.objectContaining({ level: "info", fields: { eventId: sent.id, type: sent.type, attempts: 1 } })]);
  });

  it.each([200, 201, 202, 299])("takes %s as delivered", async (status) => {
    const { webhooks, posts } = sender([status]);
    webhooks.enqueue(event());
    await vi.runAllTimersAsync();
    expect(posts).toHaveLength(1);
  });

  it.each([301, 303, 400, 404, 409, 500, 503])("takes %s as a failure and tries again", async (status) => {
    const { webhooks, posts } = sender([status, 204]);
    webhooks.enqueue(event());
    await vi.runAllTimersAsync();
    expect(posts).toHaveLength(2);
  });

  it("retries after 1 s and then 2 s, signing each attempt with its own time", async () => {
    const { webhooks, posts, reports, clock } = sender([500, 502, 204]);
    const sent = event();
    webhooks.enqueue(sent);
    await vi.advanceTimersByTimeAsync(0);
    expect(posts).toHaveLength(1);
    expect(finalReport(reports, sent.id)).toMatchObject({ status: "pending", attempts: 1, lastStatus: 500, nextAttemptAt: new Date(clock.now().getTime() + 1000) });

    clock.advanceMs(999);
    await vi.advanceTimersByTimeAsync(999);
    expect(posts).toHaveLength(1);
    clock.advanceMs(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(posts).toHaveLength(2);

    clock.advanceMs(2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(posts).toHaveLength(3);
    expect(new Set(posts.map((post) => post.body)).size).toBe(1);
    const times = posts.map((post) => /^t=(\d+),/.exec(post.headers[SIGNATURE_HEADER] ?? "")?.[1]);
    const start = Date.parse("2026-11-01T10:00:00.000Z") / 1000;
    expect(times).toEqual([start, start + 1, start + 3].map(String));
    expect(finalReport(reports, sent.id)).toMatchObject({ status: "delivered", attempts: 3 });
  });

  it("gives up after the 8th attempt, having waited 1, 2, 4, 8, 16, 32 and 64 seconds, and logs an error", async () => {
    const { webhooks, posts, reports, logger } = sender([503]);
    const sent = event();
    webhooks.enqueue(sent);

    await vi.runAllTimersAsync();

    expect(posts).toHaveLength(8);
    const waits = logger.lines.filter((line) => line.level === "warn").map((line) => (line.fields as { retryInMs: number }).retryInMs);
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 64_000]);
    expect(finalReport(reports, sent.id)).toMatchObject({ status: "failed", attempts: 8, lastStatus: 503, nextAttemptAt: null });
    expect(logger.lines.at(-1)).toMatchObject({ level: "error", fields: { eventId: sent.id, attempts: 8, lastStatus: 503 } });
    expect(webhooks.pending()).toBe(0);
  });

  it("names an attempt without an answer by a short word: the error code, or the error's name", async () => {
    const refused = Object.assign(new TypeError("fetch failed: connect ECONNREFUSED 10.0.0.5:8080"), { cause: { code: "ECONNREFUSED" } });
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    const { webhooks, reports, logger } = sender([refused, timeout, 204]);
    const sent = event();

    webhooks.enqueue(sent);
    await vi.runAllTimersAsync();

    const errors = reports.filter(([id]) => id === sent.id).map(([, delivery]) => delivery.lastError);
    expect(errors).toEqual(["ECONNREFUSED", "TimeoutError", null]);
    expect(JSON.stringify(logger.lines)).not.toContain("10.0.0.5");
  });

  it("never logs the secret or a signature", async () => {
    const { webhooks, logger, posts } = sender([500, 204]);
    webhooks.enqueue(event());
    await vi.runAllTimersAsync();

    const logged = JSON.stringify(logger.lines);
    expect(logged).not.toContain(WEBHOOK_SECRET);
    for (const post of posts) expect(logged).not.toContain(post.headers[SIGNATURE_HEADER]?.slice(-64) ?? "nothing");
  });

  it("sends the events of one object one after the other, in order, while other objects do not wait", async () => {
    const { webhooks, posts } = sender([500, 204]);
    const first = event("cs_a", "checkout.session.completed");
    const second = event("cs_a", "checkout.session.expired");
    const other = event("cs_b");

    webhooks.enqueue(first);
    webhooks.enqueue(second);
    webhooks.enqueue(other);
    await vi.advanceTimersByTimeAsync(0);
    // The first event of cs_a failed and waits for its retry; cs_b went out meanwhile, the second of cs_a did not.
    expect(posts.map((post) => JSON.parse(post.body).id)).toEqual([first.id, other.id]);
    expect(webhooks.pending()).toBe(1);

    await vi.runAllTimersAsync();
    expect(posts.map((post) => JSON.parse(post.body).id)).toEqual([first.id, other.id, first.id, second.id]);
    expect(webhooks.pending()).toBe(0);
  });

  it("lets the next event of an object go once the one before was given up", async () => {
    const { webhooks, posts, reports } = sender([500, 500, 204], { maxAttempts: 2 });
    const first = event("cs_a");
    const second = event("cs_a", "checkout.session.expired");

    webhooks.enqueue(first);
    webhooks.enqueue(second);
    await vi.runAllTimersAsync();

    expect(posts.map((post) => JSON.parse(post.body).id)).toEqual([first.id, first.id, second.id]);
    expect(finalReport(reports, first.id)).toMatchObject({ status: "failed" });
    expect(finalReport(reports, second.id)).toMatchObject({ status: "delivered" });
  });

  it("stops: a waiting retry is dropped, nothing new is taken, and both are logged", async () => {
    const { webhooks, posts, logger } = sender([500]);
    webhooks.enqueue(event("cs_a"));
    await vi.advanceTimersByTimeAsync(0);

    await webhooks.stop();
    webhooks.enqueue(event("cs_b"));
    await vi.runAllTimersAsync();

    expect(posts).toHaveLength(1);
    const warnings = logger.lines.filter((line) => line.level === "warn").map((line) => line.message);
    expect(warnings).toEqual([
      "A webhook attempt failed and will be repeated",
      "A webhook was not delivered: the service is stopping",
      "The webhook sender has stopped; this event is not sent",
    ]);
  });

  it("waits for an attempt in flight when it stops, and does not start a wait after it", async () => {
    let answer: (status: number) => void = () => undefined;
    const { webhooks, posts, logger } = sender([], {
      post: (request) => {
        posts.push({ ...request, at: new Date() });
        return new Promise((resolve) => (answer = (status) => resolve({ status })));
      },
    });
    webhooks.enqueue(event());
    await vi.advanceTimersByTimeAsync(0);

    let stopped = false;
    const stopping = webhooks.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    answer(500);
    await stopping;

    expect(posts).toHaveLength(1);
    expect(logger.lines.at(-1)).toMatchObject({ level: "warn", message: "A webhook was not delivered: the service is stopping", fields: { attempts: 1 } });
  });

  it("logs a crash of its own bookkeeping and goes on with the next event", async () => {
    const { webhooks, posts, logger } = sender([204], {
      report: () => {
        throw new Error("bookkeeping broke");
      },
    });
    webhooks.enqueue(event("cs_a"));
    webhooks.enqueue(event("cs_a", "checkout.session.expired"));
    await vi.runAllTimersAsync();

    expect(posts).toHaveLength(2);
    expect(logger.lines.filter((line) => line.message === "Delivering a webhook crashed")).toHaveLength(2);
    expect(webhooks.pending()).toBe(0);
  });
});
