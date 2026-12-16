import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CheckoutSession } from "../../domain/session.js";
import type { CheckoutOutcome } from "../../usecases/checkout-sessions.js";
import { NotFound, SessionNotOpen } from "../../usecases/errors.js";
import type { Clock } from "../../usecases/ports.js";
import { pageHeaders, renderCheckoutPage, renderFinalPage, renderNotFoundPage } from "../checkout-page.js";
import type { UseCases } from "../context.js";
import { schemas } from "../schemas.js";

type IdParams = { Params: { id: string } };

const html = (reply: FastifyReply, status: number, body: string, session?: CheckoutSession): FastifyReply =>
  reply.code(status).headers(pageHeaders(session)).type("text/html; charset=utf-8").send(body);

/** The page for an error the use case reports, or the error itself when it is no page's business. */
function errorPage(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof NotFound) return html(reply, 404, renderNotFoundPage());
  if (error instanceof SessionNotOpen) return html(reply, 409, renderFinalPage(error.session));
  throw error;
}

/**
 * The payment page, public as a real provider's is: whoever holds the link (an id of 144 random bits) may pay or
 * decline. These routes answer HTML, also for an unknown id (404) and a session that cannot change any more (409).
 */
export function registerCheckoutRoutes(app: FastifyInstance, useCases: UseCases, clock: Clock): void {
  // A context of its own: the form parser below belongs to these routes, and the JSON API still answers a form with 415.
  app.register((checkout, _options, done) => {
    // The buttons are forms without fields, which a browser still sends as urlencoded; nothing in them counts.
    checkout.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 }, (_request, _body, parsed) => {
      parsed(null, {});
    });

    checkout.get<IdParams>("/checkout/:id", { schema: schemas.page }, async (request, reply) => {
      try {
        const session = await useCases.getCheckoutSession.execute(request.params.id);
        return session.status === "open" ? html(reply, 200, renderCheckoutPage(session, clock.now()), session) : html(reply, 409, renderFinalPage(session));
      } catch (error) {
        return errorPage(reply, error);
      }
    });

    const press = (outcome: CheckoutOutcome) => async (request: FastifyRequest<IdParams>, reply: FastifyReply) => {
      try {
        const session = await useCases.completeCheckout.execute({ id: request.params.id, outcome });
        // 303: the browser follows with a GET to the shop, whatever the form's method was.
        const location = outcome === "completed" ? session.successUrl : session.cancelUrl;
        return reply.code(303).header("location", location).header("cache-control", "no-store").send();
      } catch (error) {
        return errorPage(reply, error);
      }
    };
    checkout.post<IdParams>("/checkout/:id/pay", { schema: schemas.page }, press("completed"));
    checkout.post<IdParams>("/checkout/:id/decline", { schema: schemas.page }, press("declined"));
    done();
  });
}
