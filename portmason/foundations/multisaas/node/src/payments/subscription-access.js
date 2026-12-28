// What an account may do under its subscription: a free trial, a warning before it ends, a grace
// period after, then restricted until it subscribes. Provider-neutral and wording-free: apps render
// their own notices from the state and counts.
//
//   subscriptionAccess(account, settings, now) -> { state, canWrite, activeSubscription, trialEndsAt,
//       warningStartsAt, graceEndsAt, trialDaysRemaining, graceDaysRemaining, ... }
//   state: 'active' | 'trial' | 'trial-warning' | 'grace' | 'restricted'
//
// account: { status, provider, trialEndsAt?, createdAt?, timeZone?, currentPeriodEndsAt?,
//            cancelAtPeriodEnd?, canceledAt?, managed? }
// settings: { trialDays, trialWarningDays, trialGraceDays, trialExtraDayAfterHour? } (paymentSettingsFromEnv)

const DAY = 86_400_000;
const ACTIVE = ['active', 'trialing', 'grace_period'];
const TERMINAL = ['canceled', 'cancelled', 'expired', 'revoked'];
const RECOVERY = ['past_due', 'unpaid', 'incomplete', 'paused'];

export function addDays(value, days) {
  return new Date(new Date(value).getTime() + days * DAY);
}

export function normalizeTimeZone(value, fallback = 'UTC') {
  const candidate = String(value || '').trim() || fallback;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: candidate }).resolvedOptions().timeZone;
  } catch {
    return new Intl.DateTimeFormat('en-US', { timeZone: fallback }).resolvedOptions().timeZone;
  }
}

function zonedParts(value, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(value).map(part => [part.type, part.value]));
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour };
}

function dateAfter({ year, month, day }, days) {
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
}

const dateKey = ({ year, month, day }) => year * 10_000 + month * 100 + day;

// The first instant of a local calendar day in a time zone.
function startOfZonedDay(localDate, timeZone) {
  const target = dateKey(localDate);
  const asUtc = Date.UTC(localDate.year, localDate.month - 1, localDate.day);
  let lower = asUtc - 36 * 3_600_000;
  let upper = asUtc + 36 * 3_600_000;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (dateKey(zonedParts(new Date(middle), timeZone)) < target) lower = middle + 1;
    else upper = middle;
  }
  return new Date(lower);
}

// When a trial that started at startedAt ends: at the start of the local day trialDays later. With
// extraDayAfterHour (say 12), a trial started at or after that local hour gets one more day.
export function trialExpirationAt(startedAt, trialDays, timeZone = 'UTC', { extraDayAfterHour = null } = {}) {
  const start = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(start.getTime())) throw new TypeError('startedAt must be a valid date');
  const days = Number(trialDays);
  if (!Number.isInteger(days) || days < 0) throw new TypeError('trialDays must be a non-negative integer');
  const zone = normalizeTimeZone(timeZone);
  const local = zonedParts(start, zone);
  const extra = extraDayAfterHour !== null && local.hour >= extraDayAfterHour ? 1 : 0;
  return startOfZonedDay(dateAfter(dateAfter(local, extra), days), zone);
}

export function subscriptionAccess(account = {}, settings = {}, now = new Date()) {
  const status = String(account.status || 'none').toLowerCase();
  const activeSubscription = ACTIVE.includes(status);
  const terminal = TERMINAL.includes(status);
  const recovery = RECOVERY.includes(status);
  const timeZone = normalizeTimeZone(account.timeZone);
  const trialEndsAt = new Date(account.trialEndsAt
    || trialExpirationAt(account.createdAt || now, settings.trialDays ?? 0, timeZone, { extraDayAfterHour: settings.trialExtraDayAfterHour ?? null }));
  const warningStartsAt = addDays(trialEndsAt, -(settings.trialWarningDays ?? 0));
  const graceEndsAt = addDays(trialEndsAt, settings.trialGraceDays ?? 0);
  const trialDaysRemaining = Math.max(0, Math.ceil((trialEndsAt - now) / DAY));
  const graceDaysRemaining = Math.max(0, Math.ceil((graceEndsAt - now) / DAY));
  const periodEnd = account.currentPeriodEndsAt ? new Date(account.currentPeriodEndsAt) : null;

  let state;
  if (activeSubscription) state = 'active';
  else if (terminal || recovery || account.restricted) state = 'restricted';
  else if (now < warningStartsAt) state = 'trial';
  else if (now <= trialEndsAt) state = 'trial-warning';
  else if (now <= graceEndsAt) state = 'grace';
  else state = 'restricted';

  return {
    state,
    canWrite: state !== 'restricted',
    activeSubscription,
    subscriptionStatus: status,
    provider: String(account.provider || '').toLowerCase() || null,
    timeZone,
    trialEndsAt: trialEndsAt.toISOString(),
    warningStartsAt: warningStartsAt.toISOString(),
    graceEndsAt: graceEndsAt.toISOString(),
    trialDaysRemaining,
    graceDaysRemaining,
    currentPeriodEndsAt: periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd.toISOString() : null,
    cancelAtPeriodEnd: Boolean(account.cancelAtPeriodEnd),
    canceledAt: account.canceledAt || null,
    managementAvailable: Boolean(account.managed) && !terminal,
  };
}
