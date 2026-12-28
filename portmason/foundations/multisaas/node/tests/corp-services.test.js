import { describe, expect, it } from 'vitest';
import { createCorpServices, corpServicesFromEnv, corpServicesUrls } from '../src/corp-services.js';

const json = (body, status = 200, headers = {}) => ({ ok: status < 400, status, json: async () => body, headers: { get: name => headers[name.toLowerCase()] ?? null } });
const client = (fetchImpl, options = {}) => createCorpServices({ url: 'https://corp-services.example/', token: 'shop.secret', fetchImpl, sleep: async () => {}, ...options });

describe('corp-services client', () => {
  it('reads CORP_SERVICES_URL as a comma-separated list of instances', () => {
    expect(corpServicesUrls(' https://a.example/, ,https://b.example ')).toEqual(['https://a.example', 'https://b.example']);
    expect(corpServicesFromEnv({ CORP_SERVICES_URL: 'https://a.example,https://b.example', CORP_SERVICES_TOKEN: 't' }).configured).toBe(true);
    expect(corpServicesFromEnv({ CORP_SERVICES_URL: ' , ', CORP_SERVICES_TOKEN: 't' }).configured).toBe(false);
  });

  it('fails over to the next instance on a timeout, a 5xx or a 429, and stays with the one that answered', async () => {
    const down = new Set(['https://a.example']);
    const seen = [];
    const warnings = [];
    const corp = client(async url => {
      const base = new URL(url).origin;
      seen.push(base);
      if (down.has(base)) throw new Error('timeout');
      if (base === 'https://b.example' && down.has('b-busy')) return json({ error: { message: 'busy' } }, 429);
      return json({ screening_id: base, decision: 'allow' }, 201);
    }, { url: 'https://a.example,https://b.example,https://c.example', logger: { warn: (message, fields) => warnings.push([message, fields]) } });
    expect((await corp.screen({ kind: 'checkout', ref: 'o1', subject: {} })).screeningId).toBe('https://b.example');
    expect(seen).toEqual(['https://a.example', 'https://b.example']);
    expect(warnings).toEqual([['corp-services failed over', { from: 'a.example', to: 'b.example', path: '/v1/screenings' }]]);
    seen.length = 0;
    down.clear();
    await corp.screen({ kind: 'checkout', ref: 'o2', subject: {} });
    expect(seen).toEqual(['https://b.example'], 'starts with the instance that last answered');
    seen.length = 0;
    down.add('b-busy');
    expect((await corp.screen({ kind: 'checkout', ref: 'o3', subject: {} })).screeningId).toBe('https://c.example');
    expect(seen).toEqual(['https://b.example', 'https://c.example']);
    expect(corp.stats().failovers).toBe(2);
  });

  it('returns a 4xx as it is (every instance would say the same) and is unavailable only when all fail', async () => {
    const seen = [];
    const refusing = client(async url => { seen.push(new URL(url).origin); return json({ error: { message: 'no such screening' } }, 404); },
      { url: 'https://a.example,https://b.example' });
    expect(await refusing.screening('s1')).toBe(null);
    expect(seen).toEqual(['https://a.example']);
    const allDown = client(async () => { throw new Error('timeout'); }, { url: 'https://a.example,https://b.example' });
    expect((await allDown.screen({ kind: 'checkout', ref: 'o1', subject: {} })).decision).toBe('unavailable');
  });

  it('screens through the API, and any failure is "unavailable" so the caller refuses', async () => {
    const seen = [];
    const ok = client(async (url, init) => { seen.push([url, init.headers.Authorization, JSON.parse(init.body)]); return json({ screening_id: 's1', decision: 'review', reasons: [{ type: 'name' }] }, 201); });
    expect(await ok.screen({ kind: 'checkout', ref: 'o1', subject: { name: 'Ivan Petrov', country: 'US' } }))
      .toEqual({ screeningId: 's1', decision: 'review', reasons: [{ type: 'name' }], data: null });
    expect(seen[0].slice(0, 2)).toEqual(['https://corp-services.example/v1/screenings', 'Bearer shop.secret']);
    for (const failing of [async () => json({ error: { message: 'boom' } }, 500), async () => { throw new Error('timeout'); }, async () => json({ decision: 'maybe' }, 201)]) {
      expect((await client(failing).screen({ kind: 'checkout', ref: 'o1', subject: {} })).decision).toBe('unavailable');
    }
    const unconfigured = corpServicesFromEnv({});
    expect(unconfigured.configured).toBe(false);
    expect((await unconfigured.screen({ kind: 'checkout', ref: 'o1', subject: {} })).decision).toBe('unavailable');
  });

  it('keeps the last good list of blocked places for a day when the API is down, then fails closed', async () => {
    let now = 0;
    let mode = 'ok';
    const places = [{ code: 'IR', name: 'Iran', aliases: [], basis: 'legal' }];
    const corp = client(async (url, init) => {
      if (mode === 'down') throw new Error('unreachable');
      if (init.headers['If-None-Match'] === '"v1"') return json(null, 304, { etag: '"v1"' });
      return json({ places }, 200, { etag: '"v1"' });
    }, { now: () => now });
    expect(await corp.regions()).toEqual(places);
    expect(await corp.regions()).toEqual(places, 'unchanged (304) keeps the list');
    mode = 'down';
    now += 23 * 3600_000;
    expect(await corp.regions()).toEqual(places);
    now += 2 * 3600_000;
    await expect(corp.regions()).rejects.toThrow(/unreachable/);
    await expect(client(async () => json({ places: [] })).regions()).rejects.toThrow(/no blocked places/);
  });

  it('sends abuse reports in the background, in batches, retrying server errors and counting what is lost', async () => {
    const batches = [];
    let failures = 2;
    const corp = client(async (url, init) => {
      const body = JSON.parse(init.body);
      if (failures-- > 0) return json({ error: { message: 'busy' } }, 503);
      batches.push(body.reports.length);
      return json({ recorded: body.reports.length, ignored: 0 }, 202);
    });
    for (let i = 0; i < 150; i++) corp.reportAbuse({ ip: `203.0.113.${i % 250}`, category: 'probe' });
    await corp.flush();
    expect(batches).toEqual([100, 50]);
    expect(corp.stats()).toMatchObject({ sentReports: 150, lostReports: 0, queued: 0 });

    const refused = client(async () => json({ error: { message: 'quota' } }, 429));
    refused.reportAbuse({ ip: '203.0.113.1', category: 'spam' });
    await refused.flush();
    expect(refused.stats().lostReports).toBe(1);
  });

  it("gives a company's approver tool its held screenings, one in detail, and its decision", async () => {
    const seen = [];
    const corp = client(async (url, init) => {
      seen.push([init.method, new URL(url).pathname, init.body ? JSON.parse(init.body) : null]);
      if (url.endsWith('/v1/review/screenings')) return json({ screenings: [{ id: 's1', app: 'cowpie', ref: 'order-1' }] });
      if (url.endsWith('/v1/review/screenings/missing')) return json({ error: { code: 'not_found', message: 'no such screening' } }, 404);
      if (url.endsWith('/v1/review/screenings/s1')) return json({ id: 's1', decision: 'review', inputs: { name: 'Ivan Petrov' } });
      if (url.endsWith('/decision')) return json({ screening_id: 's1', decision: 'cleared' });
      throw new Error(url);
    });
    expect((await corp.review.held()).map(s => s.ref)).toEqual(['order-1']);
    expect((await corp.review.screening('s1')).inputs.name).toBe('Ivan Petrov');
    expect(await corp.review.screening('missing')).toBeNull();
    expect(await corp.review.decide('s1', 'cleared', { by: 'ann', note: 'different date of birth' })).toEqual({ screening_id: 's1', decision: 'cleared' });
    expect(seen.at(-1)).toEqual(['POST', '/v1/review/screenings/s1/decision', { decision: 'cleared', by: 'ann', note: 'different date of birth' }]);
  });

  it('records a contact sign-up, and a refusal throws so the page can say it failed', async () => {
    const seen = [];
    const corp = client(async (url, init) => { seen.push([init.method, new URL(url).pathname, JSON.parse(init.body)]); return { ok: true, status: 204, json: async () => { throw new SyntaxError('empty'); }, headers: { get: () => null } }; });
    await corp.contactSignup({ email: 'fan@example.com', product: 'prairie-pies', locale: 'en-US', source: 'coming-soon' });
    expect(seen).toEqual([['POST', '/v1/contact-signups', { email: 'fan@example.com', product: 'prairie-pies', locale: 'en-US', source: 'coming-soon' }]]);
    const refused = client(async () => json({ error: { code: 'forbidden', message: 'missing scope contacts:signup' } }, 403));
    await expect(refused.contactSignup({ email: 'fan@example.com', product: 'prairie-pies' })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });
});
