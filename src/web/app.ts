import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { Clock } from "../usecases/ports.js";
import { apiKeyAuth, isApiRequest } from "./auth.js";
import type { UseCases } from "./context.js";
import { registerLoadShedding } from "./load-shedding.js";
import type { LoadLimits } from "./load-shedding.js";
import { frameworkErrorHandler, registerProblemHandlers } from "./problems.js";
import { registerApiRoutes } from "./routes/api.js";
import { registerCheckoutRoutes } from "./routes/checkout.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface WebDeps {
  logger: PinoLogger;
  useCases: UseCases;
  /** The one merchant's API key. */
  apiKey: string;
  /** Where browsers reach the payment pages, without a trailing slash. */
  publicBaseUrl: string;
  /** The use cases' clock; the payment page counts the time a session has left by it. */
  clock: Clock;
  health: HealthChecks;
  /** Records the request metrics; left out, the application records none (most tests). */
  metrics?: { attach(app: FastifyInstance): void };
  /** Traces the requests; optional like the metrics. */
  tracing?: { fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">; attach(app: FastifyInstance): void };
  /** When to refuse requests at the door. */
  load?: LoadLimits;
}

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every route registered, complete once the application is ready; the tests compare it with the contract. */
    registeredRoutes: RegisteredRoute[];
  }
  interface FastifyRequest {
    correlationId: string;
  }
}

// Letters, digits and a few separators: a client cannot smuggle anything odd into logs and headers.
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Builds the Fastify application without starting it; the tests drive it with app.inject. */
export function buildApp(deps: WebDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const app: FastifyInstance = Fastify({
    ...deps.tracing?.fastifyOptions,
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    bodyLimit: 16 * 1024,
    frameworkErrors: frameworkErrorHandler,
    // Strict input: no coercion ("100" is not an amount), no silent removal of unknown fields (they are a 400).
    ajv: { customOptions: { allErrors: true, removeAdditional: false, coerceTypes: false, useDefaults: false } },
  });

  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", registeredRoutes);
  app.addHook("onRoute", ({ method, url }) => {
    for (const one of [method].flat()) registeredRoutes.push({ method: one, url });
  });

  app.decorateRequest("correlationId", "");

  // Before every other hook: what they do belongs to the trace too.
  deps.tracing?.attach(app);

  // Correlation: keep the caller's X-Correlation-Id or make one, send it back and bind it to the request logger.
  app.addHook("onRequest", (request, reply, done) => {
    const sent = request.headers["x-correlation-id"];
    request.correlationId = typeof sent === "string" && CORRELATION_ID.test(sent) ? sent : randomUUID();
    reply.header("x-correlation-id", request.correlationId);
    request.log = reply.log = request.log.child({ correlationId: request.correlationId });
    done();
  });

  // Before the key check: a refusal has to cost less than what it protects.
  registerLoadShedding(app, deps.load);

  // The key guards all of /v1, a path without a route too (401 without the key, 404 with it). The body is read only
  // after this hook, so a stranger gets the 401 whatever it sends.
  const authenticate = apiKeyAuth(deps.apiKey);
  app.addHook("onRequest", async (request) => {
    if (isApiRequest(request)) await authenticate(request);
  });

  // Every answer: the browser must not guess a content type, and nothing here is worth caching.
  app.addHook("onSend", (_request, reply, payload, done) => {
    reply.header("x-content-type-options", "nosniff");
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    done(null, payload);
  });

  // One hook for every answer: the 401 of a missing key and the 404 of a path no route matches are counted too.
  deps.metrics?.attach(app);

  registerProblemHandlers(app);
  registerHealthRoutes(app, deps.health);
  registerApiRoutes(app, deps.useCases, deps.publicBaseUrl);
  registerCheckoutRoutes(app, deps.useCases, deps.clock);

  return app;
}
