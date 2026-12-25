import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

const BEFORE_A_SESSION_ID = ["checkout", "checkout-sessions"];

/**
 * The path of a request as it is logged. A session id is the bearer capability of its payment page (whoever has the
 * link can pay or decline), so it never reaches the logs; the use cases log only its first 6 characters. Ids also
 * arrive where no route expects them, and the router decodes %-escapes before it matches: a segment that looks like an
 * id or has an escape is hidden wherever it stands. The query string is left out.
 */
export function loggedUrl(url: string): string {
  const segments = (url.split(/[?#]/, 1)[0] ?? "").split("/");
  return segments
    .map((segment, index) => {
      if (segment !== "" && BEFORE_A_SESSION_ID.includes(segments[index - 1] ?? "")) return ":id";
      return segment.includes("cs_") || segment.includes("%") ? ":hidden" : segment;
    })
    .join("/");
}

interface LoggedRequest {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** The fields of Fastify's own `req` serializer, with the URL above. */
function serializeRequest(req: LoggedRequest) {
  return {
    method: req.method,
    url: req.url === undefined ? undefined : loggedUrl(req.url),
    version: req.headers?.["accept-version"],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/**
 * JSON logs; every line names the service and its version, and one written inside a trace the trace (trace_id, span_id).
 * The Authorization header, cookies, API keys, webhook secrets and signatures are redacted wherever a log line could
 * carry them; the code never logs them in the first place, so this is the second lock. The web layer binds the request
 * and correlation ids.
 */
export function createLogger(level: string, version: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "payment-provider", version },
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: traceMixin,
      serializers: {
        req: serializeRequest,
        // Node hangs the bytes of a request it cannot parse on the error, the API key among them; Fastify logs it at `trace`.
        err: (error: unknown) => {
          const serialized = pino.stdSerializers.err(error as Error);
          if (error instanceof Error) delete serialized["rawPacket"];
          return serialized;
        },
      },
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "headers.authorization",
          "authorization",
          "*.authorization",
          "apiKey",
          "*.apiKey",
          "secret",
          "*.secret",
          "signature",
          "*.signature",
          'headers["provider-signature"]',
          '*.headers["provider-signature"]',
          'req.headers["provider-signature"]',
        ],
        censor: "[redacted]",
      },
    },
    destination,
  );
}
