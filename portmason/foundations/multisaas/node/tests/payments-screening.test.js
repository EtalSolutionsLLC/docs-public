// Sanctions screening in payments: the provider's page collects the buyer's details, and nothing is
// charged until they are screened: a card is only captured, and a subscription only created, on 'allow'.
import { describe, expect, it } from 'vitest';
import { createPayments } from '../src/payments.js';

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function fakeScreening(decide) {
  const calls = [];
  const reviews = {};
  return {
    calls, reviews, configured: true,
    async screen(input) { calls.push(input); const r = decide(input); return { screeningId: r.decision === 'unavailable' ? null : `scr-${calls.length}`, reasons: [], ...r }; },
    async screening(id) { return { decision: 'review', reasons: [{ type: 'name' }], review: reviews[id] ?? null }; },
  };
}

function fakeStripe({ intent = 'requires_capture', billing = { name: 'Jane Doe', address: { country: 'US', state: 'UT' } }, firstPayment = 'ok' } = {}) {
  const state = { calls: [], intentStatus: intent, intentMetadata: {}, setupMetadata: {}, subscriptions: [] };
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    state.calls.push(`${init.method} ${pathname}`);
    const body = init.body ? new URLSearchParams(init.body) : null;
    if (pathname === '/v1/checkout/sessions' && init.method === 'POST') return json({ id: 'cs_test_abcdefghijkl', url: 'https://pay' });
    if (pathname === '/v1/customers') return json({ id: 'cus_1' });
    if (pathname.startsWith('/v1/prices/')) return json({ id: 'price_std', active: true, type: 'recurring', recurring: { interval: 'month' }, unit_amount: 2495, currency: 'usd' });
    if (pathname === '/v1/checkout/sessions/cs_test_abcdefghijkl') {
      return json({ id: 'cs_test_abcdefghijkl', status: 'complete', customer: 'cus_1', customer_details: billing, client_reference_id: 'chk-1',
        metadata: { screening_ref: 'order-7', account_id: 'acct-1', checkout_id: 'chk-1', plan: 'standard' },
        payment_intent: { id: 'pi_1', status: state.intentStatus, metadata: state.intentMetadata },
        setup_intent: { id: 'seti_1', status: 'succeeded', metadata: state.setupMetadata, payment_method: { id: 'pm_1', billing_details: billing } } });
    }
    if (pathname === '/v1/payment_intents/pi_1/capture') { state.intentStatus = 'succeeded'; return json({}); }
    if (pathname === '/v1/payment_intents/pi_1/cancel') { state.intentStatus = 'canceled'; return json({}); }
    if (pathname === '/v1/payment_intents/pi_1') { state.intentMetadata = { billing_screening_id: body.get('metadata[billing_screening_id]') }; return json({}); }
    if (pathname === '/v1/setup_intents/seti_1') {
      for (const [k, v] of body) state.setupMetadata[k.replace(/^metadata\[(.*)\]$/, '$1')] = v;
      return json({});
    }
    if (pathname === '/v1/subscriptions' && init.method === 'POST') {
      if (firstPayment === 'declined') return { ok: false, status: 402, json: async () => ({ error: { message: 'Your card was declined.' } }) };
      state.subscriptions.push(Object.fromEntries(body));
      return json({ id: 'sub_1', status: 'active', customer: 'cus_1', items: { data: [] }, metadata: { account_id: 'acct-1', plan: 'standard' } });
    }
    throw new Error(`unexpected ${init.method} ${pathname}`);
  };
  return { state, fetchImpl };
}

const make = (stripe, screening) => createPayments({ secretKey: 'sk_test_x', fetchImpl: stripe.fetchImpl, screening,
  plans: { standard: { priceId: 'price_std', amountCents: 2495 } }, currency: 'usd' });
const oneTime = extra => ({ priceId: 'p', successUrl: 's', cancelUrl: 'c', reference: 'order-7', ...extra });
const subscription = extra => ({ plan: 'standard', checkoutId: 'chk-1', accountId: 'acct-1', successUrl: 's', cancelUrl: 'c', ...extra });

describe('checkout', () => {
  it('needs no buyer details from the app: Stripe collects the name and billing address, and the card is only authorized', async () => {
    const stripe = fakeStripe();
    const screening = fakeScreening(() => ({ decision: 'deny' }));
    await make(stripe, screening).checkout(oneTime());
    expect(screening.calls).toEqual([], 'nothing to screen before the payment page');
    expect(stripe.state.calls).toEqual(['POST /v1/checkout/sessions']);
  });
});

