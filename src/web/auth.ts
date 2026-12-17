import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { HttpError } from "./problems.js";

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

const unauthorized = (detail: string): HttpError =>
  new HttpError(401, "unauthorized", detail, { "www-authenticate": 'Bearer realm="payment-provider"' });

/** The path the router matches against: no query, %-escapes decoded (it routes "/%76%31/x" as "/v1/x"). */
function routedPath(url: string): string {
  const path = url.split("?")[0] ?? url;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Whether the request is under /v1, matched by a route or not: a stranger must not tell a known /v1 path from an
 * unknown one. Both the matched route and the path as sent count, so neither escaping nor a missing route skips the key.
 */
export function isApiRequest(request: FastifyRequest): boolean {
  return [request.routeOptions.url, routedPath(request.url)].some((path) => path === "/v1" || path?.startsWith("/v1/") === true);
}

/**
 * The key check: "Authorization: Bearer <PROVIDER_API_KEY>", one merchant with one key. Both sides are hashed before
 * the comparison, so every wrong key takes as long, whatever its length and however much of its start is right. The
 * key itself is never logged.
 */
export function apiKeyAuth(apiKey: string): (request: FastifyRequest) => Promise<void> {
  const expected = sha256(apiKey);
  return (request) =>
    Promise.resolve().then(() => {
      const header = request.headers.authorization;
      if (header === undefined || header === "") throw unauthorized("An API key is required: Authorization: Bearer <key>");
      const match = /^bearer ([^ ]+)$/i.exec(header);
      if (match?.[1] === undefined) throw unauthorized("The Authorization header must be: Bearer <key>");
      if (!timingSafeEqual(sha256(match[1]), expected)) {
        request.log.info({}, "Refused a request with a wrong API key");
        throw unauthorized("The API key is not valid");
      }
    });
}

/**
 * The tenant label of the request metrics: null for every request. The key stands for the one merchant, not for a
 * tenant, and a tenantId in a session's metadata is the caller's own word in a body, which never becomes a label.
 */
export function tenantOfRequest(): null {
  return null;
}
