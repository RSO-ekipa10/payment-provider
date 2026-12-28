# Contract of the mock payment provider

This contract came first, and the code follows it. `openapi.yaml` (OpenAPI 3.1) describes every HTTP route, the webhook
the provider sends and the error format. This page is for whoever writes the **payments** service, the provider's only
caller.

| File | Holds |
|---|---|
| `openapi.yaml` | Every route (`/v1/...`, the payment page, the probes) and the webhook |
| this page | How to call the API, how to check a webhook, a worked test vector |

## What the provider does

A real provider's test mode, cut down to what Chance needs:

- **Deposit.** payments opens a *checkout session* and gets the `url` of its payment page. The buyer opens the
  page and presses **Pay** or **Decline**. The provider then sends `checkout.session.completed` or
  `checkout.session.declined`, or `checkout.session.expired` when nobody pressed anything in time.
- **Withdrawal.** payments sends a *payout*. After a short delay it is `paid`, or `failed` while the test mode
  declines payouts. The provider sends `payout.paid` or `payout.failed`.
- **Failure on demand.** After `PUT /v1/test-mode {"declinePayouts": true}` every payout that settles fails, which shows
  the saga compensating.

## Calling the API

| Rule | Detail |
|---|---|
| Authentication | `Authorization: Bearer <API key>` on every `/v1` call. One merchant, one key (Secret `payment-provider-env`, key `PROVIDER_API_KEY`). No key or a wrong one is `401` with `WWW-Authenticate: Bearer`, also on a `/v1` path that does not exist (with the right key that path is `404`). |
| Idempotency | `POST /v1/checkout-sessions` and `POST /v1/payouts` need an `Idempotency-Key` of 1 to 255 characters from `A-Z a-z 0-9 . _ : -`. The same key with the same body answers **`200`** with the object the first request made, as it is now; the same key with a different body is **`409`** `idempotency_key_reused`; no key or a malformed one is `400`. Take the id of the deposit or withdrawal as the key: a retry after a timeout then can never pay twice. A key lives as long as its session or payout. |
| Amounts | Whole cents from 1 to 1 000 000, in `EUR`. |
| Metadata | An optional map of text: up to 10 entries, keys and values of at most 200 characters. It comes back as it was sent and appears on the payment page. Put in it the ids that lead back to your own record (the deposit id, the tenant id), never anything secret, since the page shows it. |
| Return URLs | `successUrl` and `cancelUrl`: http or https, printable ASCII, no user name. Pay sends the browser to `successUrl`, Decline to `cancelUrl`, both with `303`, and neither URL is changed. **payments passes only its own fixed return URLs, never one that came from a user**: the provider redirects the buyer's browser there, so a URL from a request would make an open redirect. |
| Errors | `application/problem+json` (RFC 9457) with `type`, `title`, `status`, `detail`, `instance`, `code`, and for `400` also `errors: [{field, message}]`. Problems too: `413` for a JSON body over 16 KiB, `415` for a body without `Content-Type: application/json`, `400` for an id over 64 characters (on every route with an `{id}`, the payment page's three included: they answer a problem for it, not HTML) and `414` for a path segment over 100 characters. The payment page answers HTML only for an unknown id (`404`) and a session that is no longer open (`409`). |
| Timeouts | Every route answers within milliseconds: nothing slow happens while a request waits. Use a short timeout and retry with the same `Idempotency-Key`. |
| `503` | Always with `Retry-After`, and nothing has happened. `overloaded` (2 seconds): too many requests are in progress; any route but the probes, the payment page included. `capacity_exceeded` (60 seconds): the provider holds all the sessions (or payouts) it may and every one is still open, pending or less than an hour old. A real outage looks different: a refused connection, or a `503` from the gateway. |

### Session states

```
open --pay--> completed        open --decline--> declined        open --time runs out--> expired
```

The last three are final. `GET /v1/checkout-sessions/{id}` tells the state. A session past its `expiresAt` turns
`expired` the first time it is read or its page is opened, and within a minute at the latest (a sweep runs every
minute); its event is sent then. Only the buyer decides `completed` or `declined`.

### Payout states

```
pending --PAYOUT_DELAY_MS later--> paid       pending --PAYOUT_DELAY_MS later, test mode on--> failed (failureReason "declined")
```

The test mode counts at the moment the payout settles, not when it was created.

### Everything is in memory

A restart forgets sessions, payouts, idempotency keys and events, and the page of a forgotten session says it does not
exist. That is deliberate (a stand-in for an outside provider needs no database), and payments has to live with it:

- A deposit still `pending` after the session lifetime (`CHECKOUT_TTL_MINUTES`, 30 by default) is expired by payments
  itself; an `expired` event may never come.
- A payout that answers `404` on `GET /v1/payouts/{id}` after it was created is lost: handle it as a failed payout.
- The store is capped (10 000 sessions and 10 000 payouts by default). When it is full, the oldest *finished* one makes
  room, but never one that is less than an hour old; when there is none, the answer is `503 capacity_exceeded`. Read a
  payout back within that hour.

## Webhooks

The provider POSTs each event to its setting `WEBHOOK_URL` (by default
`http://payments:8080/v1/webhooks/payment-provider`). That path on payments takes no user token, so the signature is the
only proof of where a request came from.

### A thin body

```json
{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-01-01T00:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}
```

| Field | Meaning |
|---|---|
| `id` | The event id, `evt_` and 24 characters, the same in every attempt to deliver it. **Deduplicate by it.** |
| `type` | `checkout.session.completed`, `checkout.session.declined`, `checkout.session.expired`, `payout.paid` or `payout.failed` |
| `created` | When the event was made (ISO 8601, UTC) |
| `data.object` | `checkout_session` or `payout` |
| `data.id` | That session's or payout's id |

It tells what happened to which object and nothing else. Read the object back (`GET /v1/checkout-sessions/{id}` or
`GET /v1/payouts/{id}`) and act on the state **it** has, never on the event type alone: then a replayed or reordered
event changes nothing, and a forged one fails the signature check anyway. The `metadata` you sent is part of what you
read back.

### The signature

Header: `Provider-Signature: t=<unix seconds>,v1=<hex>`

1. `t` is the time of the attempt in whole seconds since 1970 (UTC); each retry carries a new one.
2. `v1` is the lower-case hex of `HMAC-SHA256(key = WEBHOOK_SECRET, message = "<t>.<raw body>")`: `t` in decimal
   digits, a full stop, then the body **exactly as it arrived** (its bytes, not something parsed and serialized again).
3. To verify: keep the raw body, take `t` and every `v1` from the header, compute the HMAC of `"<t>.<raw body>"` and
   compare it with each `v1` in constant time (`crypto.timingSafeEqual`); refuse when none matches. Refuse as well when
   `t` is more than 300 seconds away from now, so that a recorded request cannot be replayed later. Refuse with `400`
   or `401`, never with `2xx`.
4. A later header may hold several `v1` values (while a secret is rotated, both sign). One match is enough.

#### Worked test vector

Check your implementation against it before you talk to the provider. The secret is made up for this example.

| Input | Value |
|---|---|
| `WEBHOOK_SECRET` | `webhook-signing-example-secret` |
| `t` | `1767225600` (2026-01-01T00:00:00Z) |
| raw body (182 bytes, no newline at the end) | `{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-01-01T00:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}` |
| signed message | `1767225600.` and then the raw body |
| `v1` | `5571621af9b88abb4290b6bce6594f86ca46f6ce5140f5d346e4107b68a1a2c7` |
| header | `t=1767225600,v1=5571621af9b88abb4290b6bce6594f86ca46f6ce5140f5d346e4107b68a1a2c7` |

The same in a shell (the message goes in as it is, without a newline):

```bash
printf '%s' '1767225600.{"id":"evt_ZXhhbXBsZS1ldmVudC0wMDAx","type":"checkout.session.completed","created":"2026-01-01T00:00:00.000Z","data":{"object":"checkout_session","id":"cs_ZXhhbXBsZS1zZXNzaW9uLTAx"}}' \
  | openssl dgst -sha256 -hmac 'webhook-signing-example-secret' -hex
```

A receiver in TypeScript:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

/** True when one v1 of the header signs "<t>.<rawBody>" with the secret and t is at most `tolerance` seconds off. */
export function verifySignature(secret: string, header: string, rawBody: string, nowSeconds: number, tolerance = 300): boolean {
  const fields = header.split(",").map((field) => {
    const at = field.indexOf("=");
    return [field.slice(0, at), field.slice(at + 1)] as const;
  });
  const t = fields.find(([name]) => name === "t")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(t) || Math.abs(nowSeconds - Number(t)) > tolerance) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  return fields.some(([name, value]) => name === "v1" && /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(value, "hex"), expected));
}
```

### Delivery

| Rule | Detail |
|---|---|
| Success | Any `2xx`. Answer fast (the provider waits 5 seconds): store the event id first, do the work after. |
| Failure | Any other status, a network error or a timeout. Redirects are not followed and count as failures. |
| Retries | **8 attempts** at most. The longest wait after the first failure is 1 s and doubles each time: 1, 2, 4, 8, 16, 32 and 64 seconds. Each is shortened by up to half at random, so together they last 1 to 2 minutes. A `Retry-After` in your answer is not read. After the last failed attempt the event is **given up** with an error in the log and never sent again. |
| Order | The events of one session or payout arrive one after the other, in the order they were made. Events of different objects may arrive in any order. |
| At once | At most 5 events are posted at the same time (`WEBHOOK_CONCURRENCY`); the others wait for their turn. |
| Duplicates | Delivery is at least once: deduplicate by `id`, stored in the transaction of your change. |
| Lost events | A restart drops the events waiting for a retry. Settle pending deposits and withdrawals by reading the objects (`GET`), not by waiting for events alone. |
| Troubleshooting | `GET /v1/events/{id}` shows the event with `delivery: {status, attempts, lastStatus, lastError, lastAttemptAt, nextAttemptAt}`. |

## The payment page

`GET {url}` (the session's `url`) is public: no API key. It shows the amount, the metadata and two buttons, and loads
nothing from anywhere. A metadata key appears as a label (`depositId` as "Deposit ID"), and the page says how long the
session stays open ("Closes in 30 minutes"), never a clock time. The buttons are forms posting to
`/checkout/{id}/pay` and `/checkout/{id}/decline`, and the answer is a `303` to your `successUrl` or `cancelUrl`. A
session that is no longer open (completed, declined or expired) gets a page saying so, with status `409` and a link
back to you: the `successUrl` of a completed session, else the `cancelUrl`. `PUBLIC_BASE_URL` sets the host in `url`:
make it the address at which the buyer's browser reaches the provider (through the gateway, where only the `/checkout`
prefix is public).

## Settings

| Variable | Secret | Default | Meaning |
|---|---|---|---|
| `PROVIDER_API_KEY` | **yes** | none (`local` only: a local value) | The one merchant's API key, at least 16 characters |
| `WEBHOOK_SECRET` | **yes** | none (`local` only: a local value) | Signs the webhooks, at least 16 characters |
| `WEBHOOK_URL` | no | `http://payments:8080/v1/webhooks/payment-provider` | Where events are posted (http or https, without a query, user name or password) |
| `PUBLIC_BASE_URL` | no | none (`local` only: `http://localhost:<PORT>`) | Public address of the payment pages (the rules of `WEBHOOK_URL`) |
| `CHECKOUT_TTL_MINUTES` | no | `30` | How long a session stays open |
| `PAYOUT_DELAY_MS` | no | `2000` | How long a payout stays pending |

The service's README lists every setting.
