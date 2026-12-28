# Remaining work after publishing multisaas-foundation 0.15.0

Goal: ReviewNudge and Cow Pie on 0.15.0 with no payments code that breaks the dependency-injection
rules (no provider-named functions or settings, no branching on which provider is loaded), and every
worker on the pull-with-a-short-lease queue standard. Dev first, then production.

## Portmason (queue leases)

- Local: set a RabbitMQ consumer-timeout policy on each app's task queue at least the task time limit
  (`rabbitmqctl set_policy task-timeout '^scheduled-tasks$' '{"consumer-timeout":1900000}' --apply-to queues`);
  tested: RabbitMQ 4.1 enforces the per-queue form (not the per-consumer one).
- Azure: check the Service Bus queue in `share/azure` has lockDuration PT1M and maxDeliveryCount 5.
- Google: pm-deploy-gcp still creates push subscriptions; replace them with a pull subscription per
  worker (dead-letter topic, 5 attempts), inject `PM_QUEUE_SUBSCRIPTION`, and run the worker always-on
  (min 1 instance). Until then Google workers on 0.15.0 receive nothing.
- AWS: done for the queue (pm-provision-aws, pm-deploy-aws).

## Cow Pie

1. `npm install @solutionsetal.com/multisaas-foundation@^0.15.0`.
2. `src/config.js`: replace the payments parsing (the `paymentsProvider === 'stripe'` key check) with
   `paymentSettingsFromEnv(process.env)`; add its errors to the config errors.
3. `src/server.js`: `createPayments({ ...settings, productPrefix: 'cowpie', regionSource: sanctionedRegionsFromDatabase(catalogPool) })`;
   pass `buyer: buyerLocation(req.headers)` into card checkout; remove `SANCTIONED_COUNTRIES`,
   `fromSanctionedCountry` and the `sanctionedCountries` config (the foundation blocks at checkout;
   a `region_blocked` error becomes the existing 403 refusal).
4. card-orders.js already uses the neutral interface (catalogItem, checkout, payment, refund).
5. Tests: config test expectations; sanctions test for checkout refusals.

## ReviewNudge

1. Migration: tenants `stripe_customer_id` → `payment_customer_ref`, `stripe_subscription_id` →
   `payment_subscription_ref`, `subscription_provider` → `payment_provider`; checkout requests
   `stripe_session_id` → `provider_session_id`, `stripe_session_url` → `provider_session_url`,
   `stripe_price_id` → `provider_price_id`, `stripe_mode` → `payment_mode`. Update datastore, auth.js,
   db/workbench queries.
2. Replace `src/stripe-billing.js` and `src/payments.js` with the foundation: `paymentSettingsFromEnv`
   (settings already renamed in the dev `.env`), `subscriptionCheckout`, `planPrice`, `checkoutSession`,
   `invoice`, `portal`, `subscription`, `cancelSubscriptionAtPeriodEnd`, `cancelSubscriptionNow`,
   `restoreSubscription`, `event` (events carry `accountId` = tenant, `plan`, `checkoutId`).
3. `src/billing.js`: `billingAccess` on `payments.subscriptionAccess` (trialExtraDayAfterHour 12 is in
   the settings); configuredPrice from `settings.plans`.
4. Remove App Store subscriptions (not live; Stripe is the only checkout): `src/mobile-subscriptions.js`,
   its routes and the `app-store` branches in server.js and billing.js, the App Store settings, the
   `@apple/app-store-server-library` dependency, and the `mobile_subscriptions` table if empty. Keep
   APNs push notifications (not payments).
5. Config: drop `config.billing` fields now in the foundation settings; `PAYMENTS_MODE` / key checks
   come from the provider.

## Sweep

```sh
grep -rnE "stripe|app-store|=== 'stripe'|provider ===" src/   # in each app: only data values may remain
```

Then run each in dev: a Cow Pie card purchase (test card), a ReviewNudge web subscription, a refused
checkout from a sanctioned country (CF-IPCountry header), and a worker run of each queue task.

## ReviewNudge config mapping (src/config.js, config.billing → foundation settings)

| config.billing field | was | now (paymentSettingsFromEnv) |
|---|---|---|
| provider, mode, secretKey, webhookSecret, webhookToleranceSeconds, portalConfigurationId | PAYMENTS_* | same names, `settings.*` |
| foundingPriceId / standardPriceId | PAYMENTS_PRICE_*_MONTHLY | `settings.plans.founding.priceId` / `.standard.priceId` |
| foundingAmountCents / standardAmountCents / foundingLimit | FOUNDING_AMOUNT_CENTS, STANDARD_AMOUNT_CENTS, FOUNDING_CUSTOMER_LIMIT | `settings.plans.<plan>.amountCents` / `.limit` |
| currency, productCode, requestTimeoutMs | BILLING_* | `settings.currency`, `settings.productId`, `settings.requestTimeoutMs` |
| trialDays / warningDays / graceDays | TRIAL_* | `settings.trialDays` / `trialWarningDays` / `trialGraceDays` (+ `trialExtraDayAfterHour`=12) |
| abuse.billingCheckoutHourlyLimit | BILLING_CHECKOUT_HOURLY_LIMIT | `settings.checkoutHourlyLimit` |

The dev `.env` already uses the new names (old ones removed), so ReviewNudge dev won't start until
config.js reads them. Keep TRIAL_*_SEND_LIMIT and TRIAL_CUSTOMER_LIMIT (send limits, not payments).
Event fields: tenantId → accountId, checkoutRequestId → checkoutId, pricingTier → plan (events also
read the old Stripe metadata names, so existing test-mode subscriptions still map).

## ReviewNudge reference map (generated 2026-11-27)

