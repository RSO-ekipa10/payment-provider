import type { CheckoutSession, SessionStatus } from "../domain/session.js";

// The payment page: small HTML documents that load nothing from anywhere. Whatever a caller chose (metadata, amount,
// ids, URLs) is escaped on its way into the page.

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character);

/** 1234 cents in EUR as "12.34 EUR". */
export const formatAmount = (cents: number, currency: string): string => `${(cents / 100).toFixed(2)} ${currency}`;

/**
 * The time a session has left, as "30 minutes" or "less than a minute". Relative on purpose: the page is rendered
 * here without the buyer's time zone, so a clock time would be the server's.
 */
export function formatTimeLeft(ms: number): string {
  if (ms < 60_000) return "less than a minute";
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 120) return `${Math.floor(minutes / 60)} hours`;
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** A metadata key as a label: "depositId" and "deposit_id" both read "Deposit ID"; a key without words stays as it is. */
export function metadataLabel(key: string): string {
  const words = key
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter((word) => word !== "");
  if (words.length === 0) return key;
  const label = words.map((word) => (word.toLowerCase() === "id" ? "ID" : word)).join(" ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * A return URL's origin when it is nothing but scheme, host and port, else null. Only such a value may go into the
 * policy header: a host name could carry characters the header uses as separators.
 */
function plainOrigin(url: string): string | null {
  const origin = URL.canParse(url) ? new URL(url).origin : "";
  return /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(origin) ? origin : null;
}

/**
 * Nothing is loaded from anywhere and only the inline style applies; forms post to this site. On the page with the two
 * buttons, form-action also names the origins of the session's return URLs: the buttons answer with a redirect there,
 * and Chrome holds that redirect to form-action as well, so without them the buyer would never get back to the shop.
 */
export function contentSecurityPolicy(session?: CheckoutSession): string {
  const returns = session === undefined ? [] : [plainOrigin(session.successUrl), plainOrigin(session.cancelUrl)];
  const formAction = new Set(["'self'", ...returns.filter((origin) => origin !== null)]);
  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${[...formAction].join(" ")}; base-uri 'none'; frame-ancestors 'none'`;
}

/** The headers of every page. */
export const pageHeaders = (session?: CheckoutSession): Record<string, string> => ({
  "content-security-policy": contentSecurityPolicy(session),
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
});

const STYLE = [
  "body{margin:0;padding:2.5rem 1rem;font:16px/1.5 system-ui,sans-serif;background:#eef1f4;color:#18202b}",
  "main{max-width:25rem;margin:0 auto;padding:1.75rem;background:#fff;border-radius:.75rem;box-shadow:0 1px 4px #0002}",
  ".test{margin:0 0 1.25rem;padding:.4rem .75rem;background:#fdf2d0;border-radius:.4rem;font-size:.85rem}",
  "h1{margin:0 0 1rem;font-size:1.4rem}",
  "dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem .75rem;margin:0 0 1.25rem;font-size:.9rem}",
  "dt{color:#566273}dd{margin:0;overflow-wrap:anywhere}",
  "form{margin:0 0 .6rem}",
  "button{width:100%;padding:.75rem;font:inherit;border:1px solid #7d8899;border-radius:.4rem;background:#fff;cursor:pointer}",
  "button.pay{border-color:#17643a;background:#17643a;color:#fff}",
  ".small{margin:1.25rem 0 0;font-size:.8rem;color:#566273;overflow-wrap:anywhere}",
].join("\n");

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
<p class="test">Test mode: no real money changes hands.</p>
${content}
</main>
</body>
</html>
`;
}

/** An open session: what is paid, and the two buttons, as forms that post to ./pay and ./decline beside the page. */
export function renderCheckoutPage(session: CheckoutSession, now: Date): string {
  const amount = escapeHtml(formatAmount(session.amount, session.currency));
  const rows = Object.entries(session.metadata).map(([key, value]) => `<dt>${escapeHtml(metadataLabel(key))}</dt><dd>${escapeHtml(value)}</dd>`);
  const left = formatTimeLeft(session.expiresAt.getTime() - now.getTime());
  const path = escapeHtml(encodeURIComponent(session.id));
  return page(
    "Test payment",
    [
      `<h1>Pay ${amount}</h1>`,
      ...(rows.length > 0 ? [`<dl>${rows.join("")}</dl>`] : []),
      `<form method="post" action="${path}/pay"><button class="pay" type="submit">Pay ${amount}</button></form>`,
      `<form method="post" action="${path}/decline"><button type="submit">Decline</button></form>`,
      `<p class="small">Closes in ${left}. Payment ${escapeHtml(session.id)}</p>`,
    ].join("\n"),
  );
}

const ENDED: Readonly<Record<Exclude<SessionStatus, "open">, string>> = {
  completed: "This payment is complete.",
  declined: "This payment was declined.",
  expired: "This payment has expired.",
};

/** A session that cannot change any more: what became of it, and the way back to the merchant. */
export function renderFinalPage(session: CheckoutSession): string {
  const paid = session.status === "completed";
  const heading = session.status === "open" ? "This payment is closed." : ENDED[session.status];
  return page(
    "Payment closed",
    [
      `<h1>${escapeHtml(heading)}</h1>`,
      `<p><a href="${escapeHtml(paid ? session.successUrl : session.cancelUrl)}">Return to the merchant</a></p>`,
      `<p class="small">Payment ${escapeHtml(session.id)}</p>`,
    ].join("\n"),
  );
}

/** An id nobody knows; a restart of the provider may have forgotten it. */
export function renderNotFoundPage(): string {
  return page(
    "Payment not found",
    ["<h1>This payment does not exist.</h1>", '<p class="small">The link may be wrong, or the provider restarted and forgot the payment.</p>'].join("\n"),
  );
}
