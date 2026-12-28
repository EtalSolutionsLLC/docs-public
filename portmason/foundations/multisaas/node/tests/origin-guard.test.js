import { describe, expect, it } from 'vitest';
import { createOriginGuard, hasValidOriginToken, hashOriginToken, originGuardApplies } from '../src/origin-guard.js';

const CURRENT = 'a'.repeat(43);
const NEXT = 'b'.repeat(43);
const request = (headers = {}, url = '/') => ({ headers, url, socket: { remoteAddress: '10.0.0.9' } });
function response() {
  const res = { status: null };
  res.writeHead = status => { res.status = status; };
  res.end = () => {};
  return res;
}
function source(sets) {
  const reports = [];
  let i = 0;
  return { reports, fetch: async () => { const next = sets[Math.min(i++, sets.length - 1)]; if (next instanceof Error) throw next; return next; },
    report: async (instance, version) => { reports.push(version); } };
}
const both = { version: '0+1', hashes: [hashOriginToken(CURRENT), hashOriginToken(NEXT)] };
const promoted = { version: '1', hashes: [hashOriginToken(NEXT)] };

describe('origin guard', () => {
  it('compares a hash of the header with the hashes it holds; a blank or missing header never matches', () => {
    expect(hasValidOriginToken(request({ 'x-origin-verify': CURRENT }), both.hashes)).toBe(true);
    expect(hasValidOriginToken(request({ 'x-origin-verify': NEXT }), both.hashes)).toBe(true);
    expect(hasValidOriginToken(request({ 'x-origin-verify': CURRENT.slice(1) + 'c' }), both.hashes)).toBe(false);
    expect(hasValidOriginToken(request({ 'x-origin-verify': '' }), [hashOriginToken('')])).toBe(false);
    expect(hasValidOriginToken(request(), both.hashes)).toBe(false);
    for (const code of ['node-gcp', 'node-azure', '']) expect(originGuardApplies(code)).toBe(true);
    expect(originGuardApplies('node-local')).toBe(false);
  });

  it('refuses everything until its hashes load, then accepts both tokens during a rotation and only the new one after; health paths included', async () => {
    const warnings = [];
    let clock = 0;
    const src = source([new Error('corp-services down'), both, promoted]);
    const guard = createOriginGuard({ source: src, runtimeAdapterCode: 'node-gcp', instanceId: 'i1', now: () => clock,
      logger: { warn: (m, f) => warnings.push(f), error() {}, info() {} } });
    await guard.start();
    expect(await guard(request({ 'x-origin-verify': CURRENT }), response())).toBe(true, 'nothing loaded: fail closed');
    clock += 60_000; // a minute later, the next request refreshes first
    expect(await guard(request({ 'x-origin-verify': CURRENT }, '/livez'), response())).toBe(false);
    expect(src.reports).toEqual(['0+1'], 'reports the version it loaded');
    expect(await guard(request({ 'x-origin-verify': NEXT }), response())).toBe(false);
    const refused = response();
    expect(await guard(request({ host: 'app-1.a.run.app', 'x-forwarded-for': 'spoofed, 203.0.113.7' }, '/livez?x=1'), refused)).toBe(true);
    expect(refused.status).toBe(403);
    expect(warnings.at(-1)).toMatchObject({ abuse: 'origin-bypass', path: '/livez', ip: '203.0.113.7' });
    clock += 60_000;
    expect(await guard(request({ 'x-origin-verify': CURRENT }), response())).toBe(true, 'the retired token is refused');
    expect(await guard(request({ 'x-origin-verify': NEXT }), response())).toBe(false);
    expect(src.reports).toEqual(['0+1', '1']);
  });

  it('refreshes only within requests: at most once a minute, shared by concurrent requests, never retried sooner after a failure', async () => {
    let clock = 0;
    let fetches = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const src = { fetch: async () => { fetches++; if (fetches === 2) await gate; if (fetches === 3) throw new Error('timeout'); return both; }, report: async () => {} };
    const guard = createOriginGuard({ source: src, runtimeAdapterCode: 'node-gcp', now: () => clock });
    await guard.start();
    expect(fetches).toBe(1);
    expect(await guard(request({ 'x-origin-verify': CURRENT }), response())).toBe(false);
    expect(fetches).toBe(1, 'fresh hashes: no refresh');
    clock += 60_000;
    const waiting = [guard(request({ 'x-origin-verify': CURRENT }), response()), guard(request({ 'x-origin-verify': NEXT }), response())];
    release();
    expect(await Promise.all(waiting)).toEqual([false, false]);
    expect(fetches).toBe(2, 'two requests, one refresh');
    clock += 60_000;
    expect(await guard(request({ 'x-origin-verify': CURRENT }), response())).toBe(false, 'a failed refresh keeps the loaded hashes');
    expect(fetches).toBe(3);
    clock += 30_000;
    await guard(request({ 'x-origin-verify': CURRENT }), response());
    expect(fetches).toBe(3, 'not retried within the minute');
    expect(guard.stop).toBeUndefined();
  });

  it('keeps the loaded hashes when a refresh fails or returns nothing usable, and never checks on a local runtime', async () => {
    const guard = createOriginGuard({ source: source([both, new Error('timeout'), { version: '9', hashes: [] }]), runtimeAdapterCode: 'node-gcp' });
    await guard.refresh();
    await guard.refresh();
    await guard.refresh();
    expect(guard.status().version).toBe('0+1');
    expect(await guard(request({ 'x-origin-verify': CURRENT }), response())).toBe(false);
    const local = createOriginGuard({ source: source([new Error('unused')]), runtimeAdapterCode: 'node-local' });
    await local.start();
    expect(await local(request(), response())).toBe(false);
  });
});
