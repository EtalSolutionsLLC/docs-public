# Portmason multi-SaaS foundation 0.4.0

Canonical shared source lives in this directory in the Portmason repository.
Products consume the versioned npm tarball; they do not maintain source copies.

Origins:
- ReviewNudge build 801: password/session implementation and independent
  session/workspace datastore methods.
- Current contracts: public users/tenants/tenant_memberships/sessions;
  server-side workspace selection; owner/member roles; tenant schema_name.
- Cookie names are namespaced by STACK.

Product integration:
- Inject a PostgreSQL pool, HTTP JSON helpers, application identity, and a
  transactional tenant-schema provisioner.
- Product tables and product data migrations remain product-owned.
- A product may embed sql/001_core.sql in a generated, immutable migration.
  The generator records the foundation version; edit this source and issue
  a new package/migration rather than editing an applied migration.
- Package assets are served by the shared request handler.
- Product API requests include X-Workspace-Id. This detects stale browser tabs
  after another tab changes the session's active workspace.
- Tenant queries use transaction-local search_path with no public fallback.
- Background work explicitly enters each active tenant context.

Included: signup, login/logout, password change, workspace creation/selection,
owner rename, session membership validation, request-origin validation,
database-backed attempt limits, account/workspace UI and schema contracts.

Not included in 0.1.0: email verification/recovery delivery, invitations,
membership administration/ownership transfer, MFA/passkeys, billing,
production abuse-policy parity, shared UI translations, automated integration
coverage, or migration of ReviewNudge itself to consume this package.

This is an initial development package, not a claim of production readiness.
Version shortcut: Alt+Shift+V.

## Setup policy — 0.1.1

Only email and password are required at signup.
An unnamed workspace defaults to “My workspace”; its owner can rename it later.
Display name and workspace name remain optional API inputs.
Signup confirmation is optional for compatibility with older clients.
Password changes retain confirmation.

## Provisioning contract — 0.1.2

Use a separate DB_DIRECT_URL pool for account/workspace provisioning.
If its hostname matches DB_HOST, use the resolved DB_PORT. Preserve a
different direct hostname and its port.

Create identity, workspace metadata, membership, product tables and grants
in one transaction on the provisioning connection.

The ordinary application role receives schema USAGE and table DML access,
without database CREATE or schema ownership.

## Shared passkeys and entry routing — 0.2.0

Promotes ReviewNudge build 801's browser conversion helper and uses its pinned
@simplewebauthn/server 13.3.2 dependency.

Passkeys belong to the email identity, not a workspace. Enrollment requires
an authenticated session and password confirmation. Registration challenges
are bound to that session; login challenges are bound to an HttpOnly browser
cookie. Verification requires the canonical origin, RP ID and user verification.
Successful challenges are consumed transactionally; credential counters are
updated under row locks. Listing/removal is scoped to the signed-in user.

Public passkeys/webauthn_challenges schema follows ReviewNudge's nullable
tenant relationship. The generated product migration copies the existing
session-table DML grants to the new account-security tables.

Root navigation:
- Active session: app or workspace selection.
- Account-hint or existing session cookie: login.
- Neither account cookie: setup.
- Analytics/consent/language cookies do not imply an account.
Cookies guide navigation only; server sessions and memberships authorize access.

The shared account layout optionally loads product-owned /product-story.html.
Product branding/copy remains in the product repository.
Setup still requires only email and password.
Invitations remain a separate pending promotion from ReviewNudge.

Browser enrollment, login, cancellation, replay rejection and cross-account
removal checks must be verified before production release.

## Product branding — 0.2.1

Products supply local logo, favicon, Apple touch icon, manifest and theme
metadata through createFoundation({ branding }).

The foundation validates the explicit fields, renders account-page head tags,
and displays the product logo with an accessible application-name alternative.
Products without a logo retain the application-name heading.

Artwork remains product-owned. The foundation contains no SignalScout assets.
No environment values or unrestricted settings are published.

## Complete account suite — 0.4.0

