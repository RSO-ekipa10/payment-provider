import { ROOT_CONTEXT, context, propagation } from "@opentelemetry/api";

/** The `traceparent` of the work at hand, to be kept with what that work makes; null outside a trace. */
export function currentTraceparent(): string | null {
  const carrier: { traceparent?: string } = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

/** Runs `work` in the trace that `traceparent` names, and in none without one, whatever the trace of the caller is. */
export function inTraceOf<T>(traceparent: string | null, work: () => T): T {
  return context.with(traceparent === null ? ROOT_CONTEXT : propagation.extract(ROOT_CONTEXT, { traceparent }), work);
}
