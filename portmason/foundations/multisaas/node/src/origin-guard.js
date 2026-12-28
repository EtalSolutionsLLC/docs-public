// The Cloudflare origin guard: the baseline for every app. Traffic must arrive through Cloudflare,
// which adds a secret request header (the app's header rule on its zone). On cloud runtimes, a request
// without a valid one reached the app some other way (Cloud Run's run.app URL, Google's domain-mapping
// front end, an Azure Container Apps or other platform URL) and skipped Cloudflare's WAF, so it is
// refused with 403. There are no exceptions: health checks and uptime monitors come through Cloudflare
// like everyone else, and platform probes must be TCP checks. Local runtimes (RUNTIME_ADAPTER_CODE
// ending in -local) are never behind Cloudflare and skip the check.
//
// The tokens rotate (corp-worker's origin-guard-rotation). The guard never holds a token, only the
// sha256 hashes of the ones its app must accept now, which it fetches from corp-services when it
// starts, reporting the version it loaded so a rotation knows every instance is ready before
// Cloudflare switches. During a rotation it accepts both the current and next token.
//
// It does nothing between requests (a web server only processes requests; on Cloud Run a container
// has CPU only while it does): a request that finds the hashes more than a minute old refreshes them
// first, every request arriving meanwhile waits for that one refresh, and a failed refresh keeps the
// loaded hashes and isn't tried again for a minute. An idle instance falls out of the rotation's view
// (it waits only for instances seen recently) and refreshes on its next request.
//
//   import { createOriginGuard } from '@solutionsetal.com/multisaas-foundation/origin-guard';
//   import { corpServicesFromEnv } from '@solutionsetal.com/multisaas-foundation/corp-services';
//   const guard = createOriginGuard({ source: corpServicesFromEnv(process.env).originGuardSource(),
//     runtimeAdapterCode: process.env.RUNTIME_ADAPTER_CODE, logger });
//   await guard.start();                // before serving: loads the hashes (refuses everything until then)
//   if (await guard(req, res)) return;  // first thing for every request; true: refused and answered
//
// No hashes loaded (corp-services unreachable at startup, the app not registered): every request is
// refused. A missing or blank header never matches. A guard that loaded hashes keeps them if a later
// fetch fails.
import crypto from 'node:crypto';
import os from 'node:os';

export const ORIGIN_GUARD_HEADER = 'x-origin-verify';
const POLL_MS = 60_000;

export const hashOriginToken = token => crypto.createHash('sha256').update(token).digest('hex');

// Whether the request carries a token whose hash is one of these, compared in constant time.
export function hasValidOriginToken(req, hashes, header = ORIGIN_GUARD_HEADER) {
  const presented = String(req.headers?.[header] ?? '');
  if (!presented) return false;
  const digest = Buffer.from(hashOriginToken(presented), 'hex');
  let valid = false;
  for (const hash of hashes ?? []) {
    const expected = Buffer.from(String(hash), 'hex');
    if (expected.length === digest.length && crypto.timingSafeEqual(expected, digest)) valid = true;
  }
  return valid;
}

export function originGuardApplies(runtimeAdapterCode) {
  return !String(runtimeAdapterCode ?? '').endsWith('-local');
}

// The visitor's address for the log: Cloudflare's, else the proxy-appended (right-most) entry.
function clientAddress(req) {
  const cloudflare = String(req.headers?.['cf-connecting-ip'] ?? '').trim();
  if (cloudflare) return cloudflare;
  const forwarded = String(req.headers?.['x-forwarded-for'] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return forwarded.at(-1) || req.socket?.remoteAddress || 'unknown';
}

const defaultInstanceId = () => `${process.env.K_REVISION || process.env.CONTAINER_APP_REVISION || os.hostname()}.${crypto.randomBytes(4).toString('hex')}`;

// source: { fetch() -> { version, hashes }, report(instanceId, version) } (corp-services'
// originGuardSource(), or corp-services' own database).
export function createOriginGuard({ source, runtimeAdapterCode = '', header = ORIGIN_GUARD_HEADER, logger = null,
  instanceId = defaultInstanceId(), pollMs = POLL_MS, now = Date.now } = {}) {
  const active = originGuardApplies(runtimeAdapterCode);
  let loaded = null; // { version, hashes }
  let triedAt = -Infinity; // when the last refresh began, successful or not
  let refreshing = null; // the refresh in flight, shared by every request that needs it

  async function refresh() {
    try {
      const next = await source.fetch();
      if (!next || !Array.isArray(next.hashes) || !next.hashes.length || next.hashes.some(h => !/^[0-9a-f]{64}$/.test(h))) throw new Error('no valid token hashes');
      if (loaded?.version !== next.version) logger?.info?.('Origin guard tokens loaded', { version: next.version, tokens: next.hashes.length });
      loaded = { version: String(next.version), hashes: [...next.hashes] };
    } catch (error) {
      logger?.[loaded ? 'warn' : 'error']?.(loaded ? 'Origin guard tokens not refreshed; keeping the loaded ones' : 'Origin guard has no tokens; refusing every request', { error });
      return;
    }
    try { await source.report(instanceId, loaded.version); }
    catch (error) { logger?.warn?.('Origin guard could not report its version', { error }); }
  }

  // Refreshes once at most per pollMs; concurrent callers share one refresh.
  function refreshIfStale() {
    if (refreshing) return refreshing;
    if (now() - triedAt < pollMs) return null;
    triedAt = now();
    refreshing = refresh().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function guard(req, res) {
    if (!active) return false;
    const pending = refreshIfStale();
    if (pending) await pending;
    if (loaded && hasValidOriginToken(req, loaded.hashes, header)) return false;
    logger?.warn?.('Direct origin request rejected', {
      abuse: 'origin-bypass', host: String(req.headers?.host ?? ''), path: String(req.url ?? '').split('?')[0],
      ip: clientAddress(req), userAgent: String(req.headers?.['user-agent'] ?? ''), loaded: Boolean(loaded),
    });
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Forbidden');
    return true;
  }

  guard.start = async () => {
    if (!active) return;
    triedAt = now();
    await refresh();
  };
  guard.refresh = refresh;
  guard.status = () => ({ active, version: loaded?.version ?? null, instanceId });
  return guard;
}
