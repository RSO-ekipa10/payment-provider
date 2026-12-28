# payment-provider

The mock payment provider of **Chance**: a small app that stands in for an external payment provider. The payments
service calls it with an API key and receives its signed webhooks, as it would with a real provider's test mode. It
lives outside Chance's services: its own repository, its own Helm release, its own state, and it knows nothing about
tenants, users or credits.

| What the payments service does | What the provider offers |
|---|---|
| Deposit: asks for a checkout session, sends the buyer to its page | `POST /v1/checkout-sessions`, the payment page `/checkout/{id}` with the buttons Pay and Decline |
| Withdrawal: sends the payout | `POST /v1/payouts`, paid or failed after a short delay |
| Learns the result | A signed, thin webhook (`checkout.session.completed`, `.declined`, `.expired`, `payout.paid`, `payout.failed`), then it reads the object through the API |
| Shows the saga compensating | `PUT /v1/test-mode {"declinePayouts": true}` makes payouts fail on purpose |

## API

[`contracts/openapi.yaml`](contracts/openapi.yaml) (OpenAPI 3.1) describes every route, the webhook and the error
format; [`contracts/README.md`](contracts/README.md) is the guide for the payments service: idempotency, the session
and payout states, the webhook signature with a worked test vector, and delivery and retries. The API is shaped like a
well-known provider's (checkout sessions, payouts, idempotency keys), so swapping in a real one changes the adapter in
payments, not its flows. In short:

- Every `/v1` call carries `Authorization: Bearer <PROVIDER_API_KEY>`: one merchant, one key, compared in constant
  time. Without it every `/v1` path answers `401`, one without a route too.
- `POST /v1/checkout-sessions` needs an `Idempotency-Key`. The same key with the same body answers `200` with the same
  session; with another body it is `409`.
- Amounts are whole cents (1 to 1 000 000) in `EUR`. Input is strict: no type is converted and an unknown field is a
  `400`. Errors are RFC 9457 `application/problem+json`.
