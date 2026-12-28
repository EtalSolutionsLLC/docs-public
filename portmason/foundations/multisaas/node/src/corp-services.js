// corp-services: the corp API every app calls for sanctions screening, the blocked places and abuse
// reports. One client per app, from CORP_SERVICES_URL and CORP_SERVICES_TOKEN (the app's token from
// corp-worker's owners' tool). The payments module screens through it automatically.
//
// CORP_SERVICES_URL is a comma-separated list of corp-services instances, all serving the same
// database: each call goes to the one that last answered, and on a timeout, a network error, a 5xx
// or a 429 it moves on to the next. Any other answer (a 4xx) is the same everywhere and is returned.
//
//   import { corpServicesFromEnv } from '@solutionsetal.com/multisaas-foundation/corp-services';
//   const corp = corpServicesFromEnv(process.env, { logger });
//
//   screen({ kind, ref, subject: { name, country, region, wallets } })
//       -> { screeningId, decision: 'allow' | 'review' | 'deny' | 'unavailable', reasons, data }
//       Never throws: a timeout, an error or no configuration is 'unavailable', so callers refuse.
//   screening(id)   -> the screening with the owner's review ({ decision, review }), or null
//   regions()       -> [{ code, name, aliases, basis }]; the last good list is kept for up to 24
//                      hours if the API can't be reached, then it throws (callers fail closed)
//   reportAbuse({ ip, category, reason, site, at, request })
//       Never blocks the caller: reports are batched and sent in the background, retried three
//       times, buffered up to 1,000; lost ones are counted (stats().lostReports).
//       request (0.18.3): what the request said, for the owners' investigation; pass
//       abuseRequestFrom(req). Kept with the flag in corp-worker's database (abuse_flags.request).
//   flush()         sends any buffered reports now (call before shutting down)
//   contactSignup({ email, product, locale, source })   0.18.2; a client with the contacts:signup scope
//       Records that someone asked for a product's news (company-wide, public.contact_signups).
//       Throws on failure, so the caller can say it didn't work.
//   originGuardSource()  the token hashes for the shared origin guard, and where it reports what it loaded
//   review          for a company's approver tool (a client with the review scope; only its own company):
//     review.held()                       screenings waiting for review, oldest first
//     review.screening(id)                one, with the buyer's details and matches, or null
//     review.decide(id, 'cleared' | 'confirmed', { by, note })   once; who and why are required

const DEFAULT_TIMEOUT_MS = 5000;
const FAILOVER_STATUS = status => status >= 500 || status === 429;

const hostOf = url => { try { return new URL(url).host; } catch { return 'invalid URL'; } };

// "https://a, https://b/" -> ['https://a', 'https://b']
export function corpServicesUrls(value) {
  return String(value ?? '').split(',').map(url => url.trim().replace(/\/+$/, '')).filter(Boolean);
}

const REGIONS_MAX_AGE_MS = 24 * 3600_000;
const BATCH = 100;
const BUFFER = 1000;

export const SCREENING_DECISIONS = Object.freeze(['allow', 'review', 'deny', 'unavailable']);