Every new Portmason application uses the complete shared foundation. Applications
consume the versioned package and all schema files listed in auth-suite.json;
they do not maintain separate authentication or email-sending implementations.
createFoundation enables the entire suite and rejects missing security migrations.

The suite includes password signup/signin/change/reset, passkeys, TOTP authenticator
enrollment and disablement, single-use recovery codes, email verification,
workspace invitations, and session listing/revocation. Password and passkey logins
both complete an enabled authenticator challenge before any application session
is issued. Enrollment, factor removal, password changes and recovery-code
replacement invalidate other sessions and older login proofs. A password-reset
email does not bypass an enabled authenticator.

Authenticator secrets are encrypted with AES-256-GCM and bound to STACK and user.
AUTHENTICATOR_ENCRYPTION_KEY is a stable 32-byte hexadecimal platform secret. For
local authoring, run the shared pm-auth-init from the project root before pm-setup;
it preserves the complete encrypted .env and never prints the key. Production
receives the same named value through platform-managed secrets. Do not regenerate
or discard a key while enrolled authenticators depend on it. Rotation requires a
separate, verified re-encryption migration.

Email is a shared Portmason function:

    import { sendEmail } from '@solutionsetal.com/multisaas-foundation/mail';

Invitations, verification and password recovery use this exact function. Apps provide
message content and an idempotency key. There is no product-local provider client.

Providers are tried in order for each email; one that rejects it or can't be reached
hands it to the next, so a revoked key or an exhausted free tier doesn't stop a
password reset:

    EMAIL_PROVIDERS=resend,mailgun,smtp2go

Supported: resend, sendgrid, mailgun, smtp2go, sparkpost, mailjet and brevo, each
configured with the emailer workload's variables (`RESEND_API_KEY`/`RESEND_FROM`,
`MAILGUN_API_KEY`/`MAILGUN_DOMAIN`/`MAILGUN_FROM`, `MAILJET_API_KEY`/
`MAILJET_SECRET_KEY`/`MAILJET_FROM`, `<PROVIDER>_API_KEY`/`<PROVIDER>_FROM` for the
rest; `EMAIL_FROM` is every provider's fallback From, plus `EMAIL_REPLY_TO` and
`EMAIL_TIMEOUT_MS`). A listed provider without its settings is skipped, and each
From domain must be verified with its provider. Without `EMAIL_PROVIDERS`, the
original `MESSAGE_TRANSPORT=bulkemailer` / `BULKEMAILER_*` contract still means a
single Resend provider. `OUTBOUND_EMAIL_ENABLED=false` turns sending off.

Beyond plain text, `sendEmail` takes optional `html`, `attachments` (`{ filename, content:
base64, contentType, contentId }`; a `contentId` makes an inline image for `cid:` references),
`headers` and `tags` (`{ name, value }`), plus a per-email `from`. A provider uses that `from`
only when it shares its configured From domain, otherwise its own From, so a backup still
sends. Brevo delivers inline images as plain attachments. The idempotency key is optional; a
successful result also reports the `provider` and the `from` it used. When every
provider fails, the account-email log lists each attempt as `provider:reason[:status]`. Provider acceptance
is recorded separately from inbox delivery; no delivery claim follows from HTTP
success. Provider bodies, bearer credentials, enrollment seeds, recovery codes,
and email-link tokens must never appear in application logs. Email tokens are
stored only as hashes; links carry tokens in URL fragments. Password-reset
requests return the same response for known and unknown email addresses, and do
not wait for an account-dependent provider round trip. An interrupted send can
require requesting another link; this release does not claim a durable mail queue.

The UI provides manual setup keys and an otpauth link; QR rendering is not needed
to enroll. Recovery codes are shown once and are never persisted in browser
storage. Existing unverified accounts retain access: verification is available
and exposed in Account security, rather than retroactively blocking accounts.

Validation: npm ci && npm test on Node 24. Security tests use an isolated
PostgreSQL-compatible PGlite database and never contact a product database or send
real email. Browser WebAuthn enrollment and real Bulkemailer inbox delivery remain
separate application acceptance checks.

## Shared logging — 0.6.0

