import type { FastifyInstance } from "fastify";
import type { NewSessionInput } from "../../domain/session.js";
import type { TestMode } from "../../usecases/ports.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";
import { eventView, sessionView } from "../views.js";

/** The merchant API. app.ts checks the API key for all of /v1 before any body is read. */
export function registerApiRoutes(app: FastifyInstance, useCases: UseCases, publicBaseUrl: string): void {
  app.post<{ Body: NewSessionInput }>("/v1/checkout-sessions", { schema: schemas.createSession }, async (request, reply) => {
    const { session, replayed } = await useCases.createCheckoutSession.execute({
      idempotencyKey: request.headers["idempotency-key"],
      input: request.body,
    });
    // A repeat answers 200: nothing new was made.
    return reply.code(replayed ? 200 : 201).send(sessionView(session, publicBaseUrl));
  });

  app.get<{ Params: { id: string } }>("/v1/checkout-sessions/:id", { schema: schemas.getSession }, async (request) =>
    sessionView(await useCases.getCheckoutSession.execute(request.params.id), publicBaseUrl),
  );

  app.get("/v1/test-mode", { schema: schemas.getTestMode }, () => useCases.getTestMode.execute());

  app.put<{ Body: TestMode }>("/v1/test-mode", { schema: schemas.setTestMode }, (request) => useCases.setTestMode.execute(request.body));

  app.get<{ Params: { id: string } }>("/v1/events/:id", { schema: schemas.getEvent }, async (request) =>
    eventView(await useCases.getEvent.execute(request.params.id)),
  );
}