export function createCorpServices({ url = '', token = '', fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now, logger = {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), retryDelayMs = 1000 } = {}) {
  const bases = corpServicesUrls(url);
  const configured = Boolean(bases.length && token);
  const stats = { lostReports: 0, sentReports: 0, failovers: 0 };
  let current = 0; // the instance that last answered

  async function callOne(base, method, path, body, extraHeaders) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = response.status === 304 ? null : await response.json().catch(() => null);
    if (!response.ok && response.status !== 304) {
      throw Object.assign(new Error(`corp-services ${method} ${path}: ${payload?.error?.message ?? response.status}`), { status: response.status, code: payload?.error?.code });
    }
    return { status: response.status, payload, etag: response.headers?.get?.('etag') ?? null };
  }

  async function call(method, path, body, extraHeaders = {}) {
    if (!configured) throw Object.assign(new Error('corp-services is not configured (CORP_SERVICES_URL, CORP_SERVICES_TOKEN)'), { code: 'not_configured' });
    let lastError;
    for (let tried = 0; tried < bases.length; tried++) {
      const index = (current + tried) % bases.length;
      try {
        const result = await callOne(bases[index], method, path, body, extraHeaders);
        if (index !== current) {
          stats.failovers++;
          logger.warn?.('corp-services failed over', { from: hostOf(bases[current]), to: hostOf(bases[index]), path });
          current = index;
        }
        return result;
      } catch (error) {
        if (error.status && !FAILOVER_STATUS(error.status)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async function screen({ kind, ref, subject }) {
    try {
      const { payload } = await call('POST', '/v1/screenings', { kind, ref, subject });
      if (!SCREENING_DECISIONS.includes(payload?.decision)) throw new Error('corp-services returned no decision');
      return { screeningId: payload.screening_id, decision: payload.decision, reasons: payload.reasons ?? [], data: payload.data ?? null };
    } catch (error) {
      logger.error?.('Screening unavailable', { kind, error });
      return { screeningId: null, decision: 'unavailable', reasons: [{ type: 'service', detail: error.code || 'unreachable' }], data: null };
    }
  }

  async function screening(id) {
    try {
      const { payload } = await call('GET', `/v1/screenings/${encodeURIComponent(id)}`);
      return payload;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  let regionCache = null;
  async function regions() {
    try {
      const { status, payload, etag } = await call('GET', '/v1/regions', undefined, regionCache?.etag ? { 'If-None-Match': regionCache.etag } : {});
      if (status === 304 && regionCache) regionCache = { ...regionCache, at: now() };
      else {
        if (!Array.isArray(payload?.places) || !payload.places.length) throw new Error('corp-services returned no blocked places');
        regionCache = { places: payload.places, etag, at: now() };
      }
    } catch (error) {
      if (!regionCache || now() - regionCache.at > REGIONS_MAX_AGE_MS) throw error;
      logger.warn?.('Blocked places from the last good copy', { ageMinutes: Math.round((now() - regionCache.at) / 60_000), error });
    }
    return regionCache.places;
  }

  const queue = [];
  let sending = null;
  async function drain() {
    while (queue.length) {
      const batch = queue.splice(0, BATCH);
      let sent = false;
      for (let attempt = 0; attempt < 3 && !sent; attempt++) {
        try {
          await call('POST', '/v1/abuse-reports', { reports: batch });
          sent = true;
          stats.sentReports += batch.length;
        } catch (error) {
          // A refused batch (bad report, quota, revoked token) won't succeed on retry.
          if (error.status && error.status < 500) break;
          if (attempt < 2) await sleep(retryDelayMs * 2 ** attempt);
        }
      }
      if (!sent) { stats.lostReports += batch.length; logger.warn?.('Abuse reports lost', { count: batch.length }); }
    }
  }
  function reportAbuse(report) {
    if (!configured) { stats.lostReports++; return; }
    if (queue.length >= BUFFER) { stats.lostReports++; return; }
    queue.push({ ...report, at: report.at ?? new Date(now()).toISOString() });
    sending ??= Promise.resolve().then(drain).finally(() => { sending = null; });
  }
  async function flush() {
    while (sending || queue.length) await (sending ?? (sending = drain().finally(() => { sending = null; })));
  }

  async function contactSignup({ email, product, locale = null, source = null }) {
    await call('POST', '/v1/contact-signups', { email, product, locale, source });
  }

  const originGuardSource = () => ({
    fetch: async () => (await call('GET', '/v1/origin-guard')).payload,
    report: (instanceId, version) => call('POST', '/v1/origin-guard/report', { instance_id: instanceId, version }),
  });

  const review = Object.freeze({
    held: async () => (await call('GET', '/v1/review/screenings')).payload?.screenings ?? [],
    async screening(id) {
      try { return (await call('GET', `/v1/review/screenings/${encodeURIComponent(id)}`)).payload; }
      catch (error) { if (error.status === 404) return null; throw error; }
    },
    decide: async (id, decision, { by, note } = {}) => (await call('POST', `/v1/review/screenings/${encodeURIComponent(id)}/decision`, { decision, by, note })).payload,
  });

  return Object.freeze({ configured, screen, screening, regions, reportAbuse, flush, contactSignup, originGuardSource, review, stats: () => ({ ...stats, queued: queue.length }) });
}

// What an abuse report says about its request (0.18.3): the method, path (no query), user agent and
// language, and where Cloudflare places the visitor. City, region, postal code, metro code,
// coordinates and timezone arrive only where the zone has Cloudflare's "Add visitor location headers"
// managed transform on; the country always does. Field names are corp-services' REQUEST_FIELDS.
const header = (req, name) => { const v = req?.headers?.[name]; return typeof v === 'string' && v.trim() ? v.trim() : undefined; };
export function abuseRequestFrom(req) {
  const ray = header(req, 'cf-ray');
  const request = {
    ip: header(req, 'cf-connecting-ip') ?? req?.socket?.remoteAddress,
    method: req?.method,
    path: String(req?.url ?? '').split('?')[0] || undefined,
    user_agent: header(req, 'user-agent'),
    accept_language: header(req, 'accept-language'),
    country: header(req, 'cf-ipcountry'),
    region: header(req, 'cf-region'),
    region_code: header(req, 'cf-region-code'),
    city: header(req, 'cf-ipcity'),
    postal_code: header(req, 'cf-postal-code'),
    metro_code: header(req, 'cf-metro-code'),
    latitude: header(req, 'cf-iplatitude'),
    longitude: header(req, 'cf-iplongitude'),
    timezone: header(req, 'cf-timezone'),
    continent: header(req, 'cf-ipcontinent'),
    cloudflare_ray: ray,
    cloudflare_colo: ray?.includes('-') ? ray.split('-').pop() : undefined,
  };
  return Object.fromEntries(Object.entries(request).filter(([, v]) => typeof v === 'string' && v));
}

export function corpServicesFromEnv(env = process.env, options = {}) {
  return createCorpServices({
    url: String(env.CORP_SERVICES_URL ?? '').trim(),
    token: String(env.CORP_SERVICES_TOKEN ?? '').trim(),
    ...options,
  });
}
