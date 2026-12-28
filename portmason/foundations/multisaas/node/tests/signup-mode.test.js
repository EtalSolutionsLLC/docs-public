import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

// signup: 'invite-only' (0.17.9): no public account or workspace creation; invitations still work.
const settings = { appName: 'Signup mode test', stack: 'signup-test',
  appBaseUrl: 'https://signup.example', sessionTtlHours: 24, cookieSecure: true };
let db, pool, createFoundation;
const json = (res, status, data) => { res.status = status; res.data = data; };
function response() {
  const headers = new Map();
  return { headers, getHeader: n => headers.get(n), setHeader: (n, v) => headers.set(n, v),
    writeHead(status, h = {}) { this.status = status; for (const [k, v] of Object.entries(h)) headers.set(k, v); },
    end() {} };
}
const request = (method, pathname, body = {}) => ({ method, body, pathname, socket: { remoteAddress: '127.0.0.1' },
  headers: { origin: settings.appBaseUrl, 'content-type': 'application/json' } });
const make = signup => createFoundation({ pool, provisioningPool: pool, settings, signup,
  provisionTenant: async () => {}, readJson: async req => req.body, sendJson: json });
const run = (foundation, req, res = response()) =>
  foundation.handle(req, res, new URL(req.pathname, settings.appBaseUrl), () => {}).then(() => res);

beforeAll(async () => {
  process.env.STACK = settings.stack;
  process.env.AUTHENTICATOR_ENCRYPTION_KEY = 'cd'.repeat(32);
  db = new PGlite();
  await db.waitReady;
  const query = async (...args) => { const r = await db.query(...args); return { ...r, rowCount: r.affectedRows || r.rows.length }; };
  pool = { query, connect: async () => ({ query, release() {} }) };
  for (const file of ['001_core.sql', '002_passkeys.sql', '003_invitations.sql', '004_account_security.sql']) {
    await db.exec(await readFile(new URL('../sql/' + file, import.meta.url), 'utf8'));
  }
  ({ createFoundation } = await import('../src/server.js'));
}, 60000);
afterAll(async () => { await db?.close(); });

describe('signup mode', () => {
  it('rejects an unknown mode', () => {
    expect(() => make('closed')).toThrow(/signup must be/);
  });

  it('is open by default: signup creates an account and a workspace', async () => {
    const foundation = make(undefined);
    expect(foundation.signup).toBe('open');
    const res = await run(foundation, request('POST', '/api/auth/signup', { email: 'open@example.test', password: 'long enough pw', workspaceName: 'Open' }));
    expect(res.status).toBe(201);
  });

  it('invite-only refuses signup and workspace creation, and sends setup to login', async () => {
    const foundation = make('invite-only');
    expect(foundation.signup).toBe('invite-only');
    await expect(run(foundation, request('POST', '/api/auth/signup', { email: 'nope@example.test', password: 'long enough pw' })))
      .rejects.toMatchObject({ status: 404 });
    await expect(run(foundation, request('POST', '/api/workspaces', { name: 'Mine' })))
      .rejects.toMatchObject({ status: 404 });
    expect((await db.query("SELECT count(*)::int AS n FROM public.users WHERE email = 'nope@example.test'")).rows[0].n).toBe(0);
    const setup = await run(foundation, request('GET', '/setup'));
    expect(setup.status).toBe(302);
    expect(setup.headers.get('Location')).toBe('/login');
    const root = await run(foundation, request('GET', '/'));
    expect(root.headers.get('Location')).toBe('/login');
    const account = await run(foundation, request('GET', '/api/account'));
    expect(account.data.signup).toBe('invite-only');
  });
});

// signupTerms (0.17.11): a required agreement at signup, passed on to provisioning.
describe('signup terms', () => {
  const terms = [{ label: 'Terms', href: '/terms' }, { label: 'Privacy', href: '/privacy' }];
  const withTerms = seen => createFoundation({ pool, provisioningPool: pool, settings, signupTerms: terms,
    provisionTenant: async (client, tenant, context) => { seen.push({ tenant: tenant.id, ...context }); },
    readJson: async req => req.body, sendJson: json });

  it('refuses terms that are not same-site links', () => {
    expect(() => createFoundation({ pool, provisioningPool: pool, settings, signupTerms: [{ label: 'X', href: 'https://elsewhere.example/terms' }],
      provisionTenant: async () => {}, readJson: async req => req.body, sendJson: json })).toThrow(/signupTerms/);
    expect(() => createFoundation({ pool, provisioningPool: pool, settings, signupTerms: [{ label: 'X', href: '//elsewhere.example' }],
      provisionTenant: async () => {}, readJson: async req => req.body, sendJson: json })).toThrow(/signupTerms/);
  });

  it('requires the agreement and tells provisioning it was given', async () => {
    const seen = [];
    const foundation = withTerms(seen);
    await expect(run(foundation, request('POST', '/api/auth/signup', { email: 'terms@example.test', password: 'long enough pw', workspaceName: 'T' })))
      .rejects.toMatchObject({ status: 400 });
    expect(seen).toEqual([]);
    const res = await run(foundation, request('POST', '/api/auth/signup', { email: 'terms@example.test', password: 'long enough pw', workspaceName: 'T', acceptTerms: true }));
    expect(res.status).toBe(201);
    const user = (await db.query("SELECT id FROM public.users WHERE email = 'terms@example.test'")).rows[0];
    expect(seen).toEqual([expect.objectContaining({ userId: user.id, termsAccepted: true, address: '127.0.0.1' })]);
    const account = await run(foundation, request('GET', '/api/account'));
    expect(account.data.signupTerms).toEqual(terms);
  });
});

// navigationPaths (0.17.11): provider redirects under /api/ skip only the workspace header.
describe('navigation paths', () => {
  it('lets a listed GET through without X-Workspace-Id, and nothing else', async () => {
    expect(() => createFoundation({ pool, provisioningPool: pool, settings, navigationPaths: ['/elsewhere'],
      provisionTenant: async () => {}, readJson: async req => req.body, sendJson: json })).toThrow(/navigationPaths/);
    const foundation = createFoundation({ pool, provisioningPool: pool, settings, navigationPaths: ['/api/provider/callback'],
      provisionTenant: async () => {}, readJson: async req => req.body, sendJson: json });
    const signup = await run(foundation, request('POST', '/api/auth/signup', { email: 'nav@example.test', password: 'long enough pw', workspaceName: 'N' }));
    const cookie = [signup.headers.get('Set-Cookie')].flat().map(c => c.split(';')[0]).find(c => /^pm_sid_\w+=.+/.test(c));
    const get = pathname => ({ ...request('GET', pathname), headers: { cookie } });
    const callback = get('/api/provider/callback');
    expect(await run(foundation, callback).then(() => callback.tenantContext?.id)).toBeTruthy();
    await expect(run(foundation, get('/api/provider/other'))).rejects.toMatchObject({ status: 409 });
    await expect(run(foundation, { ...callback, method: 'POST', headers: { ...request('POST', '/').headers, cookie } }))
      .rejects.toMatchObject({ status: 409 });
  });
});