- The payment page `/checkout/{id}` is public, as a real provider's is: whoever holds the link (an id of 144 random
  bits) can pay or decline that one session. Pay and Decline end an open session once and redirect with `303` to the
  merchant's success or cancel URL; a session that already ended shows a `409` page saying how, with a link back
  there. Metadata keys are shown as labels (`depositId` as "Deposit ID") and the time left in words ("Closes in 30
  minutes"): the page is rendered without the buyer's time zone. Every value on the page is escaped, it loads nothing
  from anywhere (`Content-Security-Policy: default-src 'none'`), and no log line holds a session's whole id.
- `POST /v1/payouts` needs an `Idempotency-Key` as well, and a `destination` (the receiving account, 1 to 200
  characters). The payout starts `pending` and settles `PAYOUT_DELAY_MS` later, once: `paid`, or `failed` with
  `failureReason: "declined"` when the test mode declines payouts at that moment. A repeated request never pays twice.
  `PUT /v1/test-mode` switches that mode for every payout still pending; `GET` reads it.
- `503 overloaded` with `Retry-After: 2`: `MAX_REQUESTS_IN_FLIGHT` requests are in progress, or the event loop lags more
  than `MAX_EVENT_LOOP_DELAY_MS`. Nothing has happened, so the caller repeats the request. A request counts from the
  moment its body has arrived, so a client that never sends one holds no place. The probes are never refused: a restart
  forgets everything, and a provider restarted for being busy only gets busier (`src/web/load-shedding.ts`).
- Every change of a session or payout that the merchant did not make itself becomes a thin webhook to `WEBHOOK_URL`,
  signed `Provider-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. A failed delivery is retried
  after up to 1 s, doubling each time, up to 8 attempts, then given up with an error in the log. Each wait is shortened
  by up to half at random, so events that failed together do not all come back at once. The events of one session or
  payout go out in order, and at most `WEBHOOK_CONCURRENCY` events are posted at the same time; a wait for a retry does
  not count. `GET /v1/events/{id}` shows an event and how its delivery is going.

## Configuration

Settings come from environment variables; the service refuses to start with a clear message when a required one is
missing or invalid, and never prints a value. In Kubernetes they come from the chart's ConfigMap.

The two secrets are files there (ADR-064). The chart mounts the Secret `payment-provider-env` read-only at
`/run/secrets/app` and points `SECRETS_DIR` to it; each file is a setting, its name the variable and its content the value
([`src/secret-files.ts`](src/secret-files.ts), the same in every Node service). So neither secret is in the environment of
the process, where a child process or a printed environment would show it. The files are read once, at start: the workflow
`cluster` of [`deployments`](https://github.com/RSO-ekipa10/deployments), which makes the Secret from the organization
secret `PAYMENT_PROVIDER_ENV`, restarts the Pod when a value has changed.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `SECRETS_DIR` | none | no | A directory whose files are settings, one per key. A file wins over a variable of the same name; a directory or file that cannot be read stops the start |
| `APP_ENV` | `production` | no | `local` lets the two secrets and `PUBLIC_BASE_URL` fall back to local values; every other value requires them |
| `PORT` | `8080` | no | HTTP port |
| `METRICS_PORT` | `9464` | no | Port of the listener that serves `GET /metrics` (1 to 65535); never the same as `PORT` (see "Metrics") |
| `LOG_LEVEL` | `info` | no | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Set here it stays; the chart leaves it to `runtime.json`, which can change it at any time |
| `RUNTIME_CONFIG_DIR` | none | no | The mounted directory of `runtime.json`; the chart sets it. Without it the log level stays that of the start |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | no | How often that file is read besides the watch (1000 to 3600000) |
| `SERVICE_VERSION` | `unknown` | no | The running version, in every log line (`version`), in the metric `service_info` and in the traces. The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | no | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP (no query, no user name or password). Without it none are sent (see "Traces") |
| `PROVIDER_API_KEY` | required (a local value when `local`) | **yes** | The one merchant's API key, at least 16 characters; the payments service sends it as its bearer token |
| `WEBHOOK_SECRET` | required (a local value when `local`) | **yes** | Signs the webhooks, at least 16 characters; the payments service checks the signature with the same value |
| `WEBHOOK_URL` | `http://payments:8080/v1/webhooks/payment-provider` | no | Where the events are posted (http or https, no query, no user name or password) |
| `WEBHOOK_CONCURRENCY` | `5` | no | Events posted at the same time (1 to 100). payments reads the object of each one back, from the 20 calls to the provider it allows itself at once, its users' included; so keep this well below |
| `PUBLIC_BASE_URL` | required (`http://localhost:<PORT>` when `local`) | no | Where the buyer's browser reaches the payment pages (through the gateway); every session's `url` starts with it. http or https, no query, no user name or password |
| `CHECKOUT_TTL_MINUTES` | `30` | no | How long a session stays open (1 to 1440) |
| `STORE_CAP` | `10000` | no | Sessions, and separately payouts, the in-memory store keeps at most (10 to 1 000 000) |
| `STORE_KEEP_MINUTES` | `60` | no | How old a finished session or payout must be before it gives up its place in a full store (0 to 1440) |
| `MAX_REQUESTS_IN_FLIGHT` | `100` | no | Requests in progress at the same time; one more is refused (1 to 10000) |
| `MAX_EVENT_LOOP_DELAY_MS` | `500` | no | The mean event-loop delay of the last second above which every request but a probe is refused (20 to 10000) |
| `PAYOUT_DELAY_MS` | `2000` | no | How long a payout stays pending before it settles (0 to 3 600 000) |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `local`) | no | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown") |

The API key, the webhook secret and the signatures are never logged, and a session appears in the logs only by the
first 6 characters of its id (the whole id opens its payment page). A request is logged without its query string and
with `:id` or `:hidden` for every part of its path that could be a session's id. As a second lock the logger redacts the
`Authorization` header and fields named like keys, secrets or signatures (`src/logger.ts`, tested).