Promoted from ReviewNudge (`src/pm-logger.js`, `src/failure-event-http.js`) so every
Node product logs the same way. Products import:

    import { createPmLogger } from '@solutionsetal.com/multisaas-foundation/logger';
    const logger = createPmLogger('my-app-web');
    logger.info('Listening', { port });
    logger.error('Request failed', { error, status: 500 });

Records are JSON lines (`LOG_FORMAT=text` for plain text) on stderr, and they are
appended to `${PM_LOG_DIR:-/var/log/portmason}/<component>.log` with rotation
(`PM_LOG_MAX_BYTES`, `PM_LOG_MAX_FILES`). Set `PM_LOG_TO_FILE=false` to disable the file.
Each record carries `STACK`, `PROJECT_ID` and `DEPLOYMENT_ID`. Without a component the
script name is `app`, and without `STACK` the service is `portmason`.

ERROR records, and records marked `operationalFailure: true`, are offered to the
failure-event reporter (`@solutionsetal.com/multisaas-foundation/failure-events`).
It posts an allowlisted envelope only when both `MONITORING_FAILURE_EVENT_HTTP_ENDPOINT`
(HTTPS) and `MONITORING_FAILURE_EVENT_HTTP_BEARER_TOKEN` are set. Client errors (4xx)
are not reported. Reporting is best-effort and never throws into the caller.

The logging modules have no dependencies beyond Node. ReviewNudge still carries
its local copies. Switching it to these exports is a separate change.

## Scheduled tasks — 0.7.1

`@solutionsetal.com/multisaas-foundation/scheduled-tasks` runs an app's scheduled work through
the queue Portmason provisions: RabbitMQ locally, Pub/Sub on GCP, Service Bus on Azure. Every
platform carries the same message, `{ kind: 'scheduled', task }`.

The app adds three Compose services:

- `queue`: RabbitMQ, labelled `solutions.etal.queue.delivery=immediate,scheduled`.
- `worker`: the app image running `startWorker({ tasks: { 'task-name': async () => … } })`,
  `depends_on` the queue. It answers `/livez` on `PORT`, takes Pub/Sub pushes on
  `PM_QUEUE_PUSH_PATH`, and consumes RabbitMQ or Service Bus.
- `scheduler`: the app image (with `supercronic` installed) running
  `node_modules/@solutionsetal.com/multisaas-foundation/src/scheduler-entrypoint.sh`, with one
  `SCHEDULE_<NAME>="<cron>|node node_modules/@solutionsetal.com/multisaas-foundation/src/scheduled-tasks.js publish <task>"`
  variable per task. On GCP, Portmason turns these into Cloud Scheduler jobs instead.

