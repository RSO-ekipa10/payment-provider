import { describe, expect, it } from "vitest";
import { newSession } from "../../src/domain/session.js";
import { contentSecurityPolicy, escapeHtml, formatAmount, formatTimeLeft, metadataLabel, renderCheckoutPage } from "../../src/web/checkout-page.js";
import { CANCEL_URL, SUCCESS_URL, createHarness, sessionBody } from "../support/harness.js";

/** A harness with one open session; `page` is its path. */
async function withSession(fields: Record<string, unknown> = {}) {
  const h = await createHarness();
  const { id } = (await h.createSession("dep-1", sessionBody(fields))).json<{ id: string }>();
  const page = `/checkout/${id}`;
  const press = (button: "pay" | "decline", headers: Record<string, string> = {}, payload?: string) =>
    h.call({ method: "POST", url: `${page}/${button}`, headers, ...(payload === undefined ? {} : { payload }) });
  return { ...h, id, page, press, open: () => h.call({ method: "GET", url: page }) };
}

describe("GET /checkout/{id}", () => {
  it("shows the amount, the metadata under readable labels and two buttons that post beside the page", async () => {
    const { open, id } = await withSession({ amount: 1250, metadata: { depositId: "dep-1", tenantId: "tenant-1" } });

    const response = await open();

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain("<h1>Pay 12.50 EUR</h1>");
    expect(response.body).toContain("<dt>Deposit ID</dt><dd>dep-1</dd><dt>Tenant ID</dt><dd>tenant-1</dd>");
    expect(response.body).toContain(`<form method="post" action="${id}/pay">`);
    expect(response.body).toContain(`<form method="post" action="${id}/decline">`);
  });

  it("says how long the session stays open, counted by the provider's clock, and no clock time", async () => {
    const { open, clock } = await withSession();

    expect((await open()).body).toContain("Closes in 30 minutes.");
    clock.advanceMinutes(25);
    const { body } = await open();

    expect(body).toContain("Closes in 5 minutes.");
    expect(body).not.toMatch(/\d{2}:\d{2}/);
  });

  it("writes the time left in words and metadata keys as labels", () => {
    expect([59_999, 60_000, 89_999, 30 * 60_000 - 50, 119 * 60_000, 120 * 60_000, 1440 * 60_000 - 50].map(formatTimeLeft)).toEqual([
      "less than a minute",
      "1 minute",
      "1 minute",
      "30 minutes",
      "119 minutes",
      "2 hours",
      "24 hours",
    ]);
    expect(["depositId", "tenant_id", "withdrawal-id", "returnURL", "plain", "__proto__", "___"].map(metadataLabel)).toEqual([
      "Deposit ID",
      "Tenant ID",
      "Withdrawal ID",
      "Return URL",
      "Plain",
      "Proto",
      "___",
    ]);
  });

  it("escapes every value a caller chose", async () => {
    const { open } = await withSession({ metadata: { "<b>key</b>": `"><script>alert(1)</script>`, plain: "Tom & Jerry's" } });

    const { body } = await open();

    expect(body).not.toContain("<script>");
    expect(body).not.toContain("<b>key");
    expect(body).toContain("&lt;b&gt;key&lt;/b&gt;");
    expect(body).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(body).toContain("Tom &amp; Jerry&#39;s");
  });

  it("writes amounts with two decimals and escapes whatever it is given", () => {
    expect(formatAmount(1, "EUR")).toBe("0.01 EUR");
    expect(formatAmount(1_000_000, "EUR")).toBe("10000.00 EUR");
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
    const session = { ...newSession(sessionBody(), { id: "cs_<x>", now: new Date(), ttlMinutes: 1 }), currency: "<EUR>" as "EUR" };
    const html = renderCheckoutPage(session, new Date());
    expect(html).toContain("12.50 &lt;EUR&gt;");
    expect(html).toContain('action="cs_%3Cx%3E/pay"');
  });

  it("loads nothing from anywhere and sends the other protective headers", async () => {
    const { open } = await withSession();

    const { headers, body } = await open();

    expect(headers["content-security-policy"]).toMatch(/^default-src 'none'; style-src 'unsafe-inline'; form-action 'self' /);
    expect(headers["content-security-policy"]).toContain("base-uri 'none'; frame-ancestors 'none'");
    expect(headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    });
    expect(body).not.toMatch(/<script|<link|<img|src=|https?:\/\/(?!shop)/);
  });

  it("lets the forms go on to the shop: form-action names the origins of both return URLs", async () => {
    const { open } = await withSession({ successUrl: "https://shop.example.test/done", cancelUrl: "http://localhost:5173/cancelled" });

    const policy = String((await open()).headers["content-security-policy"]);

    expect(policy).toContain("form-action 'self' https://shop.example.test http://localhost:5173;");
  });

  it("puts an origin into the policy only when it is plain, so no caller can add a directive", () => {
    const session = newSession(sessionBody(), { id: "cs_1", now: new Date(), ttlMinutes: 1 });
    const twisted = { ...session, successUrl: "https://shop.example.test;script-src*/", cancelUrl: "https://xn--bcher-kva.example" };

    const policy = contentSecurityPolicy(twisted);

    expect(policy).not.toContain("script-src");
    expect(policy).toContain("form-action 'self' https://xn--bcher-kva.example;");
    expect(contentSecurityPolicy()).toContain("form-action 'self';");
  });

  it("answers 404 with a page for an id nobody knows", async () => {
    const h = await createHarness();

    const response = await h.call({ method: "GET", url: "/checkout/cs_000000000000000000000099" });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain("This payment does not exist.");
  });
});