Every payments reference to change, by file and line (`grep -n`). Excludes src/*.txt and *.csv dumps.

### `stripe`
```
src/config.js:135:  const paymentsProvider = choice('PAYMENTS_PROVIDER', ['stripe'], { optional: true });
src/auth.js:110:    stripe_customer_id: session.stripe_customer_id,
src/auth.js:111:    stripe_subscription_id: session.stripe_subscription_id,
src/datastore/postgres.js:497:             t.stripe_customer_id, t.stripe_subscription_id,
src/datastore/postgres.js:518:             t.stripe_customer_id, t.stripe_subscription_id,
src/datastore/postgres.js:551:             t.stripe_customer_id, t.stripe_subscription_id,
src/datastore/postgres.js:713:             t.stripe_customer_id, t.stripe_subscription_id,
src/datastore/postgres.js:1418:           expires_at, stripe_mode, stripe_price_id, provider_idempotency_key, request_payload_hash,
src/datastore/postgres.js:1447:      WHERE tenant_id = $1 AND stripe_session_id = $2
src/datastore/postgres.js:1458:        AND stripe_session_id IS NOT NULL
src/datastore/postgres.js:1524:          'SELECT * FROM public.checkout_requests WHERE stripe_session_id = $1 FOR UPDATE',
src/datastore/postgres.js:1546:          'SELECT id FROM public.tenants WHERE stripe_subscription_id = $1 LIMIT 1',
src/datastore/postgres.js:1552:          'SELECT id FROM public.tenants WHERE stripe_customer_id = $1 LIMIT 1',
src/datastore/postgres.js:1584:          SET stripe_session_id = $2, stripe_session_url = $3, updated_at = now()
src/datastore/postgres.js:1600:          SET stripe_customer_id = COALESCE($2, stripe_customer_id),
src/datastore/postgres.js:1601:              stripe_subscription_id = COALESCE($3, stripe_subscription_id),
src/datastore/postgres.js:1629:              stripe_customer_id = COALESCE($6, stripe_customer_id),
src/datastore/postgres.js:1630:              stripe_subscription_id = COALESCE($7, stripe_subscription_id),
src/datastore/postgres.js:1663:              stripe_customer_id = COALESCE($4, stripe_customer_id),
src/datastore/postgres.js:1664:              stripe_subscription_id = COALESCE($5, stripe_subscription_id),
src/datastore/postgres.js:1687:              stripe_customer_id = COALESCE($4, stripe_customer_id),
src/datastore/postgres.js:1688:              stripe_subscription_id = COALESCE($5, stripe_subscription_id),
src/datastore/postgres.js:2951:             t.pricing_tier, t.monthly_amount_cents, t.billing_currency, t.stripe_customer_id,
src/datastore/postgres.js:2952:             t.stripe_subscription_id, t.founding_eligibility_lost_at, t.trust_state,
src/datastore/migrations.js:60:          AND column_name = 'stripe_price_id'
src/datastore/migrations.js:61:      ) AS has_stripe_price
src/billing-reconciliation.js:111:    providerSessionId: checkout.stripe_session_id,
src/billing-reconciliation.js:132:  if (String(session?.id || '') !== String(checkout.stripe_session_id || '')) {
src/billing-reconciliation.js:169:    id: `stripe.checkout.reconcile.invoice.${invoice.id}`,
src/billing-reconciliation.js:184:    id: `stripe.checkout.reconcile.subscription.${subscription.id}`,
src/billing-reconciliation.js:216:  if (providerSessionId && String(checkout.stripe_session_id) !== String(providerSessionId)) {
src/billing-reconciliation.js:220:  if (!checkout.stripe_session_id) return { kind: 'checkout', status: 'missing-session', rescheduled: fals
src/billing-reconciliation.js:225:    session = await retrieveCheckout(config, { sessionId: checkout.stripe_session_id });
src/billing-reconciliation.js:239:      id: `stripe.checkout.reconcile.expired.${session.id}`,
src/billing-reconciliation.js:251:    id: `stripe.checkout.reconcile.complete.${session.id}`,
src/billing-reconciliation.js:340:        providerSessionId: checkout.stripe_session_id,
src/payments.js:2:  cancelSubscription as cancelStripeSubscription,
src/payments.js:3:  createCheckoutSession as createStripeCheckoutSession,
src/payments.js:4:  createPortalSession as createStripePortalSession,
src/payments.js:5:  normalizeStripeEvent,
src/payments.js:6:  normalizeStripeSubscription,
src/payments.js:7:  retrieveCheckoutSession as retrieveStripeCheckoutSession,
src/payments.js:8:  retrieveInvoice as retrieveStripeInvoice,
src/payments.js:9:  retrieveSubscription as retrieveStripeSubscription,
src/payments.js:10:  restoreSubscription as restoreStripeSubscription,
src/payments.js:11:  scheduleSubscriptionCancellation as scheduleStripeSubscriptionCancellation,
src/payments.js:12:  stripeConfigured,
src/payments.js:13:  validateStripeCheckoutPrice,
src/payments.js:14:  verifyStripeWebhook
src/payments.js:15:} from './stripe-billing.js';
src/payments.js:18:  stripe: Object.freeze({
src/payments.js:19:    configured: stripeConfigured,
src/payments.js:20:    createCheckoutSession: createStripeCheckoutSession,
src/payments.js:21:    validateCheckoutPrice: validateStripeCheckoutPrice,
src/payments.js:22:    createPortalSession: createStripePortalSession,
src/payments.js:23:    retrieveCheckoutSession: retrieveStripeCheckoutSession,
src/payments.js:24:    retrieveInvoice: retrieveStripeInvoice,
src/payments.js:25:    cancelSubscription: cancelStripeSubscription,
src/payments.js:26:    retrieveSubscription: retrieveStripeSubscription,
src/payments.js:27:    restoreSubscription: restoreStripeSubscription,
src/payments.js:28:    scheduleSubscriptionCancellation: scheduleStripeSubscriptionCancellation,
src/payments.js:29:    normalizeSubscription: normalizeStripeSubscription,
src/payments.js:30:    normalizeEvent: normalizeStripeEvent,
src/payments.js:32:      return verifyStripeWebhook(
src/payments.js:34:        headers['stripe-signature'],
src/payments.js:39:    customerId(tenant) { return tenant?.stripe_customer_id || null; },
src/payments.js:40:    subscriptionId(tenant) { return tenant?.stripe_subscription_id || null; }
src/stripe-billing.js:3:export const STRIPE_API_VERSION = '2026-06-24.dahlia';
src/stripe-billing.js:4:const DEFAULT_API_BASE_URL = 'https://api.stripe.com';
src/stripe-billing.js:27:export function stripeConfigured(config) {
src/stripe-billing.js:29:  return billing.provider === 'stripe'
src/stripe-billing.js:33:export async function stripeRequest(config, path, { method = 'POST', body, idempotencyKey } = {}) {
src/stripe-billing.js:43:      'Stripe-Version': STRIPE_API_VERSION,
src/stripe-billing.js:76:export async function validateStripeCheckoutPrice(config, checkout) {
src/stripe-billing.js:77:  const priceId = String(checkout?.stripe_price_id || priceIdForTier(config, checkout?.pricing_tier) || '').trim();
src/stripe-billing.js:78:  if (!priceId) throw checkoutPriceError('Stripe Price is not configured');
src/stripe-billing.js:80:  const price = await stripeRequest(config, `/v1/prices/${encodeURIComponent(priceId)}`, { method: 'GET' });
src/stripe-billing.js:85:  if (price.active !== true) throw checkoutPriceError('Stripe Price is inactive');
src/stripe-billing.js:86:  if (price.type !== 'recurring' || !price.recurring) throw checkoutPriceError('Stripe Price is not recurring');
src/stripe-billing.js:87:  if (amountCents === null || amountCents <= 0) throw checkoutPriceError('Stripe Price does not have a fixed positi
src/stripe-billing.js:88:  if (currency !== expectedCurrency) throw checkoutPriceError('Stripe Price currency does not match ReviewNudge');
src/stripe-billing.js:89:  if (amountCents !== Number(checkout.amount_cents)) throw checkoutPriceError('Stripe Price amount does not match R
src/stripe-billing.js:90:  if (currency === 'usd' && amountCents < 50) throw checkoutPriceError('Stripe Price is below the minimum USD card 
src/stripe-billing.js:104:  return stripeRequest(config, '/v1/checkout/sessions', {
src/stripe-billing.js:109:      customer: tenant.stripe_customer_id || undefined,
src/stripe-billing.js:110:      customer_email: tenant.stripe_customer_id ? undefined : user.email,
src/stripe-billing.js:114:      line_items: [{ price: checkout.stripe_price_id || priceIdForTier(config, checkout.pricing_tier), quantity: 1
src/stripe-billing.js:129:  return stripeRequest(
src/stripe-billing.js:138:  return stripeRequest(config, `/v1/invoices/${encodeURIComponent(invoiceId)}`, { method: 'GET' });
src/stripe-billing.js:159:  return stripeRequest(config, '/v1/billing_portal/sessions', {
src/stripe-billing.js:171:  return stripeRequest(config, `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
src/stripe-billing.js:178:  return stripeRequest(config, `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
src/stripe-billing.js:187:  return stripeRequest(config, `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
src/stripe-billing.js:194:  return stripeRequest(config, `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
src/stripe-billing.js:205:export function verifyStripeWebhook(rawBody, signatureHeader, secret, toleranceSeconds = 300, now = Date.now()) {
src/stripe-billing.js:219:export function normalizeStripeEvent(event) {
src/stripe-billing.js:232:    provider: 'stripe',
src/stripe-billing.js:258:export function normalizeStripeSubscription(subscription, { tenantId = null } = {}) {
src/stripe-billing.js:266:  return normalizeStripeEvent({
src/stripe-billing.js:267:    id: `stripe.subscription.sync.${subscription?.id || 'unknown'}.${updated}`,
src/server.js:1235:          : config.billing.provider || 'stripe';
src/server.js:2167:            headerAllowlist: ['stripe-signature'],
db/workbench/queries/03-checkout-requests.sql:14:  cr.stripe_price_id,
db/workbench/queries/03-checkout-requests.sql:15:  cr.stripe_session_id,
db/workbench/queries/03-checkout-requests.sql:16:  cr.stripe_session_url,
db/migrations/017_stripe_direct_billing.sql:1:-- Direct Stripe Billing integration. Existing tenant and billing-event columns remain authori
db/migrations/017_stripe_direct_billing.sql:2:ALTER TABLE public.checkout_requests ADD COLUMN IF NOT EXISTS stripe_mode text;
db/migrations/017_stripe_direct_billing.sql:3:ALTER TABLE public.checkout_requests ADD COLUMN IF NOT EXISTS stripe_price_id text;
db/migrations/032_mobile_subscriptions_and_push.sql:5:SET subscription_provider = 'stripe'
db/migrations/032_mobile_subscriptions_and_push.sql:7:  AND (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL);
db/workbench/queries/02-billing-dashboard.sql:24:  t.stripe_customer_id,
db/workbench/queries/02-billing-dashboard.sql:25:  t.stripe_subscription_id
db/workbench/queries/01-workspace-directory.sql:17:  t.stripe_customer_id,
db/workbench/queries/01-workspace-directory.sql:18:  t.stripe_subscription_id,
db/migrations/002_billing_jobs_reviews.sql:6:ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS stripe_customer_id text;
db/migrations/002_billing_jobs_reviews.sql:7:ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
db/migrations/002_billing_jobs_reviews.sql:29:  stripe_session_id text,
db/migrations/002_billing_jobs_reviews.sql:30:  stripe_session_url text,
db/migrations/002_billing_jobs_reviews.sql:37:CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_requests_stripe_session
db/migrations/002_billing_jobs_reviews.sql:38:  ON public.checkout_requests(stripe_session_id)
db/migrations/002_billing_jobs_reviews.sql:39:  WHERE stripe_session_id IS NOT NULL;
tests/checkout-confirmation-build-130.test.js:6:test('Stripe Checkout receives its literal session-id template in the success URL', () => {
db/migrations/028_billing_event_attribution.sql:19:      AND tenant.stripe_subscription_id = event.payload ->> 'providerSubscriptionId'
db/migrations/028_billing_event_attribution.sql:23:      AND tenant.stripe_customer_id = event.payload ->> 'providerCustomerId'
tests/stripe-billing-build-123.test.js:7:  normalizeStripeEvent,
tests/stripe-billing-build-123.test.js:8:  validateStripeCheckoutPrice,
tests/stripe-billing-build-123.test.js:9:  verifyStripeWebhook
tests/stripe-billing-build-123.test.js:10:} from '../src/stripe-billing.js';
tests/stripe-billing-build-123.test.js:13:test('Stripe webhook signatures are verified with timing-safe HMAC', () => {
tests/stripe-billing-build-123.test.js:18:  assert.equal(verifyStripeWebhook(raw, `t=${timestamp},v1=${signature}`, secret), true);
tests/stripe-billing-build-123.test.js:19:  assert.throws(() => verifyStripeWebhook(raw, `t=${timestamp},v1=bad`, secret));
tests/stripe-billing-build-123.test.js:22:test('Stripe subscription events normalize tenant identity and lifecycle state', () => {
tests/stripe-billing-build-123.test.js:23:  const event = normalizeStripeEvent({ id:'evt_2', type:'customer.subscription.updated', data:{ ob
tests/stripe-billing-build-123.test.js:30:test('Stripe pending cancellation can arrive as cancel_at without cancel_at_period_end', () => {
tests/stripe-billing-build-123.test.js:31:  const event = normalizeStripeEvent({
tests/stripe-billing-build-123.test.js:52:  const event = normalizeStripeEvent({
tests/stripe-billing-build-123.test.js:88:  const paid = normalizeStripeEvent({
tests/stripe-billing-build-123.test.js:102:  const checkout = normalizeStripeEvent({
tests/stripe-billing-build-123.test.js:107:  const subscription = normalizeStripeEvent({
tests/stripe-billing-build-123.test.js:120:test('Stripe checkout-price validation rejects a penny recurring Price', async () => {
tests/stripe-billing-build-123.test.js:133:      validateStripeCheckoutPrice(
tests/stripe-billing-build-123.test.js:140:            adapterOptions: { apiBaseUrl: 'https://api.stripe.test' }
tests/stripe-billing-build-123.test.js:145:          stripe_price_id: 'price_penny',
tests/stripe-billing-build-123.test.js:158:test('Build 130 uses direct Stripe Checkout and customer-panel export placement', async () => {
tests/stripe-billing-build-123.test.js:170:test('Stripe Checkout uses the server-selected Price, metadata, expiration, and idempotency', asy
tests/stripe-billing-build-123.test.js:175:    return new Response(JSON.stringify({ id:'cs_test_123', url:'https://checkout.stripe.test/sess
tests/stripe-billing-build-123.test.js:178:    const config = { billing:{ provider:'stripe', secretKey:'sk_test_example', foundingPriceId:'p
tests/stripe-billing-build-123.test.js:182:    assert.equal(request.url, 'https://api.stripe.test/v1/checkout/sessions');
tests/stripe-billing-build-123.test.js:194:test('Stripe Customer Portal is created server-side for subscription management', async () => {
tests/stripe-billing-build-123.test.js:199:    return new Response(JSON.stringify({ url:'https://billing.stripe.test/portal' }), { status:20
tests/stripe-billing-build-123.test.js:202:    const config = { billing:{ provider:'stripe', secretKey:'sk_test_example', portalConfiguratio
tests/stripe-billing-build-123.test.js:210:test('Stripe cancellation Portal flow redirects back to ReviewNudge after completion', async () =
tests/stripe-billing-build-123.test.js:215:    return new Response(JSON.stringify({ url:'https://billing.stripe.test/cancel-flow' }), { stat
tests/stripe-billing-build-123.test.js:218:    const config = { billing:{ provider:'stripe', secretKey:'sk_test_example', requestTimeoutMs:1
tests/auth-routing.test.js:162:test('workspace signup starts a cardless trial without creating a Stripe Checkout session', async () => {
tests/auth-routing.test.js:167:    throw new Error('Stripe Checkout must not run during signup');
tests/auth-routing.test.js:173:        provider: 'stripe', secretKey: 'sk_test_example', foundingPriceId: 'price_monthly',
tests/workspace-details-build-115.test.js:37:  assert.doesNotMatch(browser, /schema_name|database|stripe_customer_id|stripe_subscription_id|
tests/schema-migration-ledger-build-129.test.js:51:  assert.match(migrationsSource, /stripe_price_id/);
tests/subscription-management-build-115.test.js:13:    provider: 'stripe',
tests/subscription-management-build-115.test.js:23:    stripe_customer_id: 'cus_123',
tests/subscription-management-build-115.test.js:24:    stripe_subscription_id: 'sub_123'
tests/subscription-management-build-115.test.js:57:  assert.equal(recovery.managementAvailable, true, 'past-due customers must be able to re
tests/subscription-management-build-115.test.js:67:test('billing area opens Stripe-hosted subscription management without exposing provider 
tests/subscription-management-build-115.test.js:104:  assert.doesNotMatch(browser, /stripeCustomerId|stripeSubscriptionId|stripeSecretKey/);
tests/customer-safe-errors-build-131.test.js:40:  assert.doesNotMatch(errors.internal, /Stripe|Postgres|SQL|idempotency/i);
tests/native-billing-boundary.test.js:179:test('billing return refresh retrieves Stripe state and persists a scheduled cancellation', async 
tests/native-billing-boundary.test.js:198:    stripe_customer_id: 'cus_123',
tests/native-billing-boundary.test.js:199:    stripe_subscription_id: 'sub_123'
tests/native-billing-boundary.test.js:216:        provider: 'stripe',
tests/native-billing-boundary.test.js:219:        adapterOptions: { apiBaseUrl: 'https://api.stripe.test' }
tests/payments-build-124.test.js:23:    PAYMENTS_PROVIDER: 'stripe',
tests/payments-build-124.test.js:35:  assert.equal(env.get('PAYMENTS_PROVIDER'), 'stripe');
tests/payments-build-124.test.js:36:  assert.equal(env.keys().some(name => name.startsWith('STRIPE_')), false);
tests/payments-build-124.test.js:45:  assert.equal(getConfig(configuredEnv()).billing.provider, 'stripe');
tests/payments-build-124.test.js:55:      ? { url:'https://billing.stripe.test/portal' }
tests/payments-build-124.test.js:56:      : { id:'cs_test_123', url:'https://checkout.stripe.test/session' }),
tests/payments-build-124.test.js:61:    const config = { ...baseConfig, billing:{ ...baseConfig.billing, adapterOptions:{ apiBaseUrl:'https:
tests/payments-build-124.test.js:72:    assert.equal(requests[0].options.headers['Stripe-Version'], '2026-06-24.dahlia');
tests/payments-build-124.test.js:79:test('payment facade can sync the current Stripe subscription before opening Portal', async () => {
tests/payments-build-124.test.js:96:    const config = { ...baseConfig, billing:{ ...baseConfig.billing, adapterOptions:{ apiBaseUrl:'https:
tests/payments-build-124.test.js:98:    assert.equal(request.url, 'https://api.stripe.test/v1/subscriptions/sub_123');
tests/payments-build-124.test.js:107:test('payment facade can restore a pending Stripe cancellation without opening Portal', async () => {
tests/payments-build-124.test.js:124:    const config = { ...baseConfig, billing:{ ...baseConfig.billing, adapterOptions:{ apiBaseUrl:'https
tests/payments-build-124.test.js:127:    assert.equal(request.url, 'https://api.stripe.test/v1/subscriptions/sub_123');
tests/payments-build-124.test.js:145:    const config = { ...baseConfig, billing:{ ...baseConfig.billing, adapterOptions:{ apiBaseUrl:'https
tests/payments-build-124.test.js:152:test('provider-neutral webhook facade verifies and normalizes Stripe events', () => {
tests/payments-build-124.test.js:157:  assert.equal(verifyPaymentWebhook(config, raw, { 'stripe-signature':`t=${timestamp},v1=${signature}` 
tests/payments-build-124.test.js:163:  assert.equal(normalized.provider, 'stripe');
tests/payments-build-124.test.js:171:  assert.doesNotMatch(server, /\/api\/stripe\/webhook/);
tests/stripe-config-build-123.test.js:7:  const stripe = overrides => configEnv({ PAYMENTS_PROVIDER:'stripe', PAYMENTS_WEBHOOK_SECRET:'whsec
tests/stripe-config-build-123.test.js:8:  assert.throws(() => getConfig(stripe({ DEPLOY_ENV:'dev', PAYMENTS_MODE:'live', PAYMENTS_SECRET_KEY
tests/stripe-config-build-123.test.js:9:  assert.throws(() => getConfig(stripe({ DEPLOY_ENV:'prd', PAYMENTS_MODE:'test', PAYMENTS_SECRET_KEY
tests/stripe-config-build-123.test.js:10:  assert.throws(() => getConfig(stripe({ DEPLOY_ENV:'dev', PAYMENTS_MODE:'test', PAYMENTS_SECRET_KE
tests/stripe-config-build-123.test.js:11:  assert.equal(getConfig(stripe({ DEPLOY_ENV:'dev', PAYMENTS_MODE:'test', PAYMENTS_SECRET_KEY:'sk_t
tests/stripe-config-build-123.test.js:12:  assert.equal(getConfig(stripe({ DEPLOY_ENV:'prd', PAYMENTS_MODE:'live', PAYMENTS_SECRET_KEY:'sk_l
tests/checkout-attempt-idempotency-build-133.test.js:13:test('Stripe receives the persisted attempt-level idempotency key', async () => {
tests/checkout-attempt-idempotency-build-133.test.js:14:  const source = await readFile(new URL('../src/stripe-billing.js', import.meta.url)
tests/workspaces-v2-http.test.js:37:        subscription_provider: 'stripe', trust_state: 'active', subscription_current_period_ends_at: '20
tests/worker-envelope.test.js:22:    provider: 'stripe',
tests/worker-envelope.test.js:36:  const receipt = { receiptId: 'legacy-1', domain: 'payments', provider: 'stripe', rawBodyBase64: 'e30=' };
tests/billing-reconciliation.test.js:20:  stripe_session_id: 'cs_123',
tests/billing-reconciliation.test.js:24:const config = { billing: { provider: 'stripe' } };
tests/billing-reconciliation.test.js:42:    providerSessionId: checkout.stripe_session_id,
tests/billing-reconciliation.test.js:75:      id: checkout.stripe_session_id,
tests/billing-reconciliation.test.js:96:      id: checkout.stripe_session_id,
tests/payment-webhook-checkout-correlation-build-135.test.js:9:  assert.match(source, /SELECT \* FROM public\.checkout_requests WHERE stripe
tests/portmason-boundary-build-125.test.js:7:  const billingDocs = await readFile(new URL('../docs/STRIPE_BILLING.md', import.meta.url), 'ut
tests/inbound-event-inbox-build-127.test.js:43:    domain: 'payments', provider: 'stripe', rawBody,
tests/inbound-event-inbox-build-127.test.js:44:    requestHeaders: { 'content-type': 'application/json', 'stripe-signature': 'signed' },
tests/inbound-event-inbox-build-127.test.js:45:    headerAllowlist: ['stripe-signature'],
tests/inbound-event-inbox-build-127.test.js:51:  assert.equal(stored.source, 'stripe');
tests/inbound-event-inbox-build-127.test.js:53:  assert.equal(stored.payload.headers['stripe-signature'], 'signed');
tests/inbound-event-inbox-build-127.test.js:67:    config: config(), domain: 'payments', provider: 'stripe', rawBody: Buffer.from('{}'), req
tests/inbound-event-inbox-build-127.test.js:139:      domain: 'payments', provider: 'stripe', rawBody: Buffer.from('{"id":"evt_1"}'),
tests/inbound-event-inbox-build-127.test.js:148:    assert.equal(envelope.source, 'stripe');
```

### `app-store|APP_STORE|mobileSubscription|MobileSubscription|mobile_subscription|mobile-subscriptions`
```
src/config.js:149:  const mobileSubscriptionProvider = choice('MOBILE_SUBSCRIPTION_PROVIDER', ['app-store'], { optional: true });
src/config.js:150:  const mobileSubscriptionEnvironment = choice('MOBILE_SUBSCRIPTION_ENVIRONMENT', ['sandbox', 'production'], { optional: t
src/config.js:152:  const mobileSubscriptionApplicationIdValue = optional('MOBILE_SUBSCRIPTION_APPLICATION_ID');
src/config.js:153:  const mobileSubscriptionApplicationId = mobileSubscriptionApplicationIdValue
src/config.js:154:    ? Number(mobileSubscriptionApplicationIdValue)
src/config.js:156:  const mobileSubscriptionAmountCentsValue = optional('MOBILE_SUBSCRIPTION_AMOUNT_CENTS') || '1495';
src/config.js:157:  const mobileSubscriptionAmountCents = Number(mobileSubscriptionAmountCentsValue);
src/config.js:158:  const mobileSubscriptionRootCertificatePaths = optional('MOBILE_SUBSCRIPTION_ROOT_CA_PATHS')
src/config.js:160:  if (mobileSubscriptionProvider) {
src/config.js:161:    if (!optional('MOBILE_SUBSCRIPTION_PRODUCT_ID')) errors.push('MOBILE_SUBSCRIPTION_PRODUCT_ID is required when MOBILE_S
src/config.js:162:    if (!mobileSubscriptionRootCertificatePaths.length) errors.push('MOBILE_SUBSCRIPTION_ROOT_CA_PATHS is required when MO
src/config.js:163:    if (!Number.isInteger(mobileSubscriptionAmountCents) || mobileSubscriptionAmountCents <= 0) errors.push('MOBILE_SUBSCR
src/config.js:164:    if (mobileSubscriptionEnvironment === 'production' && (!Number.isSafeInteger(mobileSubscriptionApplicationId) || mobil
src/config.js:165:      errors.push('MOBILE_SUBSCRIPTION_APPLICATION_ID is required in production and must be a positive integer');
src/config.js:168:      optional('MOBILE_SUBSCRIPTION_ACCOUNT_ID'),
src/config.js:169:      optional('MOBILE_SUBSCRIPTION_KEY_ID'),
src/config.js:170:      optional('MOBILE_SUBSCRIPTION_PRIVATE_KEY')
src/config.js:173:      errors.push('MOBILE_SUBSCRIPTION_ACCOUNT_ID, MOBILE_SUBSCRIPTION_KEY_ID, and MOBILE_SUBSCRIPTION_PRIVATE_KEY must be
src/config.js:323:        provider: mobileSubscriptionProvider,
src/config.js:324:        environment: mobileSubscriptionEnvironment,
src/config.js:325:        productId: optional('MOBILE_SUBSCRIPTION_PRODUCT_ID'),
src/config.js:326:        applicationId: mobileSubscriptionApplicationId,
src/config.js:327:        accountId: optional('MOBILE_SUBSCRIPTION_ACCOUNT_ID'),
src/config.js:328:        keyId: optional('MOBILE_SUBSCRIPTION_KEY_ID'),
src/config.js:329:        privateKey: optional('MOBILE_SUBSCRIPTION_PRIVATE_KEY'),
src/config.js:330:        rootCertificatePaths: Object.freeze(mobileSubscriptionRootCertificatePaths),
src/config.js:331:        amountCents: mobileSubscriptionAmountCents,
src/config.js:332:        currency: (optional('MOBILE_SUBSCRIPTION_CURRENCY') || 'usd').toLowerCase()
tests/billing.test.js:28:    subscription_provider: 'app-store',
tests/billing.test.js:36:    subscription_provider: 'app-store',
tests/billing.test.js:42:  assert.equal(appStoreTrial.subscriptionProvider, 'app-store');
tests/config-validation.test.js:58:    MOBILE_SUBSCRIPTION_PROVIDER: 'app-store',
tests/config-validation.test.js:59:    MOBILE_SUBSCRIPTION_ENVIRONMENT: 'sandbox',
tests/config-validation.test.js:60:    MOBILE_SUBSCRIPTION_PRODUCT_ID: 'com.etalsolutions.reviewnudge.monthly',
tests/config-validation.test.js:61:    MOBILE_SUBSCRIPTION_ROOT_CA_PATHS: '/run/secrets/apple-root-ca.pem',
tests/config-validation.test.js:62:    MOBILE_SUBSCRIPTION_ACCOUNT_ID: 'issuer-id',
tests/config-validation.test.js:63:    MOBILE_SUBSCRIPTION_KEY_ID: '',
tests/config-validation.test.js:64:    MOBILE_SUBSCRIPTION_PRIVATE_KEY: ''
tests/config-validation.test.js:69:    assert.match(error.message, /MOBILE_SUBSCRIPTION_ACCOUNT_ID, MOBILE_SUBSCRIPTION_KEY_ID, and MOBILE_S
src/mobile-subscriptions.js:9:} from '@apple/app-store-server-library';
src/mobile-subscriptions.js:11:export const APP_STORE_PROVIDER = 'app-store';
src/mobile-subscriptions.js:12:export const APP_STORE_MANAGE_URL = 'https://apps.apple.com/account/subscriptions';
src/mobile-subscriptions.js:31:export function mobileSubscriptionsConfigured(config) {
src/mobile-subscriptions.js:34:    subscriptions.provider === APP_STORE_PROVIDER
src/mobile-subscriptions.js:41:export function mobileSubscriptionServerSyncConfigured(config) {
src/mobile-subscriptions.js:44:    mobileSubscriptionsConfigured(config)
src/mobile-subscriptions.js:52:  if (!mobileSubscriptionsConfigured(config)) {
src/mobile-subscriptions.js:71:  if (!mobileSubscriptionServerSyncConfigured(config)) {
src/mobile-subscriptions.js:133:    provider: APP_STORE_PROVIDER,
src/mobile-subscriptions.js:134:    providerEventId: providerEventId || `app-store:transaction:${transaction.transactionId}`,
src/mobile-subscriptions.js:156:export async function verifyMobileSubscriptionTransaction(config, signedTransaction, options = {}) {
src/mobile-subscriptions.js:162:export async function normalizeMobileSubscriptionNotification(config, body, options = {}) {
src/mobile-subscriptions.js:176:    providerEventId: `app-store:notification:${notification.notificationUUID || transaction.transactionId}`,
src/mobile-subscriptions.js:182:export async function refreshMobileSubscriptionStatus(config, subscription, options = {}) {
src/mobile-subscriptions.js:207:    providerEventId: `app-store:status:${latest.transaction.transactionId}:${latest.transaction.signedDate |
tests/schema.test.js:50:  const sql = await readFile(new URL('../db/migrations/032_mobile_subscriptions_and_push.sql', import.meta.url), 'ut
tests/schema.test.js:53:  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.mobile_subscriptions/i);
tests/native-billing-boundary.test.js:142:  const nativeSession = { ...baseSession, session_id: 'native.subscription-session', subscription_
src/jobs.js:13:import { normalizeMobileSubscriptionNotification } from './mobile-subscriptions.js';
src/jobs.js:43:  if (receipt.domain === 'mobile-subscriptions') {
src/jobs.js:44:    const normalized = await normalizeMobileSubscriptionNotification(config, body);
src/jobs.js:46:      return { domain: 'mobile-subscriptions', result: 'ignored', reason: normalized.reason };
src/jobs.js:48:    const result = await datastore.applyMobileSubscriptionEvent(normalized);
src/jobs.js:50:      domain: 'mobile-subscriptions',
src/billing.js:99:  const appStoreSubscription = subscriptionProvider === 'app-store';
src/server.js:62:  APP_STORE_MANAGE_URL,
src/server.js:63:  mobileSubscriptionServerSyncConfigured,
src/server.js:64:  mobileSubscriptionsConfigured,
src/server.js:65:  normalizeMobileSubscriptionNotification,
src/server.js:66:  refreshMobileSubscriptionStatus,
src/server.js:67:  verifyMobileSubscriptionTransaction
src/server.js:68:} from './mobile-subscriptions.js';
src/server.js:1234:          ? config.mobile.subscriptions.provider || 'app-store'
src/server.js:1236:        const trialEndsAt = subscriptionProvider === 'app-store'
src/server.js:1639:        if (tenant.subscription_provider !== 'app-store' || !mobileSubscriptionsConfigured(config)) {
src/server.js:1648:          event = await verifyMobileSubscriptionTransaction(config, signedTransaction, {
src/server.js:1658:        const result = await datastore.applyMobileSubscriptionEvent(event);
src/server.js:1666:        if (tenant.subscription_provider !== 'app-store' || !mobileSubscriptionServerSyncConfigured(config)) {
src/server.js:1669:        const subscription = await datastore.getMobileSubscription(tenant.id);
src/server.js:1672:          const event = await refreshMobileSubscriptionStatus(config, subscription);
src/server.js:1673:          const result = await datastore.applyMobileSubscriptionEvent(event);
src/server.js:1996:        if (tenant.subscription_provider === 'app-store') {
src/server.js:1997:          if (!mobileSubscriptionServerSyncConfigured(config)) throw new HttpError(409, content('errors.billingManageUnav
src/server.js:1998:          const subscription = await datastore.getMobileSubscription(tenant.id);
src/server.js:2000:          const event = await refreshMobileSubscriptionStatus(config, subscription);
src/server.js:2001:          await datastore.applyMobileSubscriptionEvent(event);
src/server.js:2034:        if (tenant.subscription_provider === 'app-store') {
src/server.js:2035:          sendJson(res, 200, { manageUrl: APP_STORE_MANAGE_URL, provider: 'app-store' }); return;
src/server.js:2080:        if (tenant.subscription_provider === 'app-store') {
src/server.js:2081:          sendJson(res, 200, { checkoutUrl: APP_STORE_MANAGE_URL, recovery: true, provider: 'app-store' }); return;
src/server.js:2128:        if (!mobileSubscriptionsConfigured(config)) throw new HttpError(503, 'Mobile subscription notifications are not c
src/server.js:2133:            domain: 'mobile-subscriptions',
src/server.js:2134:            provider: 'app-store',
src/server.js:2138:              const verified = await normalizeMobileSubscriptionNotification(config, req.body);
src/server.js:2141:                provider: 'app-store',
src/datastore/postgres.js:1731:  async applyMobileSubscriptionEvent(event) {
src/datastore/postgres.js:1743:      if (account.subscription_provider !== 'app-store') {
src/datastore/postgres.js:1760:        INSERT INTO public.mobile_subscriptions (
src/datastore/postgres.js:1765:        VALUES ($1,$2,'app-store',$3,$4,$5,$6,$7,$8,$9,$10)
src/datastore/postgres.js:1773:          auto_renew_enabled = COALESCE(EXCLUDED.auto_renew_enabled, public.mobile_subscriptions.auto_renew_e
src/datastore/postgres.js:1794:            subscription_provider = 'app-store',
src/datastore/postgres.js:1832:  async getMobileSubscription(tenantId) {
src/datastore/postgres.js:1834:      'SELECT * FROM public.mobile_subscriptions WHERE tenant_id = $1 LIMIT 1',
tests/mobile-subscriptions.test.js:7:} from '@apple/app-store-server-library';
tests/mobile-subscriptions.test.js:9:  normalizeMobileSubscriptionNotification,
tests/mobile-subscriptions.test.js:10:  verifyMobileSubscriptionTransaction
tests/mobile-subscriptions.test.js:11:} from '../src/mobile-subscriptions.js';
tests/mobile-subscriptions.test.js:18:      provider: 'app-store',
tests/mobile-subscriptions.test.js:51:  const event = await verifyMobileSubscriptionTransaction(config, 'signed-transaction', {
tests/mobile-subscriptions.test.js:57:  assert.equal(event.provider, 'app-store');
tests/mobile-subscriptions.test.js:64:    verifyMobileSubscriptionTransaction(config, 'signed-transaction', {
tests/mobile-subscriptions.test.js:101:  const event = await normalizeMobileSubscriptionNotification(
tests/mobile-subscriptions.test.js:107:  assert.equal(event.providerEventId, 'app-store:notification:notification-1');
tests/mobile-subscriptions.test.js:119:    verifyMobileSubscriptionTransaction(config, 'signed-transaction', { verifier, expectedTenantId: t
db/migrations/032_mobile_subscriptions_and_push.sql:9:CREATE TABLE IF NOT EXISTS public.mobile_subscriptions (
db/migrations/032_mobile_subscriptions_and_push.sql:12:  provider text NOT NULL CHECK (provider IN ('app-store')),
db/migrations/032_mobile_subscriptions_and_push.sql:25:CREATE INDEX IF NOT EXISTS idx_mobile_subscriptions_status
db/migrations/032_mobile_subscriptions_and_push.sql:26:  ON public.mobile_subscriptions(subscription_status, expires_at);
```

### `config\.billing\.|billing\.provider|subscription_provider`
```
src/config.js:149:  const mobileSubscriptionProvider = choice('MOBILE_SUBSCRIPTION_PROVIDER', ['app-store'], { optional: true });
src/config.js:161:    if (!optional('MOBILE_SUBSCRIPTION_PRODUCT_ID')) errors.push('MOBILE_SUBSCRIPTION_PRODUCT_ID is required when MOBILE_S
src/config.js:162:    if (!mobileSubscriptionRootCertificatePaths.length) errors.push('MOBILE_SUBSCRIPTION_ROOT_CA_PATHS is required when MO
src/payments.js:35:        config.billing.webhookSecret,
src/payments.js:36:        config.billing.webhookToleranceSeconds
src/payments.js:64:    provider: Boolean(String(billing.provider || '').trim()),
src/payments.js:73:    provider: String(billing.provider || '').trim().toLowerCase() || 'none',
src/server.js:752:    provider: config.billing.provider,
src/server.js:893:      trialDays: config.billing.trialDays,
src/server.js:894:      foundingLimit: config.billing.foundingLimit,
src/server.js:895:      foundingAmountCents: config.billing.foundingAmountCents,
src/server.js:896:      standardAmountCents: config.billing.standardAmountCents,
src/server.js:897:      currency: config.billing.currency
src/server.js:1235:          : config.billing.provider || 'stripe';
src/server.js:1238:          : trialExpirationAt(signupAt, config.billing.trialDays, timeZone).toISOString();
src/server.js:1639:        if (tenant.subscription_provider !== 'app-store' || !mobileSubscriptionsConfigured(config)) {
src/server.js:1666:        if (tenant.subscription_provider !== 'app-store' || !mobileSubscriptionServerSyncConfigured(config)) {
src/server.js:1701:          if (!config.billing.provider || !config.billing.secretKey) {
src/server.js:1996:        if (tenant.subscription_provider === 'app-store') {
src/server.js:2004:        if (!paymentSubscriptionId(config, tenant) || !config.billing.secretKey) {
src/server.js:2034:        if (tenant.subscription_provider === 'app-store') {
src/server.js:2040:        if (!config.billing.secretKey) throw new HttpError(409, content('errors.billingManageUnavailable', {}));
src/server.js:2080:        if (tenant.subscription_provider === 'app-store') {
src/server.js:2158:        if (!config.billing.provider || !config.billing.webhookSecret) throw new HttpError(503, 'Payment webhook is not c
src/server.js:2164:            provider: config.billing.provider,
src/server.js:2175:          logger.error('Payment webhook durable capture failed', { provider: config.billing.provider, error });
src/server.js:2178:        logger.info('Payment webhook durably captured', { provider: config.billing.provider, receiptId: receipt.receiptId
src/auth.js:106:    subscription_provider: session.subscription_provider,
src/stripe-billing.js:29:  return billing.provider === 'stripe'
src/stripe-billing.js:61:  return tier === 'founding' ? config.billing.foundingPriceId : config.billing.standardPriceId;
src/stripe-billing.js:163:      configuration: config.billing.portalConfigurationId || undefined,
tests/billing.test.js:28:    subscription_provider: 'app-store',
tests/billing.test.js:36:    subscription_provider: 'app-store',
src/billing.js:98:  const subscriptionProvider = String(tenant?.subscription_provider || config.billing.provider || '').trim().toLowerCase()
src/billing.js:110:    provider === String(config.billing.provider || '').trim().toLowerCase()
src/billing.js:111:    && config.billing.secretKey
src/billing.js:118:    || trialExpirationAt(tenant?.created_at || now, config.billing.trialDays, timeZone)
src/billing.js:120:  const warningStartsAt = addDays(trialEndsAt, -config.billing.warningDays);
src/billing.js:121:  const graceEndsAt = addDays(trialEndsAt, config.billing.graceDays);
src/billing.js:169:    currency: tenant?.billing_currency || config.billing.currency,
src/billing.js:179:    return { tier, amountCents: config.billing.foundingAmountCents, currency: config.billing.currency };
src/billing.js:181:  return { tier: PRICE_TIER_STANDARD, amountCents: config.billing.standardAmountCents, currency: config.billing.currency 
db/migrations/032_mobile_subscriptions_and_push.sql:2:  ADD COLUMN IF NOT EXISTS subscription_provider text;
db/migrations/032_mobile_subscriptions_and_push.sql:5:SET subscription_provider = 'stripe'
db/migrations/032_mobile_subscriptions_and_push.sql:6:WHERE subscription_provider IS NULL
tests/config-validation.test.js:58:    MOBILE_SUBSCRIPTION_PROVIDER: 'app-store',
tests/payments-build-124.test.js:45:  assert.equal(getConfig(configuredEnv()).billing.provider, 'stripe');
tests/payments-build-124.test.js:156:  const signature = crypto.createHmac('sha256', config.billing.webhookSecret).update(`${timestamp}.${ra
src/datastore/postgres.js:433:          email_locale, time_zone, trial_ends_at, subscription_provider, subscription_status
src/datastore/postgres.js:496:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:517:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:550:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:712:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:1395:        if (count < config.billing.foundingLimit) pricingTier = 'founding';
src/datastore/postgres.js:1398:      const amountCents = pricingTier === 'founding' ? config.billing.foundingAmountCents : config.billing.st
src/datastore/postgres.js:1399:      const providerPriceId = pricingTier === 'founding' ? config.billing.foundingPriceId : config.billing.st
src/datastore/postgres.js:1405:        productCode: config.billing.productCode,
src/datastore/postgres.js:1408:        currency: config.billing.currency,
src/datastore/postgres.js:1422:      `, [requestId, tenant.id, user.id, emailHash, config.billing.productCode, pricingTier, amountCents,
src/datastore/postgres.js:1423:        config.billing.currency, expiresAt, config.billing.mode, providerPriceId, providerIdempotencyKey,
src/datastore/postgres.js:1743:      if (account.subscription_provider !== 'app-store') {
src/datastore/postgres.js:1794:            subscription_provider = 'app-store',
src/datastore/postgres.js:2950:             t.onboarding_completed_at, t.created_at, t.time_zone, t.trial_ends_at, t.subscription_status, t.
tests/schema.test.js:52:  assert.match(sql, /subscription_provider text/i);
tests/workspaces-v2-http.test.js:37:        subscription_provider: 'stripe', trust_state: 'active', subscription_current_period_ends_at: '20
tests/native-billing-boundary.test.js:142:  const nativeSession = { ...baseSession, session_id: 'native.subscription-session', subscription_
```

### `TRIAL_DAYS|TRIAL_WARNING|TRIAL_GRACE|BILLING_|FOUNDING_|STANDARD_AMOUNT|PAYMENTS_PRICE_`
```
src/jobs.js:363:      { name: 'message_type', value: 'billing_notice' }
src/config.generated.json:20:	"BILLING_CHECKOUT_HOURLY_LIMIT": "ENC[AES256_GCM,data:fduPB/QBZ99zKBdWCa5LWG+vzRR5rMns5wTo3fDIiaGksycqLJYcoSM4
src/config.generated.json:21:	"BILLING_CURRENCY": "ENC[AES256_GCM,data:09ugAgb89r2EwCCxW9otgC8Xnx2r+eIH8Q4+x4XKI6AaH2T3nBzMzyjZLOXOhEMmriIUN
src/config.generated.json:22:	"BILLING_PRODUCT_CODE": "ENC[AES256_GCM,data:1TuS4gxOOVSxk4MEF9925Gt7mcDxwfboFLkqrhS26zjHVAHNDTppx6pZwPVtnhZFW
src/config.generated.json:23:	"BILLING_REQUEST_TIMEOUT_MS": "ENC[AES256_GCM,data:V5B9YuRYhQYKER4A8Tx7iKjle1dUO8doYpKGLec13wGavjEywfu/qxuzTJC
src/config.generated.json:27:	"PAYMENTS_PRICE_FOUNDING_MONTHLY": "ENC[AES256_GCM,data:NfmCPq5cQRxYHV/l/wAlmaWu6J1h0wBGkPLjm6opwEElnHinVF5Bm6
src/config.generated.json:28:	"PAYMENTS_PRICE_STANDARD_MONTHLY": "ENC[AES256_GCM,data:sfRO6d8BMT0Q04s9mc3IKMiX5hsrikbW/UD45uh8sNW6V3DY3qwYIi
src/config.generated.json:33:	"STANDARD_AMOUNT_CENTS": "ENC[AES256_GCM,data:rUne93fzdONsI2n0j4BTpgM8/mATZOxwig7NL6zZiLx/0AztXD/uQfMYFd4CHQlm
src/config.generated.json:39:	"FOUNDING_25_FEEDBACK_EMAIL": "ENC[AES256_GCM,data:AbDtpj+px5qG3ToqGyai4gds9oohiBigj8qks9vFey0O4QjLMu5bOsKUXB8
src/config.generated.json:40:	"FOUNDING_AMOUNT_CENTS": "ENC[AES256_GCM,data:EGzb2xcPANhHHeCJbG8LFO+o5fMgGsR5h71FM/jZf0ZBc5AuziEps1quE1I5fM+g
src/config.generated.json:41:	"FOUNDING_CUSTOMER_LIMIT": "ENC[AES256_GCM,data:ACWjOIEOcVKRueIU3pAqbXF+RVpDVKdp+49rw3Vr8Plmu4p3479SHb78+InnjG
src/config.generated.json:47:	"TRIAL_DAYS": "ENC[AES256_GCM,data:h++zaGIvVUDEhJ8SZdayBJRdFgQZS9buidIeDTl/L/h6eCiJL+2lfCO0uH5SBqAYbCTE/EKB1Fs
src/config.generated.json:48:	"TRIAL_GRACE_DAYS": "ENC[AES256_GCM,data:xyKIqAwqkMRRe9IKrG0y6zYklCO/HpCpgYqMb/jwz4k8KJ/IjCa8cioFTCyma4wRluIPW
src/config.generated.json:51:	"TRIAL_WARNING_DAYS": "ENC[AES256_GCM,data:PN3JKdZ8qAeGuqIAwoLksDqvmfVkEmUo5n/v0W9q9tp37anMQJARpoawtpfmcBpunq2
src/billing.js:169:    currency: tenant?.billing_currency || config.billing.currency,
src/auth.js:109:    billing_currency: session.billing_currency,
src/auth.js:115:    founding_eligibility_lost_at: session.founding_eligibility_lost_at,
src/mobile-subscriptions.js:92:  if (status === Status.BILLING_GRACE_PERIOD) return 'grace_period';
src/mobile-subscriptions.js:93:  if (status === Status.BILLING_RETRY) return 'past_due';
src/stripe-billing.js:116:      billing_address_collection: 'auto',
src/stripe-billing.js:159:  return stripeRequest(config, '/v1/billing_portal/sessions', {
src/config.js:141:    if (!optional('PAYMENTS_PRICE_FOUNDING_MONTHLY')) errors.push('PAYMENTS_PRICE_FOUNDING_MONTHLY is required when PAYMEN
src/config.js:142:    if (!optional('PAYMENTS_PRICE_STANDARD_MONTHLY')) errors.push('PAYMENTS_PRICE_STANDARD_MONTHLY is required when PAYMEN
src/config.js:298:    foundingFeedbackEmail: optional('FOUNDING_25_FEEDBACK_EMAIL'),
src/config.js:349:      sendActionHourlyLimit: integer('SEND_ACTION_HOURLY_LIMIT', 1, 10000), billingCheckoutHourlyLimit: integer('BILLING_C
src/config.js:364:      foundingPriceId: optional('PAYMENTS_PRICE_FOUNDING_MONTHLY'), standardPriceId: optional('PAYMENTS_PRICE_STANDARD_MON
src/config.js:365:      portalConfigurationId: optional('PAYMENTS_PORTAL_CONFIGURATION_ID'), requestTimeoutMs: integer('BILLING_REQUEST_TIME
src/config.js:366:      webhookToleranceSeconds: integer('PAYMENTS_WEBHOOK_TOLERANCE_SECONDS', 1, 3600), productCode: required('BILLING_PROD
src/config.js:367:      foundingLimit: integer('FOUNDING_CUSTOMER_LIMIT', 1, 1000000), foundingAmountCents: integer('FOUNDING_AMOUNT_CENTS',
src/config.js:368:      standardAmountCents: integer('STANDARD_AMOUNT_CENTS', 0, 100000000), currency: required('BILLING_CURRENCY').toLowerC
src/config.js:369:      trialDays: integer('TRIAL_DAYS', 0, 365), warningDays: integer('TRIAL_WARNING_DAYS', 0, 365), graceDays: integer('TR
src/datastore/migrations.js:49:      to_regclass('public.billing_events') IS NOT NULL AS has_billing_events,
db/migrations/017_stripe_direct_billing.sql:4:CREATE INDEX IF NOT EXISTS idx_billing_events_tenant_processed ON public.billing_events(tenant
db/migrations/028_billing_event_attribution.sql:1:UPDATE public.billing_events AS event
db/migrations/028_billing_event_attribution.sql:12:UPDATE public.billing_events AS event
db/migrations/002_billing_jobs_reviews.sql:5:ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_currency text NOT NULL DEFAULT 'usd
db/migrations/002_billing_jobs_reviews.sql:8:ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS founding_eligibility_lost_at timestamptz;
db/migrations/002_billing_jobs_reviews.sql:9:ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_updated_at timestamptz;
db/migrations/002_billing_jobs_reviews.sql:41:CREATE TABLE IF NOT EXISTS public.billing_events (
db/workbench/queries/01-workspace-directory.sql:12:  t.billing_currency,
db/workbench/queries/02-billing-dashboard.sql:16:  END AS billing_view_state,
db/workbench/queries/02-billing-dashboard.sql:23:  t.billing_updated_at,
src/datastore/postgres.js:496:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:499:             t.subscription_canceled_at, t.founding_eligibility_lost_at,
src/datastore/postgres.js:517:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:520:             t.subscription_canceled_at, t.founding_eligibility_lost_at,
src/datastore/postgres.js:550:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:553:             t.subscription_canceled_at, t.founding_eligibility_lost_at,
src/datastore/postgres.js:712:             t.subscription_status, t.subscription_provider, t.pricing_tier, t.monthly_amount_cents, t.billing
src/datastore/postgres.js:715:             t.subscription_canceled_at, t.founding_eligibility_lost_at,
src/datastore/postgres.js:1386:      if (currentTenant.pricing_tier === 'founding' && !currentTenant.founding_eligibility_lost_at) {
src/datastore/postgres.js:1391:            (SELECT count(*) FROM public.tenants WHERE pricing_tier = 'founding' AND subscription_status IN (
src/datastore/postgres.js:1514:      // an unverified identifier into the billing_events foreign-key column.
src/datastore/postgres.js:1561:        INSERT INTO public.billing_events (provider_event_id, event_type, tenant_id, checkout_request_id, pay
src/datastore/postgres.js:1570:          UPDATE public.billing_events
src/datastore/postgres.js:1603:              billing_updated_at = now(),
src/datastore/postgres.js:1628:              billing_currency = COALESCE($5, billing_currency),
src/datastore/postgres.js:1639:              billing_updated_at = now(), updated_at = now()
src/datastore/postgres.js:1665:              billing_updated_at = now(), updated_at = now()
src/datastore/postgres.js:1689:              billing_updated_at = now(), updated_at = now()
src/datastore/postgres.js:1701:        await client.query(`UPDATE public.tenants SET subscription_status = 'past_due', billing_updated_at = 
src/datastore/postgres.js:1705:        await client.query(`UPDATE public.tenants SET subscription_status = 'paused', billing_updated_at = no
src/datastore/postgres.js:1715:              founding_eligibility_lost_at = CASE WHEN pricing_tier = 'founding' THEN COALESCE(founding_eligi
src/datastore/postgres.js:1716:              billing_updated_at = now(), updated_at = now()
src/datastore/postgres.js:1748:        INSERT INTO public.billing_events (provider_event_id, event_type, tenant_id, payload)
src/datastore/postgres.js:1801:            billing_currency = COALESCE($5, billing_currency),
src/datastore/postgres.js:1809:            billing_updated_at = now(),
src/datastore/postgres.js:2951:             t.pricing_tier, t.monthly_amount_cents, t.billing_currency, t.stripe_customer_id,
src/datastore/postgres.js:2952:             t.stripe_subscription_id, t.founding_eligibility_lost_at, t.trust_state,
db/seeds/dev.sql:46:  billing_currency,
db/seeds/dev.sql:49:  billing_updated_at
db/seeds/dev.sql:93:    billing_currency = EXCLUDED.billing_currency,
db/seeds/dev.sql:95:    billing_updated_at = EXCLUDED.billing_updated_at;
db/workbench/queries/03-checkout-requests.sql:31:      AND founding_eligibility_lost_at IS NULL
db/workbench/queries/03-checkout-requests.sql:32:  ) AS active_founding_workspaces,
db/workbench/queries/03-checkout-requests.sql:39:  ) AS open_founding_checkouts
db/workbench/queries/09-inbound-events.sql:10:FROM public.billing_events
db/workbench/queries/04-billing-events.sql:47:FROM public.billing_events be
tests/payments-build-124.test.js:27:    PAYMENTS_PRICE_FOUNDING_MONTHLY: 'price_founding',
tests/payments-build-124.test.js:28:    PAYMENTS_PRICE_STANDARD_MONTHLY: 'price_standard',
tests/payments-build-124.test.js:53:    const isPortal = String(url).includes('/billing_portal/sessions');
tests/payments-build-124.test.js:185:  assert.throws(() => getConfig(configuredEnv({ PAYMENTS_PRICE_STANDARD_MONTHLY:'' })), /PAYMENTS_PRICE
tests/review-source-jobs-build-140.test.js:36:  const baseline = await readFile(new URL('../db/migrations/002_billing_jobs_reviews.sql', imp
tests/messaging-provider-identifiers.test.js:30:  const migration = await read('../db/migrations/002_billing_jobs_reviews.sql');
tests/release-candidate-068.test.js:38:  assert.match(config, /FOUNDING_25_FEEDBACK_EMAIL/);
tests/payment-webhook-checkout-correlation-build-135.test.js:13:    /INSERT INTO public\.billing_events[\s\S]*?event\.checkoutRequestId \|\|
tests/schema.test.js:22:  const sql = await readFile(new URL('../db/migrations/002_billing_jobs_reviews.sql', import.meta.url), 'utf8');
tests/schema.test.js:24:  for (const name of ['checkout_requests','billing_events','tenant_notifications','review_provider_events','trial_en
tests/stripe-config-build-123.test.js:7:  const stripe = overrides => configEnv({ PAYMENTS_PROVIDER:'stripe', PAYMENTS_WEBHOOK_SECRET:'whsec
```
