import crypto from 'node:crypto';
export const ACCOUNT_HINT_COOKIE_NAME = 'pm_hint_' + crypto.createHash('sha256').update(String(process.env.STACK || '')).digest('hex').slice(0, 16);
export const ACCOUNT_HINT_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

function cleanText(value, maxLength = 80) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

export function maskEmail(email) {
  const normalized = cleanText(email, 254).toLowerCase();
  const separator = normalized.lastIndexOf('@');

  if (separator <= 0 || separator === normalized.length - 1) return '';

  const localPart = normalized.slice(0, separator);
  const domain = normalized.slice(separator + 1);
  const visibleLength = Math.min(3, Math.max(1, localPart.length));
  const visible = localPart.slice(0, visibleLength);
  const maskLength = Math.max(3, localPart.length - visibleLength);

  return `${visible}${'*'.repeat(maskLength)}@${domain}`;
}

export function firstNameFromDisplayName(displayName, email = '') {
  const provided = cleanText(displayName, 80).split(/\s+/)[0];
  if (provided) return provided;

  const localPart = cleanText(email, 254).split('@')[0] || '';
  const candidate = localPart.split(/[._+\-]+/)[0].replace(/[^\p{L}\p{N}'-]/gu, '');
  if (!candidate) return 'there';

  return candidate.charAt(0).toLocaleUpperCase() + candidate.slice(1);
}

export function createAccountHintPayload({ email, displayName, tenantSlug } = {}) {
  const maskedEmail = maskEmail(email);
  if (!maskedEmail) return null;

  return {
    setupComplete: true,
    firstName: firstNameFromDisplayName(displayName, email),
    maskedEmail,
    tenantSlug: cleanText(tenantSlug, 80).toLowerCase()
  };
}

export function createAccountHintCookie(account, { secure = false } = {}) {
  const payload = createAccountHintPayload(account);
  if (!payload) return '';

  return [
    `${ACCOUNT_HINT_COOKIE_NAME}=${encodeURIComponent(JSON.stringify(payload))}`,
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${ACCOUNT_HINT_MAX_AGE_SECONDS}`,
    secure ? 'Secure' : ''
  ].filter(Boolean).join('; ');
}

export function appendAccountHintCookie(res, account, options = {}) {
  const cookie = createAccountHintCookie(account, options);
  if (!cookie) return '';

  const existing = res.getHeader('Set-Cookie');
  const cookies = existing
    ? (Array.isArray(existing) ? existing : [String(existing)])
    : [];

  res.setHeader('Set-Cookie', [...cookies, cookie]);
  return cookie;
}
