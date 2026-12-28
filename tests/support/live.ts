import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { InjectOptions } from "fastify";
import type { Logger } from "pino";
import type { PostFn } from "../../src/adapters/webhooks/webhook-sender.js";
import { composeProvider } from "../../src/compose.js";
import type { ProviderParts, ProviderSettings } from "../../src/compose.js";
import { SIGNATURE_HEADER, verifySignature } from "../../src/domain/signature.js";
import { createLogger } from "../../src/logger.js";
import type { Clock } from "../../src/usecases/ports.js";
import { API_KEY, NEVER_BUSY, PUBLIC_BASE_URL, WEBHOOK_SECRET } from "./harness.js";

// Real HTTP on free localhost ports: a stand-in for the webhook endpoint of payments, and the provider as
// src/compose.ts wires it for production, only with test settings.

export interface ReceivedWebhook {
  method: string | undefined;
  path: string | undefined;
  contentType: string | undefined;
  rawBody: string;
  signature: string | undefined;
  traceparent: string | undefined;
  /** The check payments makes, at the receiver's "now". */
  verified: boolean;
}

/** A webhook body as payments parses it. */
export interface ThinEvent {
  id: string;
  type: string;
  created: string;
  data: { object: string; id: string };
}

const servers = new Set<Server>();

async function closeServer(server: Server): Promise<void> {
  servers.delete(server);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** Closes every receiver still open; for afterEach. */
export async function closeReceivers(): Promise<void> {
  for (const server of [...servers]) await closeServer(server);
}

export interface ReceiverOptions {
  /** Writes the answer to webhook number `index`; 204 when not given. */
  answer?: (response: ServerResponse, index: number) => void;
  /** The receiver's clock for the signature's age, in milliseconds. */
  nowMs?: () => number;
}

/** A stand-in for the webhook endpoint of payments that keeps what it got and checks each signature. */
export async function startReceiver(options: ReceiverOptions = {}) {
  const answer = options.answer ?? ((response: ServerResponse) => response.writeHead(204).end());
  const nowMs = options.nowMs ?? Date.now;
  const received: ReceivedWebhook[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const header = request.headers[SIGNATURE_HEADER.toLowerCase()];
      const signature = typeof header === "string" ? header : undefined;
      const verified = verifySignature({ secret: WEBHOOK_SECRET, header: signature, rawBody, nowSeconds: nowMs() / 1000 });
      const { "content-type": contentType, traceparent } = request.headers as Record<string, string | undefined>;
      received.push({ method: request.method, path: request.url, contentType, rawBody, signature, traceparent, verified });
      answer(response, received.length - 1);
    });
  });
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    received,
    events: (): ThinEvent[] => received.map((webhook) => JSON.parse(webhook.rawBody) as ThinEvent),
    port,
    url: `http://127.0.0.1:${port}/v1/webhooks/payment-provider`,
    close: () => closeServer(server),
  };
}

export type LiveOptions = Partial<ProviderSettings> & {
  webhookUrl: string;
  clock?: Clock;
  retryBaseDelayMs?: number;
  /** Silent when not given. */
  logger?: Logger;
  /** Real fetch when not given. */
  post?: PostFn;
  tracing?: ProviderParts["tracing"];
};

/** The provider from src/compose.ts, ready but on no port: requests go through inject, webhooks over real HTTP. */
export async function startProvider(options: LiveOptions) {
  const { clock, retryBaseDelayMs = 5, logger = createLogger("silent", "test"), post, tracing, ...settings } = options;
  const provider = composeProvider(
    {
      version: "test",
      providerApiKey: API_KEY,
      webhookSecret: WEBHOOK_SECRET,
      webhookConcurrency: 5,
      publicBaseUrl: PUBLIC_BASE_URL,
      checkoutTtlMinutes: 30,
      payoutDelayMs: 20,
      storeCap: 100,
      storeKeepMinutes: 60,
      load: { maxInFlight: 100, ...NEVER_BUSY },
      ...settings,
    },
    { logger, tracing, retryBaseDelayMs, ...(clock === undefined ? {} : { clock }), ...(post === undefined ? {} : { post }) },
  );
  await provider.app.ready();

  const call = (request: InjectOptions) => provider.app.inject(request);
  const api = (method: "GET" | "POST" | "PUT", url: string, payload?: object, idempotencyKey?: string) =>
    call({
      method,
      url,
      headers: { authorization: `Bearer ${API_KEY}`, ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }) },
      ...(payload === undefined ? {} : { payload }),
    });
  // In the order of the shutdown in main.ts, without the drain.
  const stop = async (): Promise<void> => {
    await provider.app.close();
    await provider.sweeper.stop();
    await provider.scheduler.stop();
    await provider.webhooks.stop();
  };
  return { ...provider, call, api, stop };
}
