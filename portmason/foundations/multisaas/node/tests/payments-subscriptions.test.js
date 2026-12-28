import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createPayments, paymentSettingsFromEnv, paymentsReadiness, buyerLocation, subscriptionAccess, trialExpirationAt,
} from '../src/payments.js';
import { normalizeStripeEvent } from '../src/payments/stripe.js';

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const NOW = 1_800_000_000_000;

function fakeStripe({ price = { id: 'price_std', active: true, type: 'recurring', recurring: { interval: 'month' }, unit_amount: 2495, currency: 'usd' } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    calls.push({ method: init.method, path: pathname, body: init.body ? new URLSearchParams(init.body) : null, headers: init.headers });
    if (pathname.startsWith('/v1/prices/')) return json(price);
    if (pathname === '/v1/checkout/sessions') return json({ id: 'cs_test_sub', url: 'https://checkout.stripe.com/c/pay/sub' });
    if (pathname === '/v1/customers') return json({ id: 'cus_new' });
    if (pathname === '/v1/billing_portal/sessions') return json({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/x' });
    if (pathname.startsWith('/v1/subscriptions/')) {
      return json({ id: 'sub_1', status: init.method === 'DELETE' ? 'canceled' : 'active', customer: 'cus_1', cancel_at_period_end: init.body?.includes('true') ?? false,
        items: { data: [{ current_period_end: 1_800_086_400 }] }, metadata: { tenant_id: 't-legacy', pricing_tier: 'founding' } });
    }
    return json({});
  };
  return { calls, fetchImpl };
}

const settings = env => paymentSettingsFromEnv({ PAYMENTS_SECRET_KEY: 'sk_test_x', PAYMENTS_WEBHOOK_SECRET: 'whsec_x',
  CORP_SERVICES_URL: 'https://corp-services.example', CORP_SERVICES_TOKEN: 'app.secret', ...env });
const allowAll = { configured: true, screen: async () => ({ screeningId: 'scr-ok', decision: 'allow', reasons: [] }), screening: async () => null };

describe('payment settings', () => {
  it('read general names: plans, trial, currency, portal; screening is required', () => {
    const { settings: s, errors } = settings({
      PAYMENTS_PLANS: 'founding, standard', PAYMENTS_PLAN_FOUNDING_PRICE_ID: 'price_f', PAYMENTS_PLAN_FOUNDING_AMOUNT_CENTS: '995', PAYMENTS_PLAN_FOUNDING_LIMIT: '25',
      PAYMENTS_PLAN_STANDARD_PRICE_ID: 'price_s', PAYMENTS_TRIAL_DAYS: '7', PAYMENTS_TRIAL_WARNING_DAYS: '2', PAYMENTS_TRIAL_GRACE_DAYS: '3',
      PAYMENTS_PORTAL_CONFIGURATION_ID: 'bpc_1', PAYMENTS_CHECKOUT_HOURLY_LIMIT: '10', PAYMENTS_API_VERSION: '2026-06-24.dahlia',
    });
    expect(errors).toEqual([]);
    expect(s.plans).toEqual({ founding: { priceId: 'price_f', amountCents: 995, limit: 25 }, standard: { priceId: 'price_s', amountCents: null, limit: null } });
    expect([s.mode, s.currency, s.trialDays, s.trialWarningDays, s.trialGraceDays, s.checkoutHourlyLimit, s.apiVersion]).toEqual(['test', 'usd', 7, 2, 3, 10, '2026-06-24.dahlia']);
    expect(settings({ CORP_SERVICES_TOKEN: '' }).errors).toContain('CORP_SERVICES_URL and CORP_SERVICES_TOKEN are required for payments (sanctions screening)');
  });

  it('report problems: a plan without its price, a key that doesn\'t match the mode, test mode in production, bad codes', () => {
    expect(settings({ PAYMENTS_PLANS: 'pro' }).errors).toContain('PAYMENTS_PLAN_PRO_PRICE_ID is required for plan pro');
    expect(settings({ PAYMENTS_MODE: 'live' }).errors).toContain('PAYMENTS_SECRET_KEY must be a live key (PAYMENTS_MODE=live)');
    expect(settings({ DEPLOY_ENV: 'prd' }).errors).toContain('PAYMENTS_MODE must be live when DEPLOY_ENV=prd');
    expect(paymentsReadiness(settings({ PAYMENTS_PLANS: 'pro' }).settings)).toMatchObject({ configured: false, missing: ['plan:pro'] });
  });
});

describe('providers', () => {
  it('supply their own key rules: settings and creation call whichever provider is configured', () => {
    const created = [];
    const acme = { create: settings => { created.push(settings.secretKey); return { provider: 'acme', checkout: async () => ({}) }; },
      keyMode: key => (key.startsWith('acme-prod') ? 'live' : 'test'),
      settingsErrors: ({ mode, secretKey }) => (mode === 'live' && !secretKey.startsWith('acme-prod') ? ['acme needs a prod key in live mode'] : []) };
    const providers = { acme };
    const corp = { CORP_SERVICES_URL: 'https://corp-services.example', CORP_SERVICES_TOKEN: 'app.secret' };
    const live = paymentSettingsFromEnv({ PAYMENTS_PROVIDER: 'acme', PAYMENTS_SECRET_KEY: 'acme-prod-1', ...corp }, { providers });
    expect([live.settings.mode, live.errors]).toEqual(['live', []]);
    expect(paymentSettingsFromEnv({ PAYMENTS_PROVIDER: 'acme', PAYMENTS_SECRET_KEY: 'acme-dev-1', PAYMENTS_MODE: 'live', ...corp }, { providers }).errors)
      .toEqual(['acme needs a prod key in live mode']);
    expect(paymentSettingsFromEnv({ PAYMENTS_PROVIDER: 'nope', PAYMENTS_SECRET_KEY: 'x' }, { providers }).errors[0]).toMatch(/must be one of acme/);
    expect(createPayments({ provider: 'acme', secretKey: 'acme-prod-1', providers }).provider).toBe('acme');
    expect(created).toEqual(['acme-prod-1']);
    expect(paymentSettingsFromEnv({ PAYMENTS_SECRET_KEY: 'sk_live_x', DEPLOY_ENV: 'prd' }).settings.mode).toBe('live', 'Stripe reads the mode from its key');
  });
});

describe('buyer location', () => {
  it("reads Cloudflare's country and region headers", () => {
    expect(buyerLocation({ 'cf-ipcountry': 'ir', 'cf-region-code': '07' })).toEqual({ country: 'IR', region: '07' });
    expect(buyerLocation({ 'cf-ipcountry': 'XX1' })).toEqual({ country: '', region: '' });
  });
});

describe('subscriptions', () => {
  const make = (stripe, env = {}) => createPayments({ ...settings({ PAYMENTS_PLANS: 'standard', PAYMENTS_PLAN_STANDARD_PRICE_ID: 'price_std', PAYMENTS_PLAN_STANDARD_AMOUNT_CENTS: '2495',
    PAYMENTS_API_VERSION: '2026-06-24.dahlia', PAYMENTS_PORTAL_CONFIGURATION_ID: 'bpc_1', PAYMENTS_PRODUCT_PREFIX: 'reviewnudge', ...env }).settings, fetchImpl: stripe.fetchImpl, now: () => NOW, screening: allowAll });

  it('check the plan\'s price, then open a card-saving checkout (nothing charged) tagged with the account, checkout and plan', async () => {
    const stripe = fakeStripe();
    const session = await make(stripe).subscriptionCheckout({ plan: 'standard', accountId: 'acct-9', checkoutId: 'chk-1', email: 'owner@example.com',
      successUrl: 'https://app/ok', cancelUrl: 'https://app/no', expiresAt: new Date(NOW + 3_600_000), look: { automatic_tax: { enabled: true }, allow_promotion_codes: true } });
    expect(session).toEqual({ id: 'cs_test_sub', url: 'https://checkout.stripe.com/c/pay/sub' });
    const create = stripe.calls.find(c => c.path === '/v1/checkout/sessions');
    expect(Object.fromEntries(['mode', 'currency', 'customer', 'billing_address_collection', 'metadata[account_id]', 'metadata[checkout_id]', 'metadata[plan]',
      'metadata[automatic_tax]', 'setup_intent_data[metadata][account_id]', 'client_reference_id', 'line_items[0][price]', 'automatic_tax[enabled]', 'allow_promotion_codes']
      .map(k => [k, create.body.get(k)]))).toEqual({
      mode: 'setup', currency: 'usd', customer: 'cus_new', billing_address_collection: 'required', 'metadata[account_id]': 'acct-9', 'metadata[checkout_id]': 'chk-1',
      'metadata[plan]': 'standard', 'metadata[automatic_tax]': 'true', 'setup_intent_data[metadata][account_id]': 'acct-9', client_reference_id: 'chk-1',
      'line_items[0][price]': null, 'automatic_tax[enabled]': null, allow_promotion_codes: null });
    expect(create.body.get('custom_text[submit][message]')).toBe("You'll be charged $24.95 per month plus any tax once your subscription starts.");
    expect(stripe.calls.find(c => c.path === '/v1/customers').body.get('email')).toBe('owner@example.com');
    expect(create.headers['Idempotency-Key']).toBe('reviewnudge-checkout-chk-1');
    expect(create.headers['Stripe-Version']).toBe('2026-06-24.dahlia');
  });

  it('refuse a plan whose price isn\'t right', async () => {
    await expect(make(fakeStripe({ price: { id: 'p', active: false } })).subscriptionCheckout({ plan: 'standard', checkoutId: 'chk-2' })).rejects.toMatchObject({ code: 'invalid_plan_price' });
    await expect(make(fakeStripe({ price: { id: 'p', active: true, type: 'recurring', recurring: {}, unit_amount: 999, currency: 'usd' } })).planPrice('standard'))
      .rejects.toThrow(/isn't 2495 cents/);
    await expect(make(fakeStripe()).planPrice('gold')).rejects.toThrow(/No price is configured for plan gold/);
  });

  it('open the customer portal, straight to cancelling when asked, and change subscriptions', async () => {
    const stripe = fakeStripe();
    const payments = make(stripe);
    expect(await payments.portal({ customerId: 'cus_1', returnUrl: 'https://app/billing', cancelSubscriptionId: 'sub_1' })).toEqual({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/x' });
    const portal = stripe.calls.find(c => c.path === '/v1/billing_portal/sessions').body;
    expect([portal.get('configuration'), portal.get('flow_data[type]'), portal.get('flow_data[subscription_cancel][subscription]')]).toEqual(['bpc_1', 'subscription_cancel', 'sub_1']);
    const later = await payments.cancelSubscriptionAtPeriodEnd('sub_1');
    expect([later.providerSubscriptionId, later.cancelAtPeriodEnd, later.accountId, later.plan]).toEqual(['sub_1', true, 't-legacy', 'founding']);
    expect(later.currentPeriodEndsAt).toBe(new Date(1_800_086_400_000).toISOString());
    expect((await payments.cancelSubscriptionNow('sub_1')).type).toBe('customer.subscription.deleted');
  });

  it('verify and normalize provider events, reading the older metadata names too', () => {
    const payments = make(fakeStripe());
    const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: { id: 'in_1', amount_paid: 2495, currency: 'usd', customer: 'cus_1',
      parent: { subscription_details: { subscription: 'sub_1', metadata: { tenant_id: 't-1', checkout_request_id: 'chk-1', pricing_tier: 'standard' } } } } } });
    const t = Math.floor(NOW / 1000);
    const sig = createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
    expect(payments.event(body, { 'stripe-signature': `t=${t},v1=${'0'.repeat(64)}` })).toBeNull();
    const event = payments.event(body, { 'stripe-signature': `t=${t},v1=${'0'.repeat(64)},v1=${sig}` });
    expect(event).toMatchObject({ type: 'invoice.paid', accountId: 't-1', checkoutId: 'chk-1', plan: 'standard', providerSubscriptionId: 'sub_1',
      providerInvoiceId: 'in_1', amountCents: 2495, paymentCollected: true, providerCustomerId: 'cus_1' });
    expect(normalizeStripeEvent({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', client_reference_id: 'chk-2', payment_status: 'paid', metadata: { account_id: 'a-2', plan: 'pro' } } } }))
      .toMatchObject({ accountId: 'a-2', checkoutId: 'chk-2', plan: 'pro', subscriptionStatus: 'active', providerSessionId: 'cs_1' });
  });
});

describe('subscription access', () => {
  const rules = { trialDays: 7, trialWarningDays: 2, trialGraceDays: 3 };
  const at = iso => new Date(iso);
  it('moves from trial to warning to grace to restricted; a subscription is active; a lapsed one is restricted', () => {
    const account = { createdAt: '2026-11-01T09:00:00Z', timeZone: 'America/Denver' };
    expect(subscriptionAccess(account, rules, at('2026-11-02T12:00:00Z')).state).toBe('trial');
    expect(subscriptionAccess(account, rules, at('2026-11-07T12:00:00Z')).state).toBe('trial-warning');
    expect(subscriptionAccess(account, rules, at('2026-11-09T12:00:00Z')).state).toBe('grace');
    const late = subscriptionAccess(account, rules, at('2026-11-20T12:00:00Z'));
    expect([late.state, late.canWrite]).toEqual(['restricted', false]);
    expect(subscriptionAccess({ ...account, status: 'active' }, rules, at('2026-12-20T12:00:00Z')).state).toBe('active');
    expect(subscriptionAccess({ ...account, status: 'past_due' }, rules, at('2026-11-02T12:00:00Z')).state).toBe('restricted');
  });
  it('can give a trial started in the afternoon one more day', () => {
    const morning = trialExpirationAt('2026-11-01T15:00:00Z', 7, 'America/Denver', { extraDayAfterHour: 12 });
    const afternoon = trialExpirationAt('2026-11-01T20:00:00Z', 7, 'America/Denver', { extraDayAfterHour: 12 });
    expect((afternoon - morning) / 86_400_000).toBe(1);
  });
});

 it('normalizes trial evidence for access decisions without provider payload inspection', () => {
  for (const paymentMethod of ['pm_trial', { id: 'pm_trial' }]) {
    const event = normalizeStripeEvent({ id: 'evt_trial', type: 'customer.subscription.created', data: { object: {
      id: 'sub_trial', status: 'trialing', trial_end: 1_800_086_400, default_payment_method: paymentMethod,
    } } });
    expect(event.trialEndsAt).toBe('2027-01-16T08:00:00.000Z');
    expect(event.defaultPaymentMethodId).toBe('pm_trial');
  }
  const event = normalizeStripeEvent({ type: 'customer.subscription.updated', data: { object: { status: 'trialing' } } });
  expect(event.trialEndsAt).toBeNull();
  expect(event.defaultPaymentMethodId).toBeNull();
});
