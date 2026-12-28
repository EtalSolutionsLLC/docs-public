import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPayments, formEncode, paymentsFromEnv, verifyStripeSignature } from '../src/payments.js';

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

describe('payments', () => {
  it('is off without a secret key, and refuses an unknown provider', () => {
    expect(createPayments({ secretKey: '' })).toBeNull();
    expect(paymentsFromEnv({})).toBeNull();
    expect(() => createPayments({ provider: 'nope', secretKey: 'x' })).toThrow(/Unknown payments provider nope/);
    expect(() => paymentsFromEnv({ PAYMENTS_SECRET_KEY: 'sk_test_x' })).toThrow(/CORP_SERVICES_URL and CORP_SERVICES_TOKEN are required/);
    const fromEnv = paymentsFromEnv({ PAYMENTS_SECRET_KEY: 'sk_test_x', APP_SLUG: 'Cow Pie', CORP_SERVICES_URL: 'https://corp-services.example', CORP_SERVICES_TOKEN: 'cowpie.secret' });
    expect([fromEnv.provider, fromEnv.screens]).toEqual(['stripe', true]);
  });

  it("encodes Stripe's nested form fields", () => {
    expect(decodeURIComponent(formEncode({ a: 1, metadata: { k: 'v' }, line_items: [{ price: 'p', quantity: 1 }] }).toString()))
      .toBe('a=1&metadata[k]=v&line_items[0][price]=p&line_items[0][quantity]=1');
  });

  it('keeps one product per key and one current price per tier, archiving the old', async () => {
    const calls = [];
    let product = false;
    const fetchImpl = async (url, init) => {
      const { pathname, search } = new URL(url);
      calls.push([init.method, pathname + search, init.body ?? '']);
      if (pathname === '/v1/products/cowpie_angry-pie' && init.method === 'GET') return product ? json({}) : json({ error: { message: 'No such product' } }, 404);
      if (pathname === '/v1/products') { product = true; return json({ id: 'cowpie_angry-pie' }); }
      if (pathname === '/v1/prices' && init.method === 'GET' && search.includes('lookup_keys')) return json({ data: [] });
      if (pathname === '/v1/prices' && init.method === 'POST') return json({ id: 'price_new' });
      if (pathname === '/v1/prices') return json({ data: [{ id: 'price_old', metadata: { tier: 'regular' } }, { id: 'price_new', metadata: { tier: 'regular' } }] });
      return json({});
    };
    const payments = createPayments({ secretKey: 'sk_test_x', productPrefix: 'cowpie', fetchImpl });
    expect(await payments.price({ key: 'angry-pie', name: 'Angry Pie', tier: 'regular', cents: 500, taxCode: 'txcd_10000000' })).toBe('price_new');
    const decoded = calls.map(([m, p, b]) => [m, p, decodeURIComponent(b)]);
    expect(decoded.some(([m, p, b]) => m === 'POST' && p === '/v1/products' && b.includes('id=cowpie_angry-pie') && b.includes('active=true') && b.includes('tax_code=txcd_10000000'))).toBe(true);
    expect(decoded.some(([m, p, b]) => m === 'POST' && p === '/v1/prices' && b.includes('lookup_key=cowpie_angry-pie_regular_usd_500'))).toBe(true);
    expect(decoded.some(([m, p, b]) => m === 'POST' && p === '/v1/prices' && b.includes('transfer_lookup_key=true')), 'an archived price hands over its key').toBe(true);
    expect(decoded.some(([m, p, b]) => m === 'POST' && p === '/v1/prices/price_old' && b === 'active=false')).toBe(true);
    await expect(payments.price({ key: 'x', name: 'X', cents: 4.5 })).rejects.toThrow(/whole number/);
  });

  it('makes the whole catalog entry: the product with its uploaded picture and a price per tier', async () => {
    const calls = [];
    let stored = null;
    const fetchImpl = async (url, init) => {
      const { host, pathname, search } = new URL(url);
      calls.push([init.method, host + pathname + search, init.body]);
      if (pathname === '/v1/products/cowpie_angry-pie' && init.method === 'GET') return stored ? json(stored) : json({ error: { message: 'No such product' } }, 404);
      if (pathname.startsWith('/v1/products') && init.method === 'POST') {
        const body = new URLSearchParams(init.body);
        stored = { images: [body.get('images[0]')], metadata: { image_sha256: body.get('metadata[image_sha256]') } };
        return json({ id: 'cowpie_angry-pie' });
      }
      if (host === 'files.stripe.com') return json({ id: 'file_1' });
      if (pathname === '/v1/file_links') return json({ url: 'https://files.stripe.com/links/abc' });
      if (pathname === '/v1/prices' && search.includes('lookup_keys')) return json({ data: [] });
      if (pathname === '/v1/prices' && init.method === 'POST') return json({ id: `price_${new URLSearchParams(init.body).get('metadata[tier]')}` });
      return json({ data: [] });
    };
    const payments = createPayments({ secretKey: 'sk_test_x', productPrefix: 'cowpie', fetchImpl });
    const entry = {
      key: 'angry-pie', name: 'Angry Pie', description: 'Brushstrokes with a temper.', taxCode: 'txcd_10000000',
      imageBytes: { bytes: Buffer.from('jpeg bytes'), type: 'image/jpeg' },
      tiers: [{ tier: 'first', cents: 1000, label: '#1' }, { tier: 'regular', cents: 500, label: '#2-9' }, { tier: 'last', cents: 800, label: '#10' }],
    };
    expect(await payments.catalogItem(entry)).toEqual({ productId: 'cowpie_angry-pie', prices: { first: 'price_first', regular: 'price_regular', last: 'price_last' } });
    const upload = calls.find(([, where]) => where === 'files.stripe.com/v1/files');
    expect(upload[2].get('purpose')).toBe('product_image');
    const created = new URLSearchParams(calls.find(([m, where]) => m === 'POST' && where === 'api.stripe.com/v1/products')[2]);
    expect(created.get('images[0]')).toBe('https://files.stripe.com/links/abc');
    expect(created.get('description')).toBe('Brushstrokes with a temper.');
    const nicknames = calls.filter(([m, where]) => m === 'POST' && where === 'api.stripe.com/v1/prices').map(([, , b]) => new URLSearchParams(b).get('nickname'));
    expect(nicknames).toEqual(['Angry Pie · #1', 'Angry Pie · #2-9', 'Angry Pie · #10']);

    calls.length = 0;
    await payments.catalogItem(entry);
    expect(calls.some(([, where]) => where.startsWith('files.stripe.com')), 'the same picture is not uploaded again').toBe(false);
    await payments.catalogItem({ ...entry, imageBytes: { bytes: Buffer.from('new art'), type: 'image/jpeg' } });
    expect(calls.some(([, where]) => where.startsWith('files.stripe.com')), 'a changed picture is uploaded').toBe(true);
  });

  it('opens a checkout and reads its payment in the neutral shape', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push([new URL(url).pathname, init.body ?? '']);
      if (init.method === 'POST') return json({ id: 'cs_test_abcdefghijkl', url: 'https://checkout.stripe.com/c/pay/x' });
      return json({ id: 'cs_test_abcdefghijkl', payment_status: 'paid', status: 'complete', amount_total: 535, total_details: { amount_tax: 35 },
        customer_details: { email: 'b@example.com', name: 'Jane Doe', address: { country: 'US', state: 'UT' } }, payment_intent: 'pi_1' });
    };
    const payments = createPayments({ secretKey: 'sk_test_x', fetchImpl, now: () => 1_800_000_000_000 });
    const session = await payments.checkout({ priceId: 'price_1', successUrl: 'https://s/ok', cancelUrl: 'https://s/no', metadata: { order_id: '7' }, submitMessage: 'Thanks',
      reference: 'order-7',
      look: { automatic_tax: { enabled: true }, branding_settings: { button_color: '#000000' } } });
    expect(session).toEqual({ id: 'cs_test_abcdefghijkl', url: 'https://checkout.stripe.com/c/pay/x' });
    const body = decodeURIComponent(calls[0][1]);
    expect(body).toContain('metadata[order_id]=7');
    expect(body).toContain('payment_intent_data[capture_method]=manual');
    expect(body).toContain('metadata[screening_ref]=order-7');
    expect(body).toContain('billing_address_collection=required');
    expect(body).toContain(`expires_at=${1_800_000_000 + 1860}`);
    expect(body).toContain('custom_text[submit][message]=Thanks');
    expect(body).toContain('ui_mode=hosted_page');
    expect(body).toContain('automatic_tax[enabled]=true');
    expect(body).toContain('branding_settings[button_color]=#000000');
    expect(await payments.payment('cs_test_abcdefghijkl')).toEqual({ id: 'cs_test_abcdefghijkl', paid: true, status: 'complete', email: 'b@example.com', name: 'Jane Doe', billingName: 'Jane Doe', country: 'US', region: 'UT', amountCents: 500, taxCents: 35, totalCents: 535, paymentRef: 'pi_1' });
    expect(await payments.payment('not-a-checkout')).toBeNull();
  });

  it('accepts a notification only with a valid, recent signature', () => {
    const t = 1_800_000_000;
    const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_abcdefghijkl' } } });
    const sign = (secret, at = t) => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
    const payments = createPayments({ secretKey: 'sk_test_x', webhookSecret: 'whsec_x', now: () => t * 1000 });
    expect(payments.notification(body, { 'stripe-signature': sign('whsec_x') })).toEqual({ checkoutId: 'cs_test_abcdefghijkl' });
    expect(payments.notification(body, { 'stripe-signature': sign('whsec_other') })).toBeNull();
    expect(payments.notification(body, {})).toBeNull();
    expect(verifyStripeSignature(body, sign('whsec_x', t - 600), 'whsec_x', { now: () => t * 1000 })).toBe(false);
    const other = JSON.stringify({ type: 'invoice.paid', data: { object: {} } });
    const otherSig = `t=${t},v1=${createHmac('sha256', 'whsec_x').update(`${t}.${other}`).digest('hex')}`;
    expect(payments.notification(other, { 'stripe-signature': otherSig })).toEqual({});
    const expired = JSON.stringify({ type: 'checkout.session.expired', data: { object: { id: 'cs_test_abcdefghijkl' } } });
    const expiredSig = `t=${t},v1=${createHmac('sha256', 'whsec_x').update(`${t}.${expired}`).digest('hex')}`;
    expect(payments.notification(expired, { 'stripe-signature': expiredSig })).toEqual({ expiredCheckoutId: 'cs_test_abcdefghijkl' });
  });

  it('expires an unpaid checkout, and says so only when it can no longer be paid', async () => {
    const calls = [];
    const sessions = { cs_test_openopenopen: 'open', cs_test_paidpaidpaid: 'complete', cs_test_gonegonegone: 'expired' };
    const fetchImpl = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method} ${path}`);
      const id = path.split('/')[4];
      if (path.endsWith('/expire')) {
        return sessions[id] === 'open' ? json({ id, status: 'expired' }) : json({ error: { message: 'not open' } }, 400);
      }
      return json({ id, status: sessions[id] });
    };
    const payments = createPayments({ secretKey: 'sk_test_x', fetchImpl });
    expect(await payments.expireCheckout('cs_test_openopenopen')).toEqual({ expired: true });
    expect(calls).toEqual(['POST /v1/checkout/sessions/cs_test_openopenopen/expire']);
    expect(await payments.expireCheckout('cs_test_paidpaidpaid')).toEqual({ expired: false });
    expect(await payments.expireCheckout('cs_test_gonegonegone')).toEqual({ expired: true });
    expect(await payments.expireCheckout('not-a-checkout')).toEqual({ expired: false });
  });
});