**Changing the log level** needs no restart in the cluster, which would forget every session. `LOG_LEVEL` is a runtime key there (ADR-037): the chart
renders its value `runtime` into `runtime.json` of a ConfigMap of its own, and the service follows the mounted file
([`src/adapters/config/log-level-file.ts`](src/adapters/config/log-level-file.ts)). One line among the settings of payment-provider in
`apps/values.yaml` of [`deployments`](https://github.com/RSO-ekipa10/deployments) does it, about a minute after Argo CD has
seen it: `"runtime.LOG_LEVEL": debug`. A level that does not exist is refused by the chart, and in a file made by hand it
changes nothing and gets a warning.

## State is in memory

A team decision: the provider keeps its sessions, payouts, idempotency keys, events and the test mode in memory, behind
a port with an in-memory adapter (`src/adapters/memory`), because a stand-in for an outside provider needs no database.
What follows:

- **A restart forgets everything.** `GET` then answers `404` for a session or payout made before it, a payout still
  pending never settles, the test mode is off again, and the events still waiting for a retry are lost. The payments
  service expires its own pending deposits; `contracts/README.md` tells its authors so.
- **The store is bounded.** It keeps at most `STORE_CAP` sessions and, apart from them, as many payouts. A new one makes
  room by dropping the oldest finished one of its kind with its key and its events, if that one is older than
  `STORE_KEEP_MINUTES`; when there is none, the answer is `503 capacity_exceeded` with `Retry-After: 60`. A younger one
  stays, because the payments service may still ask how it ended, and a `404` would tell it that the payout was lost.
- **Nobody needs to look.** A session past its time turns `expired` when it is read or its page is opened, and a sweep
  every minute expires the ones nobody looks at, so their event goes out too.
- **One replica.** A second Pod would hold other sessions, so the chart allows exactly one, updated with `Recreate`.

## Metrics

The service counts and times its requests: rate, errors and duration of its HTTP API, in the Prometheus
text format. The names, the labels and the port are those of the platform's other Node services, so one dashboard reads
them all; they come from one module, [`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts)
(prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets (5 ms to 10 s) | `method`, `route`, `status_code`; no `tenant`, since each combination is 14 series and anybody can create a tenant |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- **Where.** `GET /metrics` on `METRICS_PORT` (9464), a listener of its own that answers `404` to every other path.
  The API port never serves `/metrics`, so the gateway cannot route to it. The listener starts before the API does
  and closes after it. Every service has the same default, so two of them started on one machine need different
  ports.
- **`route`** is the route's template (`/v1/checkout-sessions/:id`, `/checkout/:id/pay`), or `unmatched` for a path
  no route matches: its `404`, or the `401` of a `/v1` path asked without the key. The `400` of a URL that does not
  decode and the `414` of an id over 100 characters are `unmatched` too, with a duration of 0: Fastify answers them
  before it looks for a route. An id never becomes a label value, so the number of series stays bounded and a session's
  id, which opens its payment page, stays out of the metrics.
- **`tenant`** is always `none`. The key stands for the one merchant and no request carries a verified tenant; a
  `tenantId` in a session's metadata is the caller's own word and never a label.
- **Errors** are the `status_code` values from 400 up. The duration runs from the arrival of the request to the end
  of its answer, the key check included.
- **`499`** is a request whose client hung up before its answer was complete, with the time until then: payments gave
  up waiting, or somebody closed the payment page. What it asked for may still have happened.
- **In the chart** the port is the value `metrics.port`: rendered as `METRICS_PORT`, as the container port `metrics`
  and into the Pod annotations `prometheus.io/scrape: "true"`, `prometheus.io/port` and `prometheus.io/path: /metrics`,
  where Prometheus finds its target. The Service does not expose it, and rendering fails when it equals
  `service.port`. With `networkPolicy.enabled`, only the namespace `networkPolicy.metrics.namespace` (`monitoring`)
  reaches the port.

## Traces

A trace shows one request on its way through the services and where its time went. The provider takes part with
OpenTelemetry (ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the same in every Node
service of the platform.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `POST /v1/payouts` | each request, from its arrival to the end of its answer; `POST` alone when no route was found | `http.request.method`, `http.route`, `http.response.status_code` |
| `webhook payout.paid` | each try to deliver an event | `http.request.resend_count` from the second try on |
| `POST payments` | the HTTP request of that try | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |

- **Webhooks belong to the trace of the request that made the session or payout**, however much later they go out: the
  store keeps the `traceparent` of that request beside the idempotency key. So a deposit is one trace from payments' call
  to the webhook that ends it, minutes later and after any number of tries; the buyer's visit to the payment page in between
  is a trace of its own. Each try sends a `traceparent` header, with which payments goes on. The body and its signature
  stay as they are.
- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the requests.
  Without it nothing is sent and the SDK is not loaded, but payments' own `traceparent` still comes back to it with the
  webhook.
- **From the log to the trace.** Every line about a request, a payout that settles or a webhook has `trace_id` and `span_id`.
- **All are kept**, unless the caller's `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs neither a request nor a webhook anything: at most 2048 spans wait, a batch is given
  up after 5 s and the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over.
- **What is left out.** The API key, the webhook secret and signature, the path of `WEBHOOK_URL`, idempotency keys, session
  ids and anything else a caller wrote. A failed span has the status, or the code or class of the error, in `error.type`,
  never a message. `tests/tracing.test.ts` looks for all of these in what arrives at a receiver.
- **No span** for the probes, for `/metrics` and for the sweep.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. `networkPolicy.egress.traces` names the namespace and the port they may
  go to; the store may need a rule of its own that lets this namespace in.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service first answers `503` on `/health/ready` and keeps serving for
`SHUTDOWN_DELAY_MS`, so the load balancer stops sending requests; then it stops accepting connections, finishes the
requests in flight and closes the metrics listener. Only then does it stop the sweep, the payout timers and the
webhook sender: what runs finishes, payouts and retries that are still waiting are dropped and logged. Last it sends the
traces it still has. A second
signal changes nothing. A timer ends the process with exit code 1 when all that takes more than the delay plus 10
seconds. The sequence is in `src/shutdown.ts` and is tested with fake timers.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local PORT=8082 npm start
```

A local run takes the API key `provider-local-api-key` and signs with `provider-local-webhook-secret`; set
`WEBHOOK_URL` to where your payments service listens. Its metrics are at `http://localhost:9464/metrics`.
`compose.yaml` runs the provider in a container on port 8082 and posts to a payments service on the host at port 8083.
For example:

```bash
P=http://localhost:8082; AUTH='Authorization: Bearer provider-local-api-key'; JSON='Content-Type: application/json'
curl -s -X POST $P/v1/checkout-sessions -H "$AUTH" -H 'Idempotency-Key: try-1' -H "$JSON" \
  -d '{"amount":1250,"currency":"EUR","successUrl":"http://localhost:5173/done","cancelUrl":"http://localhost:5173/cancelled"}'
# Open the "url" of the answer and press Pay or Decline, then read the session again:
curl -s $P/v1/checkout-sessions/<id> -H "$AUTH"
# Payouts fail from now on, until the switch is set back to false:
curl -s -X PUT $P/v1/test-mode -H "$AUTH" -H "$JSON" -d '{"declinePayouts":true}'
curl -s -X POST $P/v1/payouts -H "$AUTH" -H 'Idempotency-Key: try-2' -H "$JSON" \
  -d '{"amount":5000,"currency":"EUR","destination":"acct-1"}'
```

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # every test; npm test -- --coverage for the coverage report (80 % gate)
```

Nothing needs Docker or the network: where HTTP is real, the test starts a receiver on a free localhost port.

| Where | What it shows |
|---|---|
| `tests/domain.test.ts` | The input rules, how sessions and payouts may change state, the fingerprint, the signature against the worked example of `contracts/README.md` |
| `tests/usecases/` | Idempotency (a repeat, another body, two requests at once), expiry when read and by the sweep, payouts settled once and by the test mode of that moment, the caps |
| `tests/web/` | Every status the API and the payment page give (`303`, `400`, `401`, `404`, `409`, `413`, `414`, `415`, `503`), the key check, the escaped page and its CSP, how each kind of request is counted |
| `tests/adapters/` | The store's caps per kind, the timers, the webhook sender with fake timers (backoff, give-up, order, stop) and over real HTTP (signature, no redirect, timeout), the metrics module with its listener on a free port, the tracing module against a small receiver of traces |
| `tests/contracts/` | `contracts/openapi.yaml` lists exactly the routes served, every answer in every state matches it, and its limits and those of `contracts/README.md` are the code's |
| `tests/flows.test.ts` | A deposit and a withdrawal as payments sees them, against the provider wired by `src/compose.ts`, and what a restart forgets |
| `tests/tracing.test.ts` | The traces of a payout and a deposit with every try of their webhooks, the `traceparent` payments gets back, and no key, secret, signature, address or id in any span |
| `tests/outages.test.ts` | The process itself (`src/main.ts`) while payments is slow, the store for the traces hangs, too much comes in or it is told to stop: the sweep, the limits, the drain, the last traces, and nothing left running |
| `tests/logging.test.ts` | A whole deposit and withdrawal leave no key, secret, signature, metadata or full session id in the log, yet the log tells what happened |
| `tests/chart.test.ts` | The chart's files: the metrics port with its scrape annotations and NetworkPolicy rule, the address of the traces, the image pulled by digest |

Two things are checked by their text only. `tests/web/metrics-wiring.test.ts` reads the metrics lines of `src/main.ts`,
which is outside the coverage. `tests/chart.test.ts` reads the chart: it lints and renders just as well
without the scrape annotations, the port name, the NetworkPolicy rule or the address of the traces, and nothing else would
notice that Prometheus has stopped scraping or that the traces go nowhere.

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Sessions, payouts, events, the signature function, the input rules and the idempotency fingerprint; no I/O | nothing outside the domain (the Node.js standard library for `crypto`) |
| `src/usecases` | One class per use case, the ports (interfaces) | the domain |
| `src/adapters` | The bounded in-memory store, the webhook sender (with its fetch port), the sweep and payout timers, the mounted file with the log level, the metrics and the tracing module, the ids and the clock | use cases and domain |
| `src/web` | Fastify routes, the API key check, the payment page, problem details | use cases and domain |
| `src/config.ts`, `src/compose.ts`, `src/main.ts` | Validated configuration; the composition root, which builds everything without starting it; the process start | everything |
| `src/shutdown.ts` | The shutdown sequence; its steps are passed in, so it is tested with fake timers | the logger port |
| `helm` | Chart with dev and prod values, a NetworkPolicy (on in prod) and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage and chart checks; a push to `main` also builds the image once
and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). A push to `main` also releases the version: the pipeline writes the commit and the image digest into the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings them into the namespace `prod`, runs
the smoke test and has a failed version taken back. The gateway routes only the prefix `/checkout`
to this service; the API is for the payments pods alone (the NetworkPolicy, on in prod, admits the gateway and
those pods to the HTTP port, and the monitoring namespace to the metrics port), and every API call needs the key. The same
policy lets the service itself connect only to payments, to the store of the traces and to DNS (`networkPolicy.egress`).

`PUBLIC_BASE_URL` in `helm/values-prod.yaml` is empty on purpose: the pipeline fills in `https://<public host>` from the
organization variable `PUBLIC_HOST`. A version without it stops at start with "PUBLIC_BASE_URL is required", so the Pod
restarts and the release rolls back, instead of handing out payment pages on localhost.

## Known limitations

- A restart forgets everything, and only one replica can run (see "State is in memory").
- One merchant with one key, euros only. No refunds, no card data and no 3-D Secure: paying is pressing a button.
- Whoever holds a payment page's link can pay or decline that session; the 144 random bits of its id are the only lock.
- Webhooks arrive at least once, in order only per session or payout; payments deduplicates by the event id.

## Implementation notes

What bit while building this, and where the code deals with it:

- **Fastify's Ajv converts types and drops unknown fields by default.** For amounts of money that is wrong (`"1250"`
  would pass as a number), so `src/web/app.ts` turns off `coerceTypes` and `removeAdditional`: both are a `400`.
- **Fastify parses `text/plain` itself.** Such a body reaches the schema as a string and fails as a `400`; a body type
  it has no parser for, such as `application/xml`, is the `415`.
- **Fastify decodes `%`-escapes before it routes** (`/%76%31/test-mode` reaches `/v1/test-mode`), so the key check
  looks at the matched route and the decoded path, never at the raw URL (`src/web/auth.ts`).
- **At `LOG_LEVEL=trace` Fastify logs the bytes of a request that Node cannot parse** (`err.rawPacket`), headers and all:
  the `err` serializer takes them out (`src/logger.ts`).
- **An id over 100 characters never reaches the schema**: the router answers `414` first (its `maxParamLength`).
  Fastify's own message repeats the URL, which holds the id, so the problem gets a fixed text (`src/web/problems.ts`).
- **Chrome checks the page's `form-action` on the redirect after the form, too**, so the CSP lists the origins of the
  session's return URLs as well, or the buyer would never get back to the shop (`src/web/checkout-page.ts`).
- **Node's fetch follows redirects unless told not to.** The webhook POST uses `redirect: "manual"`, so the signed body
  goes only to `WEBHOOK_URL` (`src/adapters/webhooks/fetch-post.ts`).
- **Two settlements of one payout must not both win.** The store replaces a payout only while it is still `pending`
  (a compare-and-set), so one payout sends one event (`src/adapters/memory/memory-store.ts`).
- **Fake timers and `stop()`**: call `stop()`, then advance the timers, then await it; awaiting first hangs the test,
  since the wait it is stuck in only ends when time moves.
