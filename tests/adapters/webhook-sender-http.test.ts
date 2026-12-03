import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchPost } from "../../src/adapters/webhooks/fetch-post.js";
import { WebhookSender } from "../../src/adapters/webhooks/webhook-sender.js";
import { eventBody, newEvent } from "../../src/domain/event.js";
import type { Delivery } from "../../src/domain/event.js";
import { SIGNATURE_HEADER, verifySignature } from "../../src/domain/signature.js";
import { RecordingLogger, WEBHOOK_SECRET } from "../support/harness.js";

// The real path: fetch against a server on a free localhost port, which checks what a receiver would check.

interface Received {
  method: string | undefined;
  path: string | undefined;
  contentType: string | undefined;
  rawBody: string;
  verified: boolean;
}

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A receiver that answers each request with `answer`; returns what it got and its URL. */
async function receiver(answer: (response: ServerResponse, index: number) => void) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const header = request.headers[SIGNATURE_HEADER.toLowerCase()];
      received.push({
        method: request.method,
        path: request.url,
        contentType: request.headers["content-type"],
        rawBody,
        verified: verifySignature({ secret: WEBHOOK_SECRET, header: typeof header === "string" ? header : undefined, rawBody, nowSeconds: Date.now() / 1000 }),
      });
      answer(response, received.length - 1);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { received, url: `http://127.0.0.1:${port}/v1/webhooks/payment-provider`, port };
}

/** A sender over real fetch, with short waits; `done` resolves once its line of deliveries is empty. */
function senderFor(url: string, options: { maxAttempts?: number; timeoutMs?: number } = {}) {
  const reports: Array<[string, Delivery]> = [];
  const webhooks = new WebhookSender({
    url,
    secret: WEBHOOK_SECRET,
    post: fetchPost,
    clock: { now: () => new Date() },
    logger: new RecordingLogger(),
    report: (id, delivery) => reports.push([id, delivery]),
    baseDelayMs: 10,
    ...options,
  });
  const done = async (): Promise<void> => {
    while (webhooks.pending() > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { webhooks, reports, done };
}

let counter = 0;
const event = (objectId = "cs_http", type: "checkout.session.completed" | "checkout.session.expired" = "checkout.session.completed") =>
  newEvent(type, objectId, { id: `evt_${String((counter += 1)).padStart(24, "0")}`, now: new Date() });

describe("WebhookSender over HTTP", () => {
  it("POSTs the raw body as JSON with a signature the receiver can check", async () => {
    const { received, url } = await receiver((response) => response.writeHead(204).end());
    const { webhooks, reports, done } = senderFor(url);
    const sent = event();

    webhooks.enqueue(sent);
    await done();

    expect(received).toEqual([
      { method: "POST", path: "/v1/webhooks/payment-provider", contentType: "application/json", rawBody: eventBody(sent), verified: true },
    ]);
    expect(reports.at(-1)?.[1]).toMatchObject({ status: "delivered", lastStatus: 204 });
  });

  it("repeats the request with the same body until the receiver answers 2xx", async () => {
    const { received, url } = await receiver((response, index) => response.writeHead(index < 2 ? 500 : 200).end("ok"));
    const { webhooks, done } = senderFor(url);

    webhooks.enqueue(event());
    await done();

    expect(received).toHaveLength(3);
    expect(new Set(received.map((request) => request.rawBody)).size).toBe(1);
    expect(received.every((request) => request.verified)).toBe(true);
  });

  it("does not follow a redirect: the signed body goes only where the operator pointed it", async () => {
    const elsewhere = await receiver((response) => response.writeHead(204).end());
    const { received, url } = await receiver((response) => response.writeHead(307, { location: elsewhere.url }).end());
    const { webhooks, reports, done } = senderFor(url, { maxAttempts: 2 });

    webhooks.enqueue(event());
    await done();

    expect(received).toHaveLength(2);
    expect(elsewhere.received).toEqual([]);
    expect(reports.at(-1)?.[1]).toMatchObject({ status: "failed", lastStatus: 307 });
  });

  it("ends an attempt at the timeout and reports a TimeoutError", async () => {
    const { url } = await receiver(() => undefined);
    const { webhooks, reports, done } = senderFor(url, { maxAttempts: 1, timeoutMs: 50 });

    webhooks.enqueue(event());
    await done();

    expect(reports.at(-1)?.[1]).toMatchObject({ status: "failed", lastStatus: null, lastError: "TimeoutError" });
  });

  it("reports a refused connection by its code", async () => {
    const { port } = await receiver(() => undefined);
    await new Promise((resolve) => servers.pop()?.close(resolve));
    const { webhooks, reports, done } = senderFor(`http://127.0.0.1:${port}/hook`, { maxAttempts: 1 });

    webhooks.enqueue(event());
    await done();

    expect(reports.at(-1)?.[1]).toMatchObject({ status: "failed", lastStatus: null, lastError: "ECONNREFUSED" });
  });

  it("delivers the events of one object in the order they were made, also when the first needs a retry", async () => {
    const { received, url } = await receiver((response, index) => response.writeHead(index === 0 ? 503 : 204).end());
    const { webhooks, done } = senderFor(url);
    const first = event("cs_order");
    const second = event("cs_order", "checkout.session.expired");

    webhooks.enqueue(first);
    webhooks.enqueue(second);
    await done();

    expect(received.map((request) => JSON.parse(request.rawBody).id)).toEqual([first.id, first.id, second.id]);
  });
});
