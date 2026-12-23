import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PostFn } from "../src/adapters/webhooks/webhook-sender.js";
import { createLogger } from "../src/logger.js";
import { API_KEY, WEBHOOK_SECRET, captureStream, payoutBody, sessionBody } from "./support/harness.js";
import { startProvider } from "./support/live.js";

const running: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

/** The provider as in production, logging at trace into a buffer; webhooks go to `post`, nowhere on the network. */
async function loggedProvider(post: PostFn) {
  const { stream, text } = captureStream();
  const provider = await startProvider({ webhookUrl: "http://payments.invalid/v1/webhooks/payment-provider", logger: createLogger("trace", "test", stream), post, retryBaseDelayMs: 1, payoutDelayMs: 0 });
  running.push(provider.stop);
  const lines = () => text().trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  return { provider, text, lines };
}

describe("logging", () => {
  it("writes one JSON object per line, with the service's name and version and an ISO time", () => {
    const { stream, text } = captureStream();
    createLogger("info", "c0ffee", stream).info({ eventId: "evt_1" }, "hello");
    const line = JSON.parse(text().trim()) as Record<string, unknown>;
    expect(line).toMatchObject({ level: 30, service: "payment-provider", version: "c0ffee", eventId: "evt_1", msg: "hello" });
    expect(String(line["time"])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("redacts the Authorization header, API keys, secrets and signatures wherever they could appear", () => {
    const { stream, text } = captureStream();
    createLogger("info", "test", stream).info(
      {
        req: { headers: { authorization: "Bearer leaked-1", cookie: "session=leaked-2" } },
        headers: { authorization: "Bearer leaked-3", "provider-signature": "t=1,v1=leaked-4" },
        apiKey: "leaked-5",
        config: { apiKey: "leaked-6", secret: "leaked-7" },
        secret: "leaked-8",
        signature: "leaked-9",
        webhook: { signature: "leaked-10", authorization: "leaked-11", headers: { "provider-signature": "leaked-12" } },
      },
      "x",
    );
    const output = text();
    for (let i = 1; i <= 12; i += 1) expect(output).not.toContain(`leaked-${i}`);
    expect(output).toContain("[redacted]");
  });

  it("keeps the API key, a key someone tried, the webhook secret, the signatures and the metadata out of a whole deposit and withdrawal", async () => {
    const signatures: string[] = [];
    const { provider, text, lines } = await loggedProvider(({ headers }) => {
      signatures.push(headers["Provider-Signature"] ?? "");
      return Promise.resolve({ status: signatures.length === 1 ? 500 : 204 });
    });

    await provider.call({ method: "GET", url: "/v1/test-mode", headers: { authorization: "Bearer someone-guessed-this-key" } });
    const session = (await provider.api("POST", "/v1/checkout-sessions", sessionBody({ metadata: { depositId: "dep-private-1" } }), "k1")).json<{ id: string }>();
    await provider.call({ method: "GET", url: `/checkout/${session.id}` });
    await provider.call({ method: "POST", url: `/checkout/${session.id}/pay` });
    const payout = (await provider.api("POST", "/v1/payouts", payoutBody({ destination: "acct-private-2" }), "k2")).json<{ id: string }>();
    await vi.waitFor(async () => expect((await provider.api("GET", `/v1/payouts/${payout.id}`)).json().status).toBe("paid"));
    await vi.waitFor(() => expect(provider.webhooks.pending()).toBe(0));
    await provider.stop();

    const output = text();
    expect(signatures.length).toBeGreaterThanOrEqual(3);
    for (const secret of [API_KEY, "someone-guessed-this-key", WEBHOOK_SECRET, "Bearer ", "dep-private-1", "acct-private-2"]) expect(output, secret).not.toContain(secret);
    for (const signature of signatures) expect(output).not.toContain(signature.split("v1=")[1]);
    // It still tells what happened.
    const messages = lines().map((line) => line["msg"]);
    for (const message of [
      "Refused a request with a wrong API key",
      "A checkout session was created",
      "A checkout session ended",
      "A webhook attempt failed and will be repeated",
      "A webhook was delivered",
      "A payout was created",
      "A payout ended",
    ]) {
      expect(messages, message).toContain(message);
    }
    expect(lines().every((line) => line["service"] === "payment-provider")).toBe(true);
  });

  it("never writes a whole session id, the key to its payment page: requests show :id, use cases the first 6 characters", async () => {
    const { provider, text, lines } = await loggedProvider(() => Promise.resolve({ status: 204 }));
    const create = async (key: string) => (await provider.api("POST", "/v1/checkout-sessions", sessionBody(), key)).json<{ id: string }>().id;
    const paid = await create("a");
    const declined = await create("b");

    await provider.call({ method: "GET", url: `/checkout/${paid}` });
    await provider.call({ method: "POST", url: `/checkout/${paid}/pay` });
    await provider.call({ method: "POST", url: `/checkout/${paid}/pay` });
    await provider.call({ method: "POST", url: `/checkout/${declined}/decline` });
    await provider.call({ method: "GET", url: "/checkout/cs_not-known-here" });
    await provider.api("GET", `/v1/checkout-sessions/${paid}?expand=none`);
    await provider.api("GET", "/v1/payouts/po_not-a-secret");
    await provider.stop();

    for (const id of [paid, declined, "cs_not-known-here"]) expect(text(), id).not.toContain(id);
    const urls = lines().flatMap((line) => (line["req"] ? [line["req"].url as string] : []));
    expect(urls).toEqual(
      expect.arrayContaining(["/checkout/:id", "/checkout/:id/pay", "/checkout/:id/decline", "/v1/checkout-sessions/:id", "/v1/payouts/po_not-a-secret"]),
    );
    expect(urls.filter((url) => url.startsWith("/checkout/"))).toEqual(["/checkout/:id", "/checkout/:id/pay", "/checkout/:id/pay", "/checkout/:id/decline", "/checkout/:id"]);
    const named = lines().filter((line) => String(line["msg"]).startsWith("A checkout session")).map((line) => line["session"] as string);
    expect(named.sort()).toEqual([paid, declined, paid, declined].map((id) => id.slice(0, 6)).sort());
  });

  describe("of a request written by hand", () => {
    const ID = "cs_Zk3vQ8sT-nYw6RbXc0LdHp5_";
    const escaped = (text: string): string => [...Buffer.from(text)].map((byte) => `%${byte.toString(16)}`).join("");

    /** Sends these bytes, past every client that would tidy them up; the status of the answer and what was logged. */
    async function send(request: string) {
      const { provider, text, lines } = await loggedProvider(() => Promise.resolve({ status: 204 }));
      await provider.app.listen({ port: 0, host: "127.0.0.1" });
      const socket = connect((provider.app.server.address() as AddressInfo).port, "127.0.0.1");
      let answer = "";
      socket.setEncoding("utf8").on("data", (chunk: string) => (answer += chunk));
      socket.write(request);
      await once(socket, "close");
      return { status: Number(answer.split(" ", 2)[1]), text: text(), lines: lines() };
    }

    /** Whether a piece of the secret is in the text: as it is, %-escaped or as the bytes of a buffer. */
    function holds(text: string, secret: string): boolean {
      const decoded = text.replace(/%([0-9a-f]{2})/gi, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      return [secret.slice(3, 11), secret.slice(-8)].some((piece) => decoded.includes(piece) || text.includes([...Buffer.from(piece)].join(",")));
    }

    it.each([
      ["escaped in part", `/checkout/${escaped("cs_Zk3v")}${ID.slice(7)}`, 404, "/checkout/:id"],
      ["on an escaped route", `/${escaped("checkout")}/${ID}`, 404, "/:hidden/:hidden"],
      ["in an absolute URL", `http://localhost/checkout/${ID}`, 404, "http://localhost/checkout/:id"],
      ["in upper case", `/CHECKOUT/${ID}`, 404, "/CHECKOUT/:hidden"],
      ["after two slashes", `/checkout//${ID}/pay`, 404, "/checkout//:hidden/pay"],
      ["behind an escaped slash", `/checkout%2F${ID}`, 404, "/:hidden"],
      ["with a broken escape", `/checkout/${ID}%zz`, 400, "/checkout/:id"],
      ["alone", `/${ID}`, 404, "/:hidden"],
      ["in the query", `/checkout?id=${ID}`, 404, "/checkout"],
    ])("shows no session id %s", async (_case, url, status, logged) => {
      const answer = await send(`GET ${url} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);

      expect(answer.status).toBe(status);
      expect(answer.lines.find((line) => line["req"])?.["req"].url).toBe(logged);
      expect(holds(answer.text, ID)).toBe(false);
    });

    it("shows nothing of one that is no HTTP: its bytes hold the key and the session id", async () => {
      const answer = await send(`GET /v1/checkout-sessions/${ID} HTTP/1.1\r\nAuthorization: Bearer ${API_KEY}\r\nno header\r\n\r\n`);

      expect(answer.status).toBe(400);
      expect(answer.lines.map((line) => line["msg"])).toContain("client error");
      for (const secret of [ID, API_KEY]) expect(holds(answer.text, secret)).toBe(false);
    });
  });
});
