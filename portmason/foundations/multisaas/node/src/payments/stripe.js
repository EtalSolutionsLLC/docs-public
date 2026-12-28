// The Stripe provider for payments (see ../payments.js): Stripe Checkout for one-time purchases and
// subscriptions, Stripe Billing, the customer portal and verified webhooks. It talks to Stripe's REST
// API directly (no SDK) with the secret key; PAYMENTS_API_VERSION pins the API version.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const API = 'https://api.stripe.com/v1';
const FILES = 'https://files.stripe.com/v1';

// Stripe's form encoding, with nested keys: { metadata: { a: 1 } } -> metadata[a]=1.
export function formEncode(value, prefix = '', out = new URLSearchParams()) {
  if (Array.isArray(value)) value.forEach((item, index) => formEncode(item, `${prefix}[${index}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) formEncode(item, prefix ? `${prefix}[${key}]` : key, out);
  } else if (value !== undefined && value !== null) out.append(prefix, String(value));
  return out;
}

// Stripe's webhook signature: "t=<time>,v1=<hmac>[,v1=<hmac>…]" over "<time>.<raw body>", within the
// tolerance (five minutes by default). Any v1 may match: Stripe sends more than one while a secret rotates.
export function verifyStripeSignature(rawBody, header, secret, { now = Date.now, toleranceSeconds = 300 } = {}) {
  if (!secret || !header) return false;
  const parts = String(header).split(',').map(part => part.trim().split('='));
  const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
  if (!Number.isFinite(timestamp) || Math.abs(now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  return parts.filter(([key, value]) => key === 'v1' && value).some(([, value]) => {
    const given = Buffer.from(value, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const id = value => (typeof value === 'string' ? value : value?.id ?? null);
const isoFromUnix = value => (Number(value) > 0 ? new Date(Number(value) * 1000).toISOString() : null);
const integerOrNull = value => (value === null || value === undefined || value === '' || !Number.isSafeInteger(Number(value)) ? null : Number(value));

// A provider-neutral subscription event (or subscription state) from a Stripe event. Metadata names:
// account_id, checkout_id and plan, also read under the older tenant_id, checkout_request_id and
// pricing_tier, so subscriptions made before still map to their accounts.
export function normalizeStripeEvent(event) {
  const object = event?.data?.object || {};
  const type = String(event?.type || '');
  const metadata = { ...(object.parent?.subscription_details?.metadata || {}), ...(object.metadata || {}) };
  const subscriptionObject = type.startsWith('customer.subscription.') ? object : null;
  const pick = (...names) => names.map(name => metadata[name] ?? subscriptionObject?.metadata?.[name]).find(Boolean) || null;
  const cancelAt = isoFromUnix(subscriptionObject?.cancel_at);
  const periodEnd = subscriptionObject?.current_period_end ?? subscriptionObject?.items?.data?.[0]?.current_period_end;
  const amountPaidCents = integerOrNull(object.amount_paid);
  const amountDueCents = integerOrNull(object.amount_due);
  const amountTotalCents = integerOrNull(object.amount_total ?? object.total);
  const invoiceEvent = type.startsWith('invoice.');
  const checkoutEvent = type.startsWith('checkout.session.');
  return {
    provider: 'stripe',
    providerEventId: event?.id ?? null,
    type,
    accountId: pick('account_id', 'tenant_id'),
    checkoutId: pick('checkout_id', 'checkout_request_id') || (checkoutEvent ? object.client_reference_id ?? null : null),
    plan: pick('plan', 'pricing_tier'),
    providerSessionId: checkoutEvent ? object.id : null,
    providerInvoiceId: invoiceEvent ? object.id : id(object.invoice),
    checkoutUrl: type === 'checkout.session.created' ? object.url ?? null : null,
    providerCustomerId: id(object.customer),
    providerSubscriptionId: subscriptionObject?.id || id(object.subscription) || id(object.parent?.subscription_details?.subscription),
    subscriptionStatus: subscriptionObject?.status || (type === 'checkout.session.completed' && object.payment_status === 'paid' ? 'active' : null),
    amountCents: invoiceEvent ? amountPaidCents : (amountTotalCents ?? amountPaidCents),
    amountPaidCents,
    amountDueCents,
    amountTotalCents,
    paymentCollected: invoiceEvent ? Number(amountPaidCents) > 0 : false,
    currency: object.currency || null,
    currentPeriodEndsAt: isoFromUnix(periodEnd) || cancelAt,
    cancelAtPeriodEnd: subscriptionObject ? Boolean(subscriptionObject.cancel_at_period_end || cancelAt) : undefined,
    canceledAt: isoFromUnix(subscriptionObject?.canceled_at),
    trialEndsAt: isoFromUnix(subscriptionObject?.trial_end),
    defaultPaymentMethodId: id(subscriptionObject?.default_payment_method),
    payload: event,
  };
}

// A subscription's current state as the same neutral event (for reconciliation).
export function normalizeStripeSubscription(subscription, { accountId = null } = {}) {
  const updated = subscription?.updated || subscription?.created || Math.floor(Date.now() / 1000);
  const status = String(subscription?.status || '').toLowerCase();
  const type = status === 'canceled' ? 'customer.subscription.deleted'
    : status === 'paused' ? 'customer.subscription.paused' : 'customer.subscription.updated';
  return normalizeStripeEvent({
    id: `stripe.subscription.sync.${subscription?.id || 'unknown'}.${updated}`,
    type,
    data: { object: { ...subscription, metadata: { ...(subscription?.metadata || {}), ...(accountId ? { account_id: accountId } : {}) } } },
  });
}

// The mode a Stripe secret key belongs to: sk_live_ / rk_live_ keys are live, the rest test.
export const stripeKeyMode = secretKey => (/^(sk|rk)_live_/.test(String(secretKey ?? '')) ? 'live' : 'test');

// What's wrong with Stripe settings: the key must be a secret or restricted key for the mode.
export function stripeSettingsErrors({ mode, secretKey }) {
  return secretKey && !new RegExp(`^(sk|rk)_${mode}_`).test(secretKey)
    ? [`PAYMENTS_SECRET_KEY must be a ${mode} key (PAYMENTS_MODE=${mode})`] : [];
}

function planError(message) {
  const error = new Error(message);
  error.code = 'invalid_plan_price';
  return error;
}

const safeKey = text => String(text).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');

export function createStripePayments({ secretKey, webhookSecret = '', productPrefix = 'app', fetchImpl = globalThis.fetch, now = Date.now,
  apiVersion = '', requestTimeoutMs = 20_000, webhookToleranceSeconds = 300, currency = 'usd', plans = {}, portalConfigurationId = '' }) {
  async function send(url, init, { idempotencyKey } = {}) {
    const response = await fetchImpl(url, { ...init, headers: { Authorization: `Bearer ${secretKey}`,
      ...(apiVersion && { 'Stripe-Version': apiVersion }), ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }), ...init.headers },
      signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error?.message || `Stripe answered ${response.status}`);
      error.status = response.status;
      error.code = payload.error?.code;
      throw error;
    }
    return payload;
  }

  const stripe = (method, path, body, options) => send(`${API}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {},
    body: body ? formEncode(body).toString() : undefined,
  }, options);

  // A plan's Stripe price, checked against the plan's settings: active, recurring, a fixed positive
  // amount in the configured currency (and the configured amount, when given).
  async function planPrice(planId) {
    const plan = plans[planId];
    if (!plan?.priceId) throw planError(`No price is configured for plan ${planId}`);
    const price = await stripe('GET', `/prices/${encodeURIComponent(plan.priceId)}`);
    const amountCents = integerOrNull(price.unit_amount);
    if (price.active !== true) throw planError(`The ${planId} plan's price is inactive`);
    if (price.type !== 'recurring' || !price.recurring) throw planError(`The ${planId} plan's price is not recurring`);
    if (amountCents === null || amountCents <= 0) throw planError(`The ${planId} plan's price has no fixed positive amount`);
    if (String(price.currency).toLowerCase() !== currency) throw planError(`The ${planId} plan's price isn't in ${currency}`);
    if (plan.amountCents != null && amountCents !== plan.amountCents) throw planError(`The ${planId} plan's price isn't ${plan.amountCents} cents`);
    if (currency === 'usd' && amountCents < 50) throw planError(`The ${planId} plan's price is below the minimum card charge`);
    return Object.freeze({ plan: planId, priceId: price.id, amountCents, currency, interval: price.recurring.interval });
  }

  const subscriptionPath = subscriptionId => {
    if (!subscriptionId) throw new Error('A subscription id is required');
    return `/subscriptions/${encodeURIComponent(subscriptionId)}`;
  };

  // Uploads an image to Stripe as a product image and returns its public Stripe link, so product
  // pictures don't depend on the app being reachable from the internet.
  async function uploadImage({ bytes, type = 'image/jpeg', name = 'product.jpg' }) {
    const form = new FormData();
    form.append('purpose', 'product_image');
    form.append('file', new Blob([bytes], { type }), name);
    const file = await send(`${FILES}/files`, { method: 'POST', body: form });
    return (await stripe('POST', '/file_links', { file: file.id })).url;
  }

  // Whether the product already has these fields, so an unchanged product isn't written again.
  function sameProduct(existing, fields) {
    return existing.name === fields.name && existing.active === true
      && (fields.description === undefined || existing.description === fields.description)
      && (!fields.images || JSON.stringify(existing.images ?? []) === JSON.stringify(fields.images))
      && (!fields.tax_code || existing.tax_code === fields.tax_code)
      && Object.entries(fields.metadata).every(([k, v]) => existing.metadata?.[k] === v);
  }

  // One product per key. imageBytes ({ bytes, type, name }) is uploaded to Stripe, again only when
  // the picture changed (its hash is kept in the product's metadata); image is a public URL instead.
  async function product({ key, name, description, image, imageBytes, taxCode }) {
    const id = `${safeKey(productPrefix)}_${safeKey(key)}`.slice(0, 64);
    let existing = null;
    try {
      existing = await stripe('GET', `/products/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const metadata = { key };
    let images = image ? [image] : null;
    if (imageBytes?.bytes) {
      metadata.image_sha256 = createHash('sha256').update(imageBytes.bytes).digest('hex');
      images = existing?.metadata?.image_sha256 === metadata.image_sha256 && existing.images?.length
        ? existing.images : [await uploadImage({ ...imageBytes, name: imageBytes.name || `${safeKey(key)}.jpg` })];
    }
    const fields = { name, active: true, description: description || undefined, ...(images && { images }), metadata, ...(taxCode && { tax_code: taxCode }) };
    if (!existing) await stripe('POST', '/products', { id, ...fields });
    else if (!sameProduct(existing, fields)) await stripe('POST', `/products/${encodeURIComponent(id)}`, fields);
    return id;
  }

  // The product's current price for a tier, found by a lookup key that includes the amount: a new
  // amount makes a new price and archives the tier's old one.
  async function tierPrice(productId, { key, name, tier = 'default', label, cents, currency = 'usd' }) {
    if (!Number.isInteger(cents) || cents < 0) throw new TypeError('price needs cents as a whole number');
    const lookupKey = `${productId}_${safeKey(tier)}_${currency}_${cents}`.slice(0, 200);
    const nickname = `${name} · ${label || tier}`;
    const found = (await stripe('GET', `/prices?active=true&lookup_keys[]=${encodeURIComponent(lookupKey)}`)).data?.[0];
    if (found) {
      if (found.nickname !== nickname) await stripe('POST', `/prices/${found.id}`, { nickname });
      return found.id;
    }
    // transfer_lookup_key: an archived price (an amount used before) gives up its key to the new one.
    const created = await stripe('POST', '/prices', {
      product: productId, currency, unit_amount: cents, lookup_key: lookupKey, transfer_lookup_key: true,
      nickname, metadata: { key, tier },
    });
    const older = await stripe('GET', `/prices?active=true&product=${encodeURIComponent(productId)}&limit=100`);
    for (const old of older.data ?? []) {
      if (old.id !== created.id && old.metadata?.tier === tier) await stripe('POST', `/prices/${old.id}`, { active: false });
    }
    return created.id;
  }

  return {
    provider: 'stripe',
    async price({ key, name, description, image, imageBytes, tier = 'default', cents, currency = 'usd', taxCode }) {
      if (!Number.isInteger(cents) || cents < 0) throw new TypeError('price needs cents as a whole number');
      const productId = await product({ key, name, description, image, imageBytes, taxCode });
      return tierPrice(productId, { key, name, tier, cents, currency });
    },

    // The whole catalog entry at once: the product (with its picture) and a current price for every
    // tier ([{ tier, cents, label }]). Returns { productId, prices: { <tier>: priceId } }.
    async catalogItem({ key, name, description, image, imageBytes, taxCode, currency = 'usd', tiers = [] }) {
      const productId = await product({ key, name, description, image, imageBytes, taxCode });
      // Each tier only ever archives its own older prices, so the tiers can be checked side by side.
      const ids = await Promise.all(tiers.map(entry => tierPrice(productId, { key, name, currency, ...entry })));
      return { productId, prices: Object.fromEntries(tiers.map((entry, i) => [entry.tier, ids[i]])) };
    },

    // look: further Checkout Session fields from Stripe's Checkout Studio (branding_settings,
    // automatic_tax, billing_address_collection, ...), passed through as they are.
    // The buyer's name and billing address are always collected, and the card is only authorized
    // (manual capture): payments.settle() screens them and captures only if they are clear.
    async checkout({ priceId, quantity = 1, successUrl, cancelUrl, locale = 'auto', metadata = {}, description, submitMessage, expiresInSeconds = 31 * 60, look = {}, reference = '' }) {
      metadata = { ...metadata, ...(reference && { screening_ref: String(reference) }) };
      const session = await stripe('POST', '/checkout/sessions', {
        ...look,
        ui_mode: 'hosted_page',
        mode: 'payment',
        line_items: [{ price: priceId, quantity }],
        success_url: successUrl,
        cancel_url: cancelUrl,
        expires_at: Math.floor(now() / 1000) + Math.max(30 * 60, expiresInSeconds),
        locale,
        metadata,
        payment_intent_data: { metadata, capture_method: 'manual', ...(description && { description }) },
        ...(submitMessage && { custom_text: { submit: { message: submitMessage } } }),
        billing_address_collection: 'required',
      });
      return { id: session.id, url: session.url };
    },

    async payment(id) {
      if (!/^cs_(test|live)_\w{10,250}$/.test(String(id))) return null;
      const session = await stripe('GET', `/checkout/sessions/${encodeURIComponent(id)}`);
      return { id: session.id, paid: session.payment_status === 'paid', status: session.status,
        email: session.customer_details?.email ?? '',
        // Who paid and where they're billed, for sanctions screening.
        name: session.customer_details?.individual_name || session.customer_details?.name || '',
        billingName: session.customer_details?.name || '',
        country: session.customer_details?.address?.country ?? '', region: session.customer_details?.address?.state ?? '',
        // amountCents is what was paid for the goods, before tax: the price the app charged.
        amountCents: session.amount_total - (session.total_details?.amount_tax ?? 0),
        taxCents: session.total_details?.amount_tax ?? 0, totalCents: session.amount_total,
        paymentRef: session.payment_intent ?? null };
    },

    refund: paymentRef => stripe('POST', '/refunds', { payment_intent: paymentRef }),

    // An authorized one-time payment, for settling: its state, who is billed, and the screening it
    // carries. status: 'authorized' (waiting to be captured), 'captured', 'released' or 'other'.
    async authorization(id) {
      if (!/^cs_(test|live)_\w{10,250}$/.test(String(id))) return null;
      const session = await stripe('GET', `/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`);
      const intent = session.payment_intent && typeof session.payment_intent === 'object' ? session.payment_intent : null;
      const status = { requires_capture: 'authorized', succeeded: 'captured', canceled: 'released' }[intent?.status] ?? 'other';
      return { id: session.id, status, paymentRef: intent?.id ?? null, ...billedTo(session),
        screeningRef: session.metadata?.screening_ref ?? '', billingScreeningId: intent?.metadata?.billing_screening_id ?? '' };
    },
    capture: paymentRef => stripe('POST', `/payment_intents/${encodeURIComponent(paymentRef)}/capture`),
    releaseAuthorization: paymentRef => stripe('POST', `/payment_intents/${encodeURIComponent(paymentRef)}/cancel`),
    tagPayment: (paymentRef, tags) => stripe('POST', `/payment_intents/${encodeURIComponent(paymentRef)}`, { metadata: tags }),

    // A completed subscription checkout (card saved, nothing charged), for settling: who is billed,
    // the saved card, the screening it carries, and the subscription once created.
    async subscriptionSetup(id) {
      const query = ['setup_intent', 'setup_intent.payment_method'].map(e => `expand[]=${encodeURIComponent(e)}`).join('&');
      const session = await stripe('GET', `/checkout/sessions/${encodeURIComponent(id)}?${query}`);
      const intent = session.setup_intent && typeof session.setup_intent === 'object' ? session.setup_intent : null;
      const method = intent?.payment_method && typeof intent.payment_method === 'object' ? intent.payment_method : null;
      const billed = billedTo(session);
      return { id: session.id, complete: session.status === 'complete' && intent?.status === 'succeeded',
        customerId: session.customer ?? null, setupIntentId: intent?.id ?? null, paymentMethodId: method?.id ?? intent?.payment_method ?? null,
        name: billed.name || method?.billing_details?.name || '', country: billed.country || method?.billing_details?.address?.country || '',
        region: billed.region || method?.billing_details?.address?.state || '',
        plan: session.metadata?.plan ?? '', accountId: session.metadata?.account_id ?? '', checkoutId: session.metadata?.checkout_id ?? '',
        automaticTax: session.metadata?.automatic_tax === 'true', screeningRef: session.metadata?.screening_ref ?? session.client_reference_id ?? '',
        billingScreeningId: intent?.metadata?.billing_screening_id ?? '', subscriptionId: intent?.metadata?.subscription_id ?? null };
    },
    tagSetup: (setupIntentId, tags) => stripe('POST', `/setup_intents/${encodeURIComponent(setupIntentId)}`, { metadata: tags }),

    // The subscription, created only after screening, charging the saved card now. A first payment
    // that fails or needs the subscriber present is an error (nothing is left half-made). Safe to
    // repeat: one subscription per checkout.
    async subscribe({ setup }) {
      const price = await planPrice(setup.plan);
      const tags = { account_id: setup.accountId, checkout_id: setup.checkoutId, plan: setup.plan };
      const subscription = await stripe('POST', '/subscriptions', {
        customer: setup.customerId,
        items: [{ price: price.priceId }],
        default_payment_method: setup.paymentMethodId,
        payment_behavior: 'error_if_incomplete',
        off_session: true,
        metadata: tags,
        ...(setup.automaticTax && { automatic_tax: { enabled: true } }),
      }, { idempotencyKey: `${safeKey(productPrefix)}-subscribe-${setup.id}` });
      return normalizeStripeSubscription(subscription, { accountId: setup.accountId });
    },

    // Closes an unpaid checkout so it can no longer be paid. { expired: true } when it is closed now
    // (or already was, unpaid); { expired: false } when it was paid, or isn't a checkout.
    async expireCheckout(id) {
      if (!/^cs_(test|live)_\w{10,250}$/.test(String(id))) return { expired: false };
      const path = `/checkout/sessions/${encodeURIComponent(id)}`;
      try {
        await stripe('POST', `${path}/expire`);
        return { expired: true };
      } catch (error) {
        // Stripe refuses to expire a session that is no longer open: complete (paid) or already expired.
        if (error.status !== 400) throw error;
        const session = await stripe('GET', path);
        return { expired: session.status === 'expired' };
      }
    },

    // ------------------------------------------------------------------ subscriptions
    plans,
    planPrice,

    // A hosted checkout for a plan that saves the subscriber's card and billing details without
    // charging anything: payments.settleSubscription() screens them and only then creates the
    // subscription (and its first payment). accountId (the app's customer: tenant, workspace, user)
    // and checkoutId (the app's own checkout record) travel as metadata on the session and the
    // subscription. look: Checkout fields for the page (branding_settings, custom_text, ...);
    // automatic_tax applies to the subscription.
    async subscriptionCheckout({ plan, accountId, checkoutId, customerId, email, successUrl, cancelUrl, expiresAt, locale = 'auto', metadata = {}, idempotencyKey, look = {} }) {
      const price = await planPrice(plan);
      const { automatic_tax: automaticTax, allow_promotion_codes: _promo, discounts: _discounts, ...page } = look;
      // Card-saving pages show no price, so say what the subscription will charge.
      const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: price.currency.toUpperCase() }).format(price.amountCents / 100);
      const priceNote = `You'll be charged ${amount} per ${price.interval}${automaticTax?.enabled ? ' plus any tax' : ''} once your subscription starts.`;
      const tags = { ...metadata, account_id: accountId, checkout_id: checkoutId, plan, screening_ref: checkoutId,
        ...(automaticTax?.enabled && { automatic_tax: 'true' }) };
      const key = idempotencyKey || (checkoutId ? `${safeKey(productPrefix)}-checkout-${checkoutId}` : undefined);
      const customer = customerId || (await stripe('POST', '/customers', { email, metadata: { account_id: accountId } },
        { idempotencyKey: key && `${key}-customer` })).id;
      const session = await stripe('POST', '/checkout/sessions', {
        ...page,
        ui_mode: 'hosted_page',
        mode: 'setup',
        currency,
        client_reference_id: checkoutId,
        customer,
        customer_update: { address: 'auto', name: 'auto' },
        billing_address_collection: 'required',
        success_url: successUrl,
        cancel_url: cancelUrl,
        expires_at: expiresAt ? Math.floor(new Date(expiresAt).getTime() / 1000) : undefined,
        locale,
        metadata: tags,
        setup_intent_data: { metadata: tags },
        custom_text: { ...page.custom_text, submit: page.custom_text?.submit ?? { message: priceNote } },
      }, { idempotencyKey: key });
      return { id: session.id, url: session.url };
    },

    // A checkout session with its subscription and invoice, as the provider has it.
    checkoutSession(sessionId) {
      if (!sessionId) throw new Error('A checkout session id is required');
      const query = ['invoice', 'subscription', 'subscription.latest_invoice'].map(e => `expand[]=${encodeURIComponent(e)}`).join('&');
      return stripe('GET', `/checkout/sessions/${encodeURIComponent(sessionId)}?${query}`);
    },

    invoice(invoiceId) {
      if (!invoiceId) throw new Error('An invoice id is required');
      return stripe('GET', `/invoices/${encodeURIComponent(invoiceId)}`);
    },

    // The provider's customer portal; with cancelSubscriptionId, straight to cancelling it.
    async portal({ customerId, returnUrl, cancelSubscriptionId, completionReturnUrl = returnUrl }) {
      const session = await stripe('POST', '/billing_portal/sessions', {
        customer: customerId,
        return_url: returnUrl,
        configuration: portalConfigurationId || undefined,
        flow_data: cancelSubscriptionId ? {
          type: 'subscription_cancel', subscription_cancel: { subscription: cancelSubscriptionId },
          after_completion: { type: 'redirect', redirect: { return_url: completionReturnUrl } },
        } : undefined,
      });
      return { id: session.id, url: session.url };
    },

    async subscription(subscriptionId, { accountId } = {}) {
      return normalizeStripeSubscription(await stripe('GET', subscriptionPath(subscriptionId)), { accountId });
    },
    async restoreSubscription(subscriptionId, { accountId } = {}) {
      return normalizeStripeSubscription(await stripe('POST', subscriptionPath(subscriptionId), { cancel_at_period_end: false }), { accountId });
    },
    async cancelSubscriptionAtPeriodEnd(subscriptionId, { accountId } = {}) {
      return normalizeStripeSubscription(await stripe('POST', subscriptionPath(subscriptionId), { cancel_at_period_end: true }), { accountId });
    },
    async cancelSubscriptionNow(subscriptionId, { accountId } = {}) {
      return normalizeStripeSubscription(await stripe('DELETE', subscriptionPath(subscriptionId)), { accountId });
    },

    // A signed provider event as a neutral subscription event, or null when its signature doesn't hold.
    event(rawBody, headers = {}) {
      if (!verifyStripeSignature(rawBody, headers['stripe-signature'], webhookSecret, { now, toleranceSeconds: webhookToleranceSeconds })) return null;
      return normalizeStripeEvent(JSON.parse(rawBody));
    },
    normalizeEvent: normalizeStripeEvent,
    normalizeSubscription: normalizeStripeSubscription,

    notification(rawBody, headers = {}) {
      if (!verifyStripeSignature(rawBody, headers['stripe-signature'], webhookSecret, { now, toleranceSeconds: webhookToleranceSeconds })) return null;
      const event = JSON.parse(rawBody);
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) return { checkoutId: event.data.object.id };
      if (event.type === 'checkout.session.expired') return { expiredCheckoutId: event.data.object.id };
      return {};
    },
  };
}

// Who paid and where they're billed, as Checkout collected it.
const billedTo = session => ({
  name: session.customer_details?.individual_name || session.customer_details?.name || '',
  country: session.customer_details?.address?.country ?? '',
  region: session.customer_details?.address?.state ?? '',
});

// The Stripe provider as the payments module loads it: how to create it, which mode a key belongs
// to, and what's wrong with its settings. Every provider supplies the same three.
export const stripeProvider = Object.freeze({ create: createStripePayments, keyMode: stripeKeyMode, settingsErrors: stripeSettingsErrors });