describe("POST /checkout/{id}/pay and /decline", () => {
  it("pay: completes the session, queues its event and sends the browser on to the success URL with 303", async () => {
    const { press, id, getCheckoutSession, webhooks } = await withSessionAndUseCases();

    const response = await press("pay");

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(SUCCESS_URL);
    expect(response.headers["cache-control"]).toBe("no-store");
    await expect(getCheckoutSession(id)).resolves.toMatchObject({ status: "completed" });
    expect(webhooks.events).toEqual([expect.objectContaining({ type: "checkout.session.completed", data: { object: "checkout_session", id } })]);
  });

  it("decline: declines the session, queues its event and sends the browser on to the cancel URL with 303", async () => {
    const { press, id, getCheckoutSession, webhooks } = await withSessionAndUseCases();

    const response = await press("decline");

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(CANCEL_URL);
    await expect(getCheckoutSession(id)).resolves.toMatchObject({ status: "declined" });
    expect(webhooks.types()).toEqual(["checkout.session.declined"]);
  });

  it("takes the form as a browser sends it, urlencoded with or without fields, and ignores what is in it", async () => {
    const { press } = await withSession();

    const response = await press("pay", { "content-type": "application/x-www-form-urlencoded" }, "amount=1&status=declined");

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(SUCCESS_URL);
  });

  it("changes a session once: a second click and the other button get a 409 page saying what it is", async () => {
    const { press, open, webhooks } = await withSession();
    await press("pay");

    for (const button of ["pay", "decline"] as const) {
      const again = await press(button);
      expect(again.statusCode, button).toBe(409);
      expect(again.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(again.body).toContain("This payment is complete.");
      expect(again.body).toContain(`<a href="${SUCCESS_URL}">Return to the merchant</a>`);
    }
    expect((await open()).statusCode).toBe(409);
    expect(webhooks.types()).toEqual(["checkout.session.completed"]);
  });

  it("lets only one of two clicks at the same moment win", async () => {
    const { press } = await withSession();

    const answers = await Promise.all([press("pay"), press("decline")]);

    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([303, 409]);
  });

  it("shows a declined session as declined, with the way back to the merchant", async () => {
    const { press, open } = await withSession();
    await press("decline");

    const { statusCode, body } = await open();

    expect(statusCode).toBe(409);
    expect(body).toContain("This payment was declined.");
    expect(body).toContain(`<a href="${CANCEL_URL}">Return to the merchant</a>`);
  });

  it("shows a session past its time as expired, on the page and on both buttons, with one event, and does not pay it late", async () => {
    const { press, open, clock, webhooks } = await withSession();
    clock.advanceMinutes(30);

    for (const answer of [await open(), await press("pay"), await press("decline")]) {
      expect(answer.statusCode).toBe(409);
      expect(answer.body).toContain("This payment has expired.");
      expect(answer.body).toContain(`<a href="${CANCEL_URL}">Return to the merchant</a>`);
    }
    expect(webhooks.types()).toEqual(["checkout.session.expired"]);
  });

  it("still lets the buyer pay in the last minute", async () => {
    const { press, clock } = await withSession();
    clock.advanceMs(30 * 60_000 - 1);

    expect((await press("pay")).statusCode).toBe(303);
  });

  it("answers 404 with a page for an unknown id on both buttons, and 400 for an id over 64 characters", async () => {
    const h = await createHarness();
    for (const button of ["pay", "decline"]) {
      const response = await h.call({ method: "POST", url: `/checkout/cs_unknown/${button}` });
      expect(response.statusCode).toBe(404);
      expect(response.body).toContain("This payment does not exist.");
    }
    const long = await h.call({ method: "POST", url: `/checkout/${"a".repeat(65)}/pay` });
    expect(long.statusCode).toBe(400);
    expect(long.headers["content-type"]).toContain("application/problem+json");
  });

  it("is public: it needs no API key and is no API route", async () => {
    const { page, press } = await withSession();
    const h = await createHarness();

    expect((await press("pay", { authorization: "Bearer wrong" })).statusCode).toBe(303);
    expect((await h.call({ method: "GET", url: `/v1${page}` })).statusCode).toBe(401);
  });
});

/** withSession, plus a way to read the session through its use case. */
async function withSessionAndUseCases() {
  const h = await withSession();
  return { ...h, getCheckoutSession: (id: string) => h.useCases.getCheckoutSession.execute(id) };
}
