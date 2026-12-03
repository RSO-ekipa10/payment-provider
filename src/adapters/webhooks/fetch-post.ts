import type { PostFn } from "./webhook-sender.js";

/**
 * The real POST: Node's fetch with a hard time limit. A redirect is not followed but counts as a failed attempt, so the
 * signed body never goes anywhere the operator did not configure; the answer's body is thrown away.
 */
export const fetchPost: PostFn = async ({ url, headers, body, timeoutMs }) => {
  const response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  await response.body?.cancel();
  return { status: response.status };
};
