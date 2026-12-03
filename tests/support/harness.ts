import { Writable } from "node:stream";
import type { FastifyInstance, InjectOptions } from "fastify";
import { createLogger } from "../../src/logger.js";
import type { Logger } from "../../src/usecases/ports.js";
import { buildApp } from "../../src/web/app.js";

export const API_KEY = "test-api-key-0123456789";

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

/** The whole application, driven with app.inject. */
export async function createHarness() {
  const draining = { value: false };
  const app: FastifyInstance = buildApp({
    logger: createLogger("silent"),
    health: { isDraining: () => draining.value },
  });
  await app.ready();

  const auth = { authorization: `Bearer ${API_KEY}` };
  const call = (opts: InjectOptions) => app.inject(opts);
  /** An API call with the key. `key` is the Idempotency-Key. */
  const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, key?: string) =>
    app.inject({
      method,
      url,
      headers: { ...auth, ...(key ? { "idempotency-key": key } : {}) },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  return { app, auth, call, api, setDraining: (value: boolean) => (draining.value = value) };
}

/** A stream that keeps what is written to it, to read a logger's output. */
export function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return { stream, text: () => chunks.join("") };
}
