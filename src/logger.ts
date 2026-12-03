import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

// A session id is the bearer capability of its payment page (whoever has the link can pay or decline), so it never
// reaches the logs: the id after /checkout/ and after /v1/checkout-sessions/ becomes :id. The use cases log only the
// first 6 characters of an id.
const SESSION_ID_IN_PATH = /^(\/checkout\/|\/v1\/checkout-sessions\/)[^/?#]+/;

/** The URL of a request as it is logged: unchanged, except for the session id. */
export function loggedUrl(url: string): string {
  return url.replace(SESSION_ID_IN_PATH, "$1:id");
}

interface LoggedRequest {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** The fields of Fastify's own `req` serializer (method, url, version, host, remote address and port), URL cleaned. */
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
 * JSON logs. The Authorization header, cookies, API keys, webhook secrets and signatures are redacted wherever a log
 * line could carry them; the code never logs them in the first place, so this is the second lock. The web layer binds
 * the request and correlation ids.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "payment-provider" },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { req: serializeRequest },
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
