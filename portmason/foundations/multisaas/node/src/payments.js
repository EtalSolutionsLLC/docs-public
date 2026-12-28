// Payments: card checkout and subscriptions through a payment provider, the way mail goes through a
// mail provider. Apps use only this interface and never know which provider is behind it.
//
// One-time purchases
//   price({ key, name, description, image, imageBytes, tier, cents, currency, taxCode }) -> provider price id
//       One product per key (<prefix>_<key>) and one current price per tier, found again by a
//       lookup key that includes the amount: a new amount makes a new price and archives the old.
//   catalogItem({ key, name, description, image, imageBytes, taxCode, currency, tiers })
//       -> { productId, prices: { <tier>: priceId } }
//       The product and a current price for every tier ([{ tier, cents, label }]) at once.
//       imageBytes ({ bytes, type, name }) is uploaded to the provider as the product's picture,
//       again only when it changes; image is a public URL instead.
//   checkout({ priceId, quantity, successUrl, cancelUrl, locale, metadata, description,
//              submitMessage, expiresInSeconds, look, reference })              -> { id, url }
//       The provider's hosted payment page: it collects the buyer's name and billing address and
//       authorizes the card (not yet charged); they return to successUrl. reference: the app's own
//       order id, recorded with the screening.
//   settle(checkoutId) -> { action: 'captured' | 'held' | 'released' | 'pending', decision, screeningId }
//       Screens the billing details the provider collected, then charges (captures) the card only
//       if they are clear. Call it from the paid notification; fulfil only on 'captured'.
//       look: the provider's own page settings (for Stripe, Checkout Session fields such as
//       branding_settings and automatic_tax from Checkout Studio).
//   payment(checkoutId)  -> { id, paid, status, email, name, billingName, country, region, amountCents,
//                            taxCents, totalCents, paymentRef } or null (name, country and region:
//                            the payer's, for screening; amountCents is before tax)
//   refund(paymentRef)
//   expireCheckout(checkoutId) -> { expired }
//       Closes an unpaid checkout so it can no longer be paid (e.g. the buyer cancelled, so the app
//       can release what it reserved). expired: true when it is closed now or already was, unpaid;
//       false when it was paid.
//   notification(rawBody, headers)
//       A signed notification from the provider: { checkoutId } when a checkout was paid,
//       { expiredCheckoutId } when one expired unpaid, {} for anything else, null when its
//       signature doesn't hold.
//
// Subscriptions (plans from PAYMENTS_PLANS)
//   plans                               { <plan>: { priceId, amountCents, limit } }
//   planPrice(plan)                     the plan's price, checked (active, recurring, amount, currency)
//   subscriptionCheckout({ plan, accountId, checkoutId, customerId, email, successUrl, cancelUrl,
//                          expiresAt, locale, metadata, idempotencyKey, look })  -> { id, url }
//       The provider's hosted page saves the subscriber's card and billing details; nothing is charged.
//   settleSubscription(checkoutId)
//       -> { action: 'active' | 'held' | 'refused' | 'payment_failed' | 'pending', decision, subscriptionId }
//       Screens the billing details, then creates the subscription (charging its first payment) only
//       if they are clear. Grant access only on 'active'.
//   checkoutSession(id), invoice(id)    as the provider has them
//   portal({ customerId, returnUrl, cancelSubscriptionId, completionReturnUrl }) -> { id, url }
//   subscription(id), restoreSubscription(id), cancelSubscriptionAtPeriodEnd(id),
//   cancelSubscriptionNow(id)           -> the subscription as a neutral event (normalizeSubscription)
//   event(rawBody, headers)             a signed provider event, neutral, or null:
//       { type, accountId, checkoutId, plan, providerCustomerId, providerSubscriptionId,
//         subscriptionStatus, amountCents, currency, currentPeriodEndsAt, cancelAtPeriodEnd, ... }
//   subscriptionAccess(account, settings, now)  trial / warning / grace / active / restricted
//
// Sanctions screening (corp-services, CORP_SERVICES_URL and CORP_SERVICES_TOKEN; always on)
//   The provider's hosted pages collect the buyer's name and billing address; no app form is needed.
//   Nothing is charged until they are screened: one-time cards are only authorized, and subscriptions
//   only save the card. settle() and settleSubscription() then screen and act:
//     allow                     captured / subscription created (first payment charged)
//     review, unavailable       held: no charge; settle again after the owner's review
//                               (corp-worker owner-cli) or when screening is back
//     deny, a blocked place     released (the card hold is dropped) / refused
//     deny, a list or wallet    held: the funds may have to be blocked rather than returned; an
//                               owner decides with legal advice
//     review confirmed          held / refused
//
// Settings: see paymentSettingsFromEnv. No secret key: no payments (createPayments returns null).
import { stripeProvider } from './payments/stripe.js';
import { subscriptionAccess } from './payments/subscription-access.js';
import { corpServicesFromEnv } from './corp-services.js';

