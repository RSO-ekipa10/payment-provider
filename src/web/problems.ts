import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// RFC 9457 problem details: every error answer of the service has this shape. The use-case errors become HTTP here
// and nowhere else.
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** An error that already is an HTTP answer: a missing or wrong API key. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: FieldError[];
}

const STATUS_OF: Record<UseCaseErrorKind, number> = { validation: 400, not_found: 404, conflict: 409, unavailable: 503 };

/** How long a client waits before it repeats a request the full store refused. */
export const CAPACITY_RETRY_AFTER_SECONDS = 60;

export function problem(request: FastifyRequest, status: number, code: string, detail: string, errors?: FieldError[]): Problem {
  return {
    type: `urn:chance:payment-provider:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    // The path only: a query string may hold anything the caller sent.
    instance: request.url.split("?")[0] ?? request.url,
    code,
    ...(errors === undefined ? {} : { errors }),
  };
}

export function sendProblem(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** The fields a failed JSON schema validation complains about, named as the caller sent them ("metadata.a"). */
function fieldErrors(error: FastifyError): FieldError[] {
  return (error.validation ?? []).map((issue) => {
    const { missingProperty, additionalProperty } = issue.params as { missingProperty?: string; additionalProperty?: string };
    const path = issue.instancePath.split("/").filter(Boolean);
    const field = [...path, missingProperty ?? additionalProperty].filter(Boolean).join(".");
    return { field: field || error.validationContext || "request", message: issue.message ?? "is invalid" };
  });
}

/**
 * What Fastify rejects before any route matches (a path parameter over the limit, a malformed URL) is a problem as
 * well, with a fixed text: Fastify's own message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status === 414) sendProblem(reply, problem(request, 414, "uri_too_long", "A path parameter is too long"));
  else if (status >= 400 && status < 500) sendProblem(reply, problem(request, status, "bad_request", "The request URL is invalid"));
  else sendProblem(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  // No hook runs for this answer, so nothing else would count it.
  request.server.recordFrameworkError?.(request, reply);
}

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => sendProblem(reply, problem(request, 404, "not_found", "No such resource")));

  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    if (error instanceof HttpError) {
      return sendProblem(reply, problem(request, error.status, error.code, error.message), error.headers);
    }
    if (error instanceof UseCaseError) {
      const headers: Record<string, string> = error.kind === "unavailable" ? { "retry-after": String(CAPACITY_RETRY_AFTER_SECONDS) } : {};
      const fields = error.fields.length > 0 ? [...error.fields] : undefined;
      return sendProblem(reply, problem(request, STATUS_OF[error.kind], error.code, error.message, fields), headers);
    }
    if ("validation" in error && error.validation) {
      const errors = fieldErrors(error);
      const detail = `The request is invalid: ${errors.map(({ field, message }) => `${field} ${message}`).join("; ")}`;
      return sendProblem(reply, problem(request, 400, "validation_failed", detail, errors));
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return sendProblem(reply, problem(request, status, "bad_request", error.message));
    }
    // The cause goes to the log only; the caller never sees internals.
    request.log.error({ err: error }, "Unhandled error");
    return sendProblem(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  });
}