Locally, the worker and scheduler read `PM_QUEUE_URL` or `INBOUND_EVENT_STORAGE_URL`
(amqp://…@queue:5672), and `PM_QUEUE_NAME` or `INBOUND_EVENT_STORAGE_TOPIC`. On GCP and
Azure, Portmason injects `PM_QUEUE_*` itself. A task never runs twice at once in one worker. A failed task is retried up to five times, with
the wait doubling from 10 seconds (`PM_QUEUE_RETRY_DELAY_MS`) to at most ten minutes, on every
platform: RabbitMQ pauses before requeueing and moves it to `<queue>.dead` after five tries;
Portmason gives the Pub/Sub subscription the same backoff (`PM_QUEUE_MIN_RETRY_DELAY`,
`PM_QUEUE_MAX_RETRY_DELAY`); on Service Bus the worker re-sends it for later.

## Cloudflare origin guard — 0.17.0

Every app sits behind Cloudflare, which adds a secret `X-Origin-Verify` header to each request it
forwards (the app's header rule on its zone). On cloud runtimes, a request without a valid one
reached the app some other way (Cloud Run's `run.app` URL, Google's domain-mapping front end, an
Azure Container Apps URL, …), skipping Cloudflare's WAF, and is refused with 403.

```js
import { createOriginGuard } from '@solutionsetal.com/multisaas-foundation/origin-guard';
import { corpServicesFromEnv } from '@solutionsetal.com/multisaas-foundation/corp-services';

const guard = createOriginGuard({
  source: corpServicesFromEnv(process.env).originGuardSource(),  // the app's token hashes
  runtimeAdapterCode: process.env.RUNTIME_ADAPTER_CODE,           // *-local: skipped
  logger,                                                         // refusals logged with abuse: 'origin-bypass'
});
await guard.start();                  // before serving
if (await guard(req, res)) return;    // first thing for every request
```

- **No exceptions.** Health checks and uptime monitors come through Cloudflare like any visitor;
  platform probes must be TCP checks.
- **Rotating tokens, hashes only.** corp-worker rotates each app's token on a schedule. The guard
  holds only the sha256 hashes of the tokens its app must accept, fetched from corp-services at
  start, and reports the version it loaded. During a rotation it accepts the
  current and the next token; after it, only the new one. Needs the app's corp-services token with
  the `origin-guard` scope.
- **Fails closed.** Until its first fetch succeeds (corp-services unreachable at startup, the app not
  registered), every request is refused. A later failed fetch keeps the loaded hashes. A missing or
  blank header never matches.
- **Nothing between requests (0.17.7).** A web server only processes requests (on Cloud Run a
  container has CPU only while it does), so there is no refresh timer: a request that finds the
  hashes more than a minute old refreshes them first, requests arriving meanwhile wait for that one
  refresh, and a failed refresh isn't retried for a minute. `guard(req, res)` is async, and there is
  no `guard.stop()`.

0.17.0 replaces `ORIGIN_VERIFY_SECRET` and `secret` with fetched hashes (`source`), removes the
health-path exemption (`HEALTH_PATHS`), and renames `hasValidOriginSecret` to `hasValidOriginToken`.

## Payments — 0.17.1

`@solutionsetal.com/multisaas-foundation/payments` is card checkout and subscriptions through a
payment provider, the way `mail` goes through mail providers: apps use one provider-neutral
interface and never know which provider is behind it. Stripe is the first provider (hosted Checkout,
Stripe Billing, the customer portal and verified webhooks, over its REST API, no SDK).

```js
import { paymentSettingsFromEnv, paymentsFromEnv } from '@solutionsetal.com/multisaas-foundation/payments';
const { errors } = paymentSettingsFromEnv();   // add errors to the app's config check
const payments = paymentsFromEnv(process.env, { logger });   // screens through corp-services; null without a key
```

### One-time purchases

```js
const { prices } = await payments.catalogItem({ key: 'angry-pie', name: 'Angry Pie', description, imageBytes,
  tiers: [{ tier: 'first', cents: 1000, label: '#1' }, { tier: 'regular', cents: 500, label: '#2-9' }] });
const { url } = await payments.checkout({ priceId: prices.regular, successUrl, cancelUrl, metadata, reference: order.id });
const settled = await payments.settle(checkoutId);   // from the paid notification; fulfil only on 'captured'
const paid = await payments.payment(checkoutId);   // { paid, email, name, country, region, amountCents (before tax), taxCents, ... }
const notice = payments.notification(rawBody, req.headers);   // { checkoutId } | { expiredCheckoutId } | {} | null
const { expired } = await payments.expireCheckout(checkoutId); // close an unpaid checkout so it can't be paid
```

- `expireCheckout()` closes a checkout the buyer abandoned, so the app can release what it reserved:
  `expired` is true when it can no longer be paid, false when it was paid. A notification
  `{ expiredCheckoutId }` reports one that expired on its own.
- `price()` / `catalogItem()` keep one product per key (`<prefix>_<key>`) and one current price per
  tier; a new amount makes a new price and archives the old one. `catalogItem()`'s `imageBytes`
  picture is uploaded to Stripe, again only when it changes.
- `look` passes Checkout Studio fields (`branding_settings`, `automatic_tax`, ...) through. Sessions
  use `ui_mode: hosted_page`.

### Subscriptions

```js
const { url } = await payments.subscriptionCheckout({ plan: 'standard', accountId: tenant.id, checkoutId: checkout.id,
  customerId, email, successUrl, cancelUrl, expiresAt });   // saves the card; charges nothing
const settled = await payments.settleSubscription(checkoutId);   // screens, then subscribes; grant access only on 'active'
const portal = await payments.portal({ customerId, returnUrl, cancelSubscriptionId });   // { url }
const event = payments.event(rawBody, req.headers);   // neutral event, or null when unsigned
//   { type, accountId, checkoutId, plan, providerCustomerId, providerSubscriptionId, subscriptionStatus,
//     amountCents, currency, currentPeriodEndsAt, cancelAtPeriodEnd, canceledAt, ... }
await payments.cancelSubscriptionAtPeriodEnd(id); await payments.restoreSubscription(id); await payments.cancelSubscriptionNow(id);
const current = await payments.subscription(id);   // current state, as the same neutral event
const access = payments.subscriptionAccess({ status, createdAt, trialEndsAt, timeZone });
//   { state: 'trial' | 'trial-warning' | 'grace' | 'active' | 'restricted', canWrite, trialDaysRemaining, ... }
```

- `planPrice(plan)` checks the plan's price before every checkout: active, recurring, the configured
  currency and (when set) amount.
- The checkout, the subscription and every event carry `account_id`, `checkout_id` and `plan`
  metadata; events also read the older `tenant_id`, `checkout_request_id` and `pricing_tier`.
- Subscription checkouts are idempotent per `checkoutId`.

### Sanctions screening (always on)

Payments screen every buyer through corp-services (`CORP_SERVICES_URL`, `CORP_SERVICES_TOKEN`;
see the corp-services section). Without them, payment settings report an error.

The buyer only ever sees the provider's hosted page; the app asks for nothing. That page always
collects the buyer's name and billing address, and **nothing is charged until they are screened**:

- **One-time**: the card is only authorized. From the paid notification, `settle(checkoutId)`
  screens the billing details and captures only on `allow`. Fulfil only on `captured`.
- **Subscriptions**: the page saves the card (no charge; it shows a line saying what the
  subscription will charge, since card-saving pages show no price). `settleSubscription(checkoutId)`
  screens, then creates the subscription and charges its first payment only on `allow`. Grant
  access only on `active`. It is safe to call again: one subscription per checkout.

| Screening | `settle` | `settleSubscription` |
|---|---|---|
| `allow` | `captured` | `active` (or `payment_failed` if the first payment is declined or needs the bank's confirmation) |
| `review`, `unavailable` | `held`: no charge; settle again after the owner's review, or when screening is back | `held`: no subscription |
| `deny`, a blocked place | `released` (card hold dropped) | `refused` |
| `deny`, a list or wallet match | `held`: the funds may have to be blocked rather than returned; an owner decides with legal advice | `held` |
| review `confirmed` by the owner | `held` | `refused` |

The app's success page should say "processing" until settling answers. A buyer who fails screening
may briefly see a card hold that is then released. Promotion codes and Stripe's discounts aren't
offered on subscription pages. Renewals aren't re-screened yet. `buyerLocation(req.headers)` reads
Cloudflare's country headers, a hint only.

0.17.0 removed `PAYMENTS_BLOCK_SANCTIONED_REGIONS`, `PAYMENTS_SANCTIONED_REGIONS`,
`regionBlocked`, `regionSource` and `sanctionedRegionsFromDatabase`. 0.17.1 removes the
pre-checkout `buyer` (and `screeningError`): screening uses what the payment page collects.

## corp-services client — 0.17.2

`@solutionsetal.com/multisaas-foundation/corp-services` calls the corp API for every app.

```js
import { corpServicesFromEnv } from '@solutionsetal.com/multisaas-foundation/corp-services';
const corp = corpServicesFromEnv(process.env, { logger });   // CORP_SERVICES_URL, CORP_SERVICES_TOKEN
await corp.screen({ kind, ref, subject });   // never throws: failures are 'unavailable'
await corp.regions();                        // last good list kept up to 24 h, then throws
corp.reportAbuse({ ip, category, reason, site });   // background, batched, retried; never blocks
await corp.contactSignup({ email, product, locale, source });   // 0.18.2, contacts:signup scope; throws on failure
await corp.review.held();                    // a company's approver tool (review scope): its held screenings
await corp.review.decide(id, 'cleared', { by, note });
await corp.flush();                          // before shutting down
```

`CORP_SERVICES_URL` may list several corp-services instances, comma-separated (0.17.6), all serving
the same database, e.g. `https://corp-services.solutionsetal.com,https://corp-services-gcp.solutionsetal.com`.
Each call goes to the instance that last answered; a timeout, a network error, a 5xx or a 429 moves it
to the next (logged as "corp-services failed over", counted in `stats().failovers`). Any other answer
(a 4xx) is returned as it is, since every instance would give the same one. A call that times out on
one instance and is retried on the next may leave an extra screening record behind; only the answer
the app receives is used.

Abuse report categories: `rate-limit`, `probe`, `auth-abuse`, `spam`, `origin-bypass`, `other`. The
`ip` must be the trusted client address (Cloudflare's `CF-Connecting-IP` on a request that passed
the origin guard). Three reports for an address, from any apps, block it at Cloudflare permanently.

### Settings

| Setting | Default | |
|---|---|---|
| `PAYMENTS_PROVIDER` | `stripe` | |
| `PAYMENTS_MODE` | from the key | `test` or `live`; the key must match; `DEPLOY_ENV=prd` must be live |
| `PAYMENTS_SECRET_KEY`, `PAYMENTS_WEBHOOK_SECRET` | | no key: no payments |
| `PAYMENTS_WEBHOOK_TOLERANCE_SECONDS` | 300 | |
| `PAYMENTS_REQUEST_TIMEOUT_MS` | 20000 | |
| `PAYMENTS_API_VERSION` | account default | pins Stripe's API version |
| `PAYMENTS_PRODUCT_PREFIX` | `APP_SLUG` | one-time products' ids |
| `PAYMENTS_PRODUCT_ID` | | the subscription product |
| `PAYMENTS_CURRENCY` | `usd` | |
| `PAYMENTS_PORTAL_CONFIGURATION_ID` | | the customer portal's configuration |
| `PAYMENTS_CHECKOUT_HOURLY_LIMIT` | | checkouts an account may start per hour (the app enforces) |
| `PAYMENTS_PLANS` | | plan names, e.g. `founding,standard` |
| `PAYMENTS_PLAN_<NAME>_PRICE_ID` | | each plan's recurring price (required) |
| `PAYMENTS_PLAN_<NAME>_AMOUNT_CENTS` | | expected amount, checked against the price |
| `PAYMENTS_PLAN_<NAME>_LIMIT` | | most active subscribers on the plan (the app enforces) |
| `PAYMENTS_TRIAL_DAYS`, `PAYMENTS_TRIAL_WARNING_DAYS`, `PAYMENTS_TRIAL_GRACE_DAYS` | 0 | |
| `PAYMENTS_TRIAL_EXTRA_DAY_AFTER_HOUR` | | a trial started at or after this local hour gets a day more |
| `CORP_SERVICES_URL`, `CORP_SERVICES_TOKEN` | | required with a secret key: sanctions screening (the URL may be a comma-separated list of instances) |

`paymentsReadiness(settings)` says what's missing, without the secrets.

Providers are registered in `PAYMENT_PROVIDERS`, each as `{ create, keyMode, settingsErrors }`: how to
create it, which mode a key belongs to, and what's wrong with its settings. The module calls whichever
provider is configured and never branches on which one it is; a new provider is one more entry.

## Scheduled tasks — 0.19.0: workers sleep when the queue is empty

A worker runs only what arrives on its queue, keeps no timers of its own, and nothing runs while the
queue is empty. The pattern is the same everywhere; each platform supplies it its own way:

| Platform | Delivery | While the queue is empty | Work for later |
|---|---|---|---|
| GCP | Pub/Sub **pushes** each message to `PM_QUEUE_PUSH_PATH` (Portmason's default, `PM_QUEUE_DELIVERY_MODE=push`) | Cloud Run at 0 instances, request-based billing | Cloud Tasks (`PM_SCHEDULED_WORK_*`) publishes it to the topic when due |
| Azure | The worker pulls Service Bus | Container Apps at 0 replicas; a scale rule on the queue (managed identity) starts it | Service Bus scheduled messages |
| AWS | The worker pulls SQS | ECS at 0 tasks, scaled on queue depth (built when Portmason runs AWS containers) | SQS delay (up to 15 minutes) |
| Local | The worker pulls RabbitMQ | Running (costs nothing) | RabbitMQ holding queues |

A job's time limit is 540 s by default (`PM_TASK_TIME_LIMIT_SECONDS`), inside Pub/Sub push's
10-minute acknowledgement deadline, on every platform. Retries (doubling from 10 s), dead-lettering after
five tries and one process per job are as before. A pushed message answered 2xx is acknowledged; any
other answer has Pub/Sub retry it.

**One worker at a time per scheduled task.** More than one worker instance may run, so a scheduled
task takes a lease in the app's own database first (`sql/006_task_locks.sql`, `public.scheduled_task_locks`;
take it in the app's migration manifest as `foundation:multisaas:006_task_locks.sql`). The lease is taken,
renewed and released with single statements, so it works through a connection pooler. A scheduled message
for a task another worker holds is acknowledged and discarded ("Scheduled task already running; skipped");
the next schedule runs it. A worker that dies mid-job leaves its lease to run out after 90 s. Work messages
(`publishWork`) are never locked. `startWorker` therefore needs the app's database:

```js
await startWorker({ taskModule, logger, pool });   // pool: the app's pg Pool (anything with query())
```

## Scheduled tasks — 0.15.0

`@solutionsetal.com/multisaas-foundation/scheduled-tasks`: the scheduler publishes `{ kind: 'scheduled', task }`
and the worker runs it. **Every provider pulls with a short lease** (`PM_QUEUE_LEASE_SECONDS`, default 60),
renewed as a heartbeat while a job runs: RabbitMQ (local), Azure Service Bus, Google Pub/Sub (pull from
`PM_QUEUE_SUBSCRIPTION`), and AWS SQS (`PM_QUEUE_URL`,
`PM_QUEUE_REGION`, signed with Signature V4, no SDK). Providers share one interface in `QUEUE_PROVIDERS`
(`publish`, `receiver`, `attach`); the worker never branches on which one it is.

```js
await startWorker({ taskModule: new URL('./tasks.js', import.meta.url).pathname, logger });
// tasks.js: export const tasks = { 'db-backup': async (message, { progress }) => { ... } };
```

With `taskModule`, each job runs in its own process (`PM_TASK_TIME_LIMIT_SECONDS`, default 1800; a job
that stops beating or overruns is killed and handed back); `tasks` (functions) still run in-process.
`PM_WORKER_CONCURRENCY` (default 4) jobs run at once; a task already running isn't started twice;
failures are retried after a doubling pause and dead-lettered after 5 tries. Prefer `taskModule`: a job
that crashes, runs out of memory or hangs takes only itself down, while in-process a stuck task can't
be stopped and a crash stops every task. A job's process exits as soon as it reports, so a task flushes
what it buffers (`logger.flush()`, its database pool) before returning. `runnerOptions.observeTask`
(`{ started(task), finished(task, { outcome, seconds }) }`, 0.17.8) is called in the worker process for
every job: record task metrics there, not from the short-lived job processes.

## Invite-only signup — 0.17.9

`createFoundation({ signup: 'invite-only' })` is for internal tools (the corp-services owner console):
accounts come only from workspace invitations, and no one creates a workspace through the app. Signup
(`POST /api/auth/signup`) and workspace creation (`POST /api/workspaces`) answer 404, `/setup` and a
signed-out `/` go to `/login`, and the account pages drop their "Create an account" and "Create
another workspace" forms. Workspaces are created by the operator (a migration or an owner tool).
The default, `signup: 'open'`, is unchanged. The returned foundation reports its mode
(`foundation.signup`), so an app can refuse to start on an older package that would ignore the option.

## Signup terms and navigation paths — 0.17.11

`createFoundation({ signupTerms: [{ label: 'Terms', href: '/terms' }, ...] })` makes signup show
one required checkbox linking each policy, and refuses signup without it (`acceptTerms: true`).
Links must be same-site paths. `provisionTenant(client, tenant, context)` now receives a third
argument on every new workspace: `{ userId, termsAccepted, address }`. `userId` is the owner-to-be
(the membership is inserted after provisioning), `termsAccepted` is true only for a signup made
with `signupTerms`, and `address` is the request's remote address. Apps that record policy
acceptance do it there, in the same transaction.

`navigationPaths: ['/api/provider/callback', ...]` lists GET paths under `/api/` that browsers
reach by navigation (an OAuth provider's redirect back). They still need a session with a
workspace chosen, but skip the `X-Workspace-Id` check; the app must bind them to the workspace
itself (for example, through a state value stored with the tenant).

## Work messages and delayed delivery — 0.17.12

The queue also carries work with data: `publishWork(task, payload, { delayMs, id })` sends
`{ kind: 'work', task, id, publishedAt, payload, notBefore? }`, and the worker runs the same task
module's `tasks[task](message)` with it (`message.payload`). Unlike a scheduled tick, work for a task
that is already running still runs (each message is its own work), and no heartbeat is reported.
Retries, the lease, the time limit and dead-lettering are the same.

A message whose `notBefore` is still ahead is deferred, not run, and the deferral counts no
delivery attempt. Every lease has `defer(ms)`, and `publish` takes `{ delayMs }`:

| Provider | Delay |
| --- | --- |
| RabbitMQ | Holding queues `<queue>.hold.<n>s` (powers of two up to 65,536 s) that dead-letter into the queue; they delete themselves when unused |
| Service Bus | Scheduled messages (`ScheduledEnqueueTimeUtc`) |
| SQS | `DelaySeconds`, at most 15 minutes; longer delays are reached in steps |
| Pub/Sub | No delayed publish: the receiver holds the message, extending its ack deadline until it is due |

Service Bus now abandons a task on its last failed attempt, so the queue's `maxDeliveryCount`
dead-letters it like the other providers (it used to be dropped).

## Passkey names and reset-link account — 0.18.1 (0.18.0 was published without them)

Passkeys have names. A new passkey is named after its provider, taken from the AAGUID its
authenticator reports at registration ("Google Password Manager", "Apple Passwords", "Windows Hello",
"YubiKey 5 Series with NFC"); an unknown provider gives "Security key" (USB, NFC, Bluetooth) or
"Passkey". Owners rename them from Account security, with no password needed: `POST
/api/account/passkeys/rename` `{ credentialId, name }`, 1 to 64 characters. `GET /api/account/passkeys`
now returns `name`.

The provider names are a frozen snapshot, `src/passkey-providers.json`, of the community AAGUID list's
final version (Dec 2, 2026). That list is deprecated and returns an empty object from Jan 6, 2027, so
nothing fetches it at runtime; FIDO's Metadata Service is the source for a future refresh.

Schema: `sql/005_passkey_names.sql` adds `passkeys.name` (existing passkeys become "Passkey added
<date>") and `passkeys.aaguid`. It is additive and safe to re-run. Until an application has run it,
passkeys still register and list (with a date name) and renaming answers 503.

The password-reset page shows the account a link resets, in a read-only Account field, before
anything is typed (`POST /api/auth/password/check` `{ token }` returns its email). A second reset link
opened in the same tab reloads the page with the new link; before, the page kept the first link and
applied the new password to the first account.

## Contact sign-ups — 0.18.2

`corp.contactSignup({ email, product, locale, source })` records that someone asked for a product's
news, through corp-services (`POST /v1/contact-signups`) into the company-wide sign-up list. The app's
corp-services token needs the `contacts:signup` scope. It throws when it doesn't work, so the page can
say so. Unsubscribes are corp-services' public page (`/api/unsubscribe`), linked from every email.
