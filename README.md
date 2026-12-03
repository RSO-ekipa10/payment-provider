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

## Configuration

Settings come from environment variables; the service refuses to start with a clear message when a required one is
missing or invalid, and never prints a value.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `APP_ENV` | `production` | no | `local` relaxes the checks; every other value requires the settings |
| `PORT` | `8080` | no | HTTP port |
| `LOG_LEVEL` | `info` | no | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `local`) | no | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown") |

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service first answers `503` on `/health/ready` and keeps serving for
`SHUTDOWN_DELAY_MS`, so the load balancer stops sending requests; then it stops accepting connections and finishes the
requests in flight. A second signal changes nothing. A timer ends the process with exit code 1 when all that takes more
than the delay plus 10 seconds. The sequence is in `src/shutdown.ts` and is tested with fake timers.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local PORT=8082 npm start
```

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # every test; npm test -- --coverage for the coverage report (80 % gate)
```

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Sessions, payouts, events, the signature function, input rules; no I/O | nothing outside the domain (the Node.js standard library for `crypto`) |
| `src/usecases` | One class per use case, the ports (interfaces) | the domain |
| `src/adapters` | The ids and clock | use cases and domain |
| `src/web` | Fastify routes, API key check, the payment page, problem details | use cases and domain |
| `src/config.ts`, `src/main.ts` | Validated configuration; the composition root | everything |
| `src/shutdown.ts` | The shutdown sequence; its steps are passed in, so it is tested with fake timers | the logger port |
| `helm` | Chart with dev and prod values, a NetworkPolicy (off by default) and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage and chart checks; a push to `main` also builds the image once
and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The Helm deploy to the prod namespace, with its smoke
test and automatic rollback, is switched off for now (`deploy: false`).
