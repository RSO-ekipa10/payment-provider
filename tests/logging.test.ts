import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { captureStream } from "./support/harness.js";

describe("logging", () => {
  it("writes one JSON object per line, with the service name and an ISO time", () => {
    const { stream, text } = captureStream();
    createLogger("info", stream).info({ eventId: "evt_1" }, "hello");
    const line = JSON.parse(text().trim()) as Record<string, unknown>;
    expect(line).toMatchObject({ level: 30, service: "payment-provider", eventId: "evt_1", msg: "hello" });
    expect(String(line["time"])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("redacts the Authorization header, API keys, secrets and signatures wherever they could appear", () => {
    const { stream, text } = captureStream();
    createLogger("info", stream).info(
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
});