export { formEncode, verifyStripeSignature } from './payments/stripe.js';
export { buyerLocation } from './payments/sanctions.js';
export { subscriptionAccess, trialExpirationAt, normalizeTimeZone, addDays } from './payments/subscription-access.js';

// The providers by name. Each is { create(settings), keyMode(secretKey), settingsErrors({ mode, secretKey }) },
// so the module calls whichever is configured and never branches on which one it is.
export const PAYMENT_PROVIDERS = Object.freeze({ stripe: stripeProvider });

const UNAVAILABLE = Object.freeze({ screeningId: null, decision: 'unavailable', reasons: [{ type: 'service', detail: 'not_configured' }] });
const onlyPlaces = reasons => reasons.length > 0 && reasons.every(r => r.type === 'place');

export function createPayments({
  provider = 'stripe', secretKey = '', webhookSecret = '', productPrefix = 'app', fetchImpl, now, providers = PAYMENT_PROVIDERS,
  screening = null, bypassScreening = false, ...providerSettings
} = {}) {
  if (!secretKey) return null;
  const implementation = providers[provider];
  if (!implementation) throw new Error(`Unknown payments provider ${provider}; known: ${Object.keys(providers).join(', ')}`);
  const payments = implementation.create({ secretKey, webhookSecret, productPrefix, ...providerSettings, ...(fetchImpl && { fetchImpl }), ...(now && { now }) });
  const screen = input => {
    if (bypassScreening) return { screeningId: null, decision: 'allow', reasons: [] };
    return screening ? screening.screen(input) : UNAVAILABLE;
  };

  // The billing details' screening, once: an earlier one (tagged on the payment) is looked up for the
  // owner's review instead of screening again.
  async function billingScreening(record, kind, tag) {
    if (record.billingScreeningId) {
      const earlier = await screening?.screening(record.billingScreeningId).catch(() => null);
      if (!earlier) return { ...UNAVAILABLE, screeningId: record.billingScreeningId };
      const reviewed = earlier.review?.decision;
      return { screeningId: record.billingScreeningId, reasons: earlier.reasons ?? [],
        decision: reviewed === 'cleared' ? 'allow' : earlier.decision, reviewed: reviewed ?? null };
    }
    const result = await screen({ kind, ref: record.screeningRef || record.id, subject: { name: record.name, country: record.country, region: record.region } });
    if (result.screeningId && result.decision !== 'allow') await tag({ billing_screening_id: result.screeningId });
    return result;
  }

  return Object.freeze({
    ...payments,

    async settle(checkoutId) {
      const record = await payments.authorization(checkoutId);
      if (!record || record.status === 'other') return { action: 'pending' };
      if (record.status !== 'authorized') return { action: record.status, paymentRef: record.paymentRef };
      const result = await billingScreening(record, 'checkout', tags => payments.tagPayment(record.paymentRef, tags));
      const outcome = { decision: result.decision, screeningId: result.screeningId, reasons: result.reasons, paymentRef: record.paymentRef };
      if (result.decision === 'allow') { await payments.capture(record.paymentRef); return { action: 'captured', ...outcome }; }
      if (result.decision === 'deny' && onlyPlaces(result.reasons)) { await payments.releaseAuthorization(record.paymentRef); return { action: 'released', ...outcome }; }
      return { action: 'held', ...outcome };
    },

    ...(payments.subscriptionSetup && {
      // After the subscriber saved their card: screen their billing details, then create the
      // subscription (charging the first payment) only if they are clear. Safe to call again.
      async settleSubscription(checkoutId) {
        const setup = await payments.subscriptionSetup(checkoutId);
        if (!setup.complete) return { action: 'pending' };
        if (setup.subscriptionId) return { action: 'active', subscriptionId: setup.subscriptionId };
        const result = await billingScreening(setup, 'subscription', tags => payments.tagSetup(setup.setupIntentId, tags));
        const outcome = { decision: result.decision, screeningId: result.screeningId, reasons: result.reasons };
        if (result.decision === 'allow') {
          let subscription;
          try { subscription = await payments.subscribe({ setup }); }
          catch (error) {
            // The first payment failed or needs the subscriber to confirm it with their bank.
            return { action: 'payment_failed', ...outcome, message: error.message };
          }
          await payments.tagSetup(setup.setupIntentId, { subscription_id: subscription.providerSubscriptionId });
          return { action: 'active', ...outcome, subscriptionId: subscription.providerSubscriptionId, subscription };
        }
        if ((result.decision === 'deny' && onlyPlaces(result.reasons)) || result.reviewed === 'confirmed') return { action: 'refused', ...outcome };
        return { action: 'held', ...outcome };
      },
    }),
    screens: Boolean(screening?.configured),
    subscriptionAccess: (account, settings = providerSettings, at) => subscriptionAccess(account, settings, at),
  });
}

