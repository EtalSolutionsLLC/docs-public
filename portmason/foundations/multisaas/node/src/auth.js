import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { ACCOUNT_HINT_COOKIE_NAME, createAccountHintCookie } from './account-hint.js';

const SESSION_COOKIE_NAME = 'pm_sid_' + crypto.createHash('sha256').update(String(process.env.STACK || '')).digest('hex').slice(0, 16);

export function parseCookies(header = '') {
  return Object.fromEntries(String(header)
    .split(';')
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => {
      const index = value.indexOf('=');
      if (index < 0) return [decodeURIComponent(value), ''];
      return [decodeURIComponent(value.slice(0, index)), decodeURIComponent(value.slice(index + 1))];
    }));
}

function appendSetCookie(res, cookie) {
  const current = res.getHeader('Set-Cookie');
  if (!current) {
    res.setHeader('Set-Cookie', cookie);
    return;
  }
  res.setHeader('Set-Cookie', Array.isArray(current) ? [...current, cookie] : [current, cookie]);
}

function sessionCookieOptions(config) {
  return [
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${config.sessionTtlHours * 3600}`,
    config.cookieSecure ? 'Secure' : ''
  ].filter(Boolean).join('; ');
}

export function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

export function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export async function createSession({ res, datastore, config, userId, tenantId, clientSurface = 'web' }) {
  const surface = clientSurface === 'native' ? 'native' : 'web';
  const id = `${surface}.${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600_000).toISOString();
  await datastore.createSession({ id, userId, tenantId, expiresAt });
  appendSetCookie(res, `${SESSION_COOKIE_NAME}=${encodeURIComponent(id)}; ${sessionCookieOptions(config)}`);
  return id;
}

export function isNativeSession(session) {
  return String(session?.session_id || '').startsWith('native.');
}

export async function destroySession({ req, res, datastore, config }) {
  const cookies = parseCookies(req.headers.cookie || '');
  if (cookies[SESSION_COOKIE_NAME]) await datastore.deleteSession(cookies[SESSION_COOKIE_NAME]);
  clearSessionCookie(res, config);
}

export function clearSessionCookie(res, config) {
  appendSetCookie(res, `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`);
}

export function clearSessionCookies(res, config) {
  clearSessionCookie(res, config);
  appendSetCookie(res, `${ACCOUNT_HINT_COOKIE_NAME}=; SameSite=Lax; Path=/; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`);
}

export function appendAccountHint(res, account, config) {
  const cookie = createAccountHintCookie({
    email: account.email,
    displayName: account.display_name,
    tenantSlug: account.slug
  }, { secure: config.cookieSecure });
  if (cookie) appendSetCookie(res, cookie);
}

export async function loadSession({ req, datastore }) {
  const cookies = parseCookies(req.headers.cookie || '');
  const id = cookies[SESSION_COOKIE_NAME];
  if (!id) return null;
  const session = await datastore.getSession(id);
  if (!session) return null;
  await datastore.touchSession(id);
  req.session = session;
  return session;
}

export function tenantFromSession(session) {
  if (!session?.tenant_id) return null;
  return {
    id: session.tenant_id,
    name: session.tenant_name,
    slug: session.slug,
    schema_name: session.schema_name,
    onboarding_completed_at: session.onboarding_completed_at,
    created_at: session.created_at,
    time_zone: session.time_zone,
    trial_ends_at: session.trial_ends_at,
    subscription_status: session.subscription_status,
    subscription_provider: session.subscription_provider,
    pricing_tier: session.pricing_tier,
    monthly_amount_cents: session.monthly_amount_cents,
    billing_currency: session.billing_currency,
    stripe_customer_id: session.stripe_customer_id,
    stripe_subscription_id: session.stripe_subscription_id,
    subscription_current_period_ends_at: session.subscription_current_period_ends_at,
    subscription_cancel_at_period_end: session.subscription_cancel_at_period_end,
    subscription_canceled_at: session.subscription_canceled_at,
    founding_eligibility_lost_at: session.founding_eligibility_lost_at,
    trust_state: session.trust_state,
    sending_hold_reason: session.sending_hold_reason,
    restricted_at: session.restricted_at,
    suspended_at: session.suspended_at,
    email_locale: session.email_locale
  };
}

export function currentTenant(req) {
  if (!req.session) return null;
  const tenant = req.tenantContext || tenantFromSession(req.session);
  if (!tenant) return null;
  return {
    ...tenant,
    trust_state: req.session.trust_state || tenant.trust_state,
    sending_hold_reason: req.session.sending_hold_reason || tenant.sending_hold_reason,
    restricted_at: req.session.restricted_at || tenant.restricted_at,
    suspended_at: req.session.suspended_at || tenant.suspended_at,
    email_verified_at: req.session.email_verified_at,
    role: req.session.role
  };
}