describe('settling a one-time payment', () => {
  it('captures only billing details screened "allow"; holds reviews until an owner clears them', async () => {
    const stripe = fakeStripe();
    expect(await make(stripe, fakeScreening(() => ({ decision: 'allow' }))).settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'captured' });
    expect(stripe.state.intentStatus).toBe('succeeded');

    const held = fakeStripe();
    const screening = fakeScreening(() => ({ decision: 'review', reasons: [{ type: 'name' }] }));
    const payments = make(held, screening);
    expect(await payments.settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'held', decision: 'review' });
    expect(held.state.intentStatus).toBe('requires_capture');
    expect(held.state.intentMetadata.billing_screening_id).toBe('scr-1');
    expect(await payments.settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'held' }, 'still waiting for the owner');
    expect(screening.calls).toHaveLength(1, 'screened once; then the owner\'s review is looked up');
    screening.reviews['scr-1'] = { decision: 'cleared' };
    expect(await payments.settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'captured' });
  });

  it('releases the hold for a blocked place; holds a list match (funds may have to be blocked) and unavailable screening', async () => {
    const place = fakeStripe();
    expect(await make(place, fakeScreening(() => ({ decision: 'deny', reasons: [{ type: 'place', code: 'IR' }] }))).settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'released' });
    expect(place.state.intentStatus).toBe('canceled');

    const listed = fakeStripe();
    expect(await make(listed, fakeScreening(() => ({ decision: 'deny', reasons: [{ type: 'wallet' }] }))).settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'held', decision: 'deny' });
    expect(listed.state.intentStatus).toBe('requires_capture');

    const down = fakeStripe();
    let decision = 'unavailable';
    const payments = make(down, fakeScreening(() => ({ decision })));
    expect(await payments.settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'held', decision: 'unavailable' });
    expect(down.state.intentMetadata).toEqual({}, 'nothing recorded; screened again next time');
    decision = 'allow';
    expect(await payments.settle('cs_test_abcdefghijkl')).toMatchObject({ action: 'captured' });
  });
});

describe('settling a subscription', () => {
  it('creates the subscription (charging its first payment) only for "allow", once, however often it is settled', async () => {
    const stripe = fakeStripe();
    const payments = make(stripe, fakeScreening(() => ({ decision: 'allow' })));
    await payments.subscriptionCheckout(subscription());
    expect(stripe.state.calls.filter(c => c === 'POST /v1/subscriptions')).toEqual([], 'saving the card charges nothing');
    expect(await payments.settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'active', subscriptionId: 'sub_1' });
    expect(stripe.state.subscriptions[0]).toMatchObject({ customer: 'cus_1', 'items[0][price]': 'price_std', default_payment_method: 'pm_1', off_session: 'true',
      payment_behavior: 'error_if_incomplete', 'metadata[account_id]': 'acct-1' });
    expect(await payments.settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'active', subscriptionId: 'sub_1' });
    expect(stripe.state.subscriptions).toHaveLength(1, 'settling again creates nothing more');
  });

  it('creates nothing for a review until the owner clears it; refuses a blocked place or a confirmed review', async () => {
    const review = fakeStripe();
    const screening = fakeScreening(() => ({ decision: 'review', reasons: [{ type: 'name' }] }));
    const payments = make(review, screening);
    expect(await payments.settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'held', decision: 'review' });
    expect(review.state.subscriptions).toEqual([]);
    screening.reviews['scr-1'] = { decision: 'cleared' };
    expect(await payments.settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'active' });
    expect(screening.calls).toHaveLength(1, 'the owner\'s review was looked up, not screened again');

    const place = fakeStripe();
    expect(await make(place, fakeScreening(() => ({ decision: 'deny', reasons: [{ type: 'place' }] }))).settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'refused' });
    expect(place.state.subscriptions).toEqual([]);

    const confirmed = fakeStripe();
    const s2 = fakeScreening(() => ({ decision: 'review', reasons: [{ type: 'name' }] }));
    const p2 = make(confirmed, s2);
    await p2.settleSubscription('cs_test_abcdefghijkl');
    s2.reviews['scr-1'] = { decision: 'confirmed' };
    expect(await p2.settleSubscription('cs_test_abcdefghijkl')).toMatchObject({ action: 'refused' });
    expect(confirmed.state.subscriptions).toEqual([]);
  });

  it('reports a first payment that fails, creating nothing', async () => {
    const stripe = fakeStripe({ firstPayment: 'declined' });
    expect(await make(stripe, fakeScreening(() => ({ decision: 'allow' }))).settleSubscription('cs_test_abcdefghijkl'))
      .toMatchObject({ action: 'payment_failed', message: expect.stringMatching(/declined/) });
    expect(stripe.state.setupMetadata.subscription_id).toBeUndefined();
  });
});