const text = (env, name) => String(env[name] ?? '').trim();

// The payment settings, with the problems found ({ settings, errors }). Apps add the errors to their
// own configuration check. Names:
//   PAYMENTS_PROVIDER             stripe (default)
//   PAYMENTS_MODE                 test | live (default: the provider reads it from the key); the
//                                 provider checks the key fits it, and DEPLOY_ENV=prd must be live
//   PAYMENTS_SECRET_KEY, PAYMENTS_WEBHOOK_SECRET
//   PAYMENTS_WEBHOOK_TOLERANCE_SECONDS   default 300
//   PAYMENTS_REQUEST_TIMEOUT_MS          default 20000
//   PAYMENTS_API_VERSION          pin the provider's API version (optional)
//   PAYMENTS_PRODUCT_PREFIX       one-time products' id prefix (default APP_SLUG)
//   PAYMENTS_PRODUCT_ID           the subscription product (optional, for reference and checks)
//   PAYMENTS_CURRENCY             default usd
//   PAYMENTS_PORTAL_CONFIGURATION_ID     the customer portal's configuration (optional)
//   PAYMENTS_CHECKOUT_HOURLY_LIMIT       checkouts an account may start per hour (for the app to enforce)
//   PAYMENTS_PLANS                plan names, e.g. "founding,standard"; for each plan:
//     PAYMENTS_PLAN_<NAME>_PRICE_ID        the provider's recurring price
//     PAYMENTS_PLAN_<NAME>_AMOUNT_CENTS    expected amount, checked against the price (optional)
//     PAYMENTS_PLAN_<NAME>_LIMIT           most active subscribers on the plan (optional, app-enforced)
//   PAYMENTS_TRIAL_DAYS, PAYMENTS_TRIAL_WARNING_DAYS, PAYMENTS_TRIAL_GRACE_DAYS   default 0
//   PAYMENTS_TRIAL_EXTRA_DAY_AFTER_HOUR  a trial started at or after this local hour gets a day more
//   CORP_SERVICES_URL, CORP_SERVICES_TOKEN   sanctions screening; required with a secret key
export function paymentSettingsFromEnv(env = process.env, { providers = PAYMENT_PROVIDERS } = {}) {
  const errors = [];
  const integer = (name, fallback, min, max) => {
    const raw = text(env, name);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) { errors.push(`${name} must be a whole number from ${min} to ${max}`); return fallback; }
    return n;
  };
  const provider = (text(env, 'PAYMENTS_PROVIDER') || 'stripe').toLowerCase();
  const implementation = providers[provider];
  if (!implementation) errors.push(`PAYMENTS_PROVIDER must be one of ${Object.keys(providers).join(', ')}`);
  const secretKey = text(env, 'PAYMENTS_SECRET_KEY');
  // The provider knows its own keys: which mode one belongs to, and whether it fits the mode.
  const mode = text(env, 'PAYMENTS_MODE').toLowerCase() || implementation?.keyMode(secretKey) || 'test';
  if (!['test', 'live'].includes(mode)) errors.push('PAYMENTS_MODE must be test or live');
  else errors.push(...(implementation?.settingsErrors({ mode, secretKey }) ?? []));
  const deployEnv = text(env, 'DEPLOY_ENV').toLowerCase();
  if (secretKey && deployEnv === 'prd' && mode !== 'live') errors.push('PAYMENTS_MODE must be live when DEPLOY_ENV=prd');
  if (secretKey && deployEnv && deployEnv !== 'prd' && mode === 'live') errors.push('PAYMENTS_MODE must be test outside DEPLOY_ENV=prd');

  const plans = {};
  for (const name of text(env, 'PAYMENTS_PLANS').toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    if (!/^[a-z0-9_]+$/.test(name)) { errors.push(`PAYMENTS_PLANS: "${name}" must be lowercase letters, digits and underscores`); continue; }
    const key = `PAYMENTS_PLAN_${name.toUpperCase()}`;
    const priceId = text(env, `${key}_PRICE_ID`);
    if (secretKey && !priceId) errors.push(`${key}_PRICE_ID is required for plan ${name}`);
    plans[name] = Object.freeze({ priceId, amountCents: integer(`${key}_AMOUNT_CENTS`, null, 0, 100_000_000), limit: integer(`${key}_LIMIT`, null, 1, 100_000_000) });
  }

  // Payments never run without sanctions screening.
  if (secretKey && !(text(env, 'CORP_SERVICES_URL') && text(env, 'CORP_SERVICES_TOKEN'))) {
    errors.push('CORP_SERVICES_URL and CORP_SERVICES_TOKEN are required for payments (sanctions screening)');
  }

  const settings = Object.freeze({
    provider, mode, secretKey,
    webhookSecret: text(env, 'PAYMENTS_WEBHOOK_SECRET'),
    webhookToleranceSeconds: integer('PAYMENTS_WEBHOOK_TOLERANCE_SECONDS', 300, 1, 3600),
    requestTimeoutMs: integer('PAYMENTS_REQUEST_TIMEOUT_MS', 20_000, 1, 300_000),
    apiVersion: text(env, 'PAYMENTS_API_VERSION'),
    productPrefix: (text(env, 'PAYMENTS_PRODUCT_PREFIX') || text(env, 'APP_SLUG') || 'app').toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
    productId: text(env, 'PAYMENTS_PRODUCT_ID'),
    currency: (text(env, 'PAYMENTS_CURRENCY') || 'usd').toLowerCase(),
    portalConfigurationId: text(env, 'PAYMENTS_PORTAL_CONFIGURATION_ID'),
    checkoutHourlyLimit: integer('PAYMENTS_CHECKOUT_HOURLY_LIMIT', null, 1, 10_000),
    plans: Object.freeze(plans),
    trialDays: integer('PAYMENTS_TRIAL_DAYS', 0, 0, 365),
    trialWarningDays: integer('PAYMENTS_TRIAL_WARNING_DAYS', 0, 0, 365),
    trialGraceDays: integer('PAYMENTS_TRIAL_GRACE_DAYS', 0, 0, 365),
    trialExtraDayAfterHour: integer('PAYMENTS_TRIAL_EXTRA_DAY_AFTER_HOUR', null, 0, 23),
  });
  return { settings, errors };
}

// Whether payments can run, and what's missing (for a health or readiness page; never the secrets).
export function paymentsReadiness(settings) {
  const required = {
    provider: Boolean(settings?.provider), mode: Boolean(settings?.mode), secretKey: Boolean(settings?.secretKey),
    webhookSecret: Boolean(settings?.webhookSecret),
    ...Object.fromEntries(Object.entries(settings?.plans ?? {}).map(([plan, p]) => [`plan:${plan}`, Boolean(p.priceId)])),
  };
  const missing = Object.entries(required).filter(([, present]) => !present).map(([name]) => name);
  return Object.freeze({
    provider: settings?.provider || 'none', mode: settings?.mode || 'unset', configured: missing.length === 0, missing,
    plans: Object.keys(settings?.plans ?? {}), portalConfigured: Boolean(settings?.portalConfigurationId),
  });
}

// Payments from the environment; throws when the settings have problems, null without a secret key.
export function paymentsFromEnv(env = process.env, options = {}) {
  const { settings, errors } = paymentSettingsFromEnv(env);
  if (errors.length) throw new Error(`Payment settings: ${errors.join('; ')}`);
  return createPayments({ ...settings, screening: corpServicesFromEnv(env, { logger: options.logger }), ...options });
}
