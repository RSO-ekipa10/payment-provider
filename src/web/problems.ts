import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

// RFC 9457 problem details: every error answer of the service has this shape.
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** An error that already is an HTTP answer. */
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
}

export function problem(request: FastifyRequest, status: number, code: string, detail: string): Problem {
  return {
    type: `urn:chance:payment-provider:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    // The path only: a query string may hold anything the caller sent.
    instance: request.url.split("?")[0] ?? request.url,
    code,
  };
}

export function sendProblem(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => sendProblem(reply, problem(request, 404, "not_found", "No such resource")));

  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    if (error instanceof HttpError) {
      return sendProblem(reply, problem(request, error.status, error.code, error.message), error.headers);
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
