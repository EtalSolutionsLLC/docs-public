import { createInvitationHandler } from './invitations.js';
import { createAccountSecurity } from './security.js';
import { createAccountMail } from './account-mail.js';
import { accountRevision } from './totp.js';
import { normalizeBranding, renderAccountDocument } from './branding.js';
import { createPasskeyHandler } from './passkeys.js';
import { ACCOUNT_HINT_COOKIE_NAME } from './account-hint.js';

import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Datastore } from './store.js';
import {
  createSession, destroySession, loadSession, tenantFromSession,
  hashPassword, verifyPassword, parseCookies, appendAccountHint
} from './auth.js';

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function environmentSettings(appName) {
  const stack = String(process.env.STACK || '').trim();
  if (!stack) throw new Error('STACK is required');
  const raw = String(process.env.APP_BASE_URL || '')
    .replaceAll('${APP_HOST}', process.env.APP_HOST || '')
    .replaceAll('$APP_HOST', process.env.APP_HOST || '');
  const base = new URL(raw);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('APP_BASE_URL must be an HTTP or HTTPS origin');
  }
  const ttl = Number(process.env.SESSION_TTL_HOURS);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 8760) {
    throw new Error('SESSION_TTL_HOURS must be an integer from 1 to 8760');
  }
  const secureValue = String(process.env.COOKIE_SECURE || '').toLowerCase();
  if (!['true', 'false'].includes(secureValue)) {
    throw new Error('COOKIE_SECURE must be true or false');
  }
  const cookieSecure = secureValue === 'true';
  if (cookieSecure && base.protocol !== 'https:') {
    throw new Error('Secure cookies require an HTTPS APP_BASE_URL');
  }
  if (process.env.NODE_ENV === 'production' && !cookieSecure) {
    throw new Error('Production sessions require secure cookies');
  }
  return {
    appName, stack, appBaseUrl: base.origin,
    sessionTtlHours: ttl, cookieSecure
  };
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createFoundation({
  pool, provisioningPool, settings, provisionTenant, readJson, sendJson,
  build = '', release = '', branding = {}, signup = 'open', signupTerms = [], navigationPaths = []
}) {
  if (!provisioningPool?.connect) {
    throw new Error('A separate provisioning pool is required');
  }
  // 'open': anyone may create an account and workspaces (a public product). 'invite-only': accounts
  // come only from workspace invitations and no one creates workspaces here (an internal tool).
  if (!['open', 'invite-only'].includes(signup)) {
    throw new Error("signup must be 'open' or 'invite-only'");
  }
  const inviteOnly = signup === 'invite-only';
  // signupTerms (0.17.11): the policies a new account agrees to, as [{ label, href }] (same-site
  // paths). When set, signup shows one required checkbox linking them and refuses without it, and
  // provisionTenant learns that the terms were accepted (see below).
  if (!Array.isArray(signupTerms) || signupTerms.some(term =>
    !String(term?.label || '').trim() || !/^\/[^/\\]/.test(String(term?.href || '')))) {
    throw new Error('signupTerms must be a list of { label, href } with same-site paths');
  }
  // navigationPaths (0.17.11): GET paths under /api/ that a browser reaches by navigation, such as
  // an OAuth provider's redirect back. They need a session with a workspace chosen like any /api/
  // request, but can't carry X-Workspace-Id; the app binds them to the workspace (e.g. by state).
  if (!Array.isArray(navigationPaths) || navigationPaths.some(item => !/^\/api\/[A-Za-z0-9/_.-]+$/.test(String(item)))) {
    throw new Error('navigationPaths must be a list of /api/ paths');
  }
  const navigations = new Set(navigationPaths);
  const terms = signupTerms.map(term => ({ label: String(term.label).trim(), href: String(term.href) }));
  const brand = normalizeBranding(branding);
  const datastore = new Datastore(pool);
  const dummyHash = hashPassword(crypto.randomBytes(32).toString('hex'));

  function redirect(res, location) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  function signedIn(req) {
    if (!req.session?.user_id) throw new HttpError(401, 'Please sign in.');
    return req.session;
  }

  function tenant(req) {
    signedIn(req);
    const result = tenantFromSession(req.session);
    if (!result?.id) {
      throw new HttpError(409, 'Choose a workspace.', 'workspace_required');
    }
    return result;
  }

  function owner(req) {
    const result = tenant(req);
    if (req.session.role !== 'owner') {
      throw new HttpError(403, 'Only the workspace owner can do that.');
    }
    return result;
  }

  function email(value) {
    const result = String(value || '').trim().toLowerCase();
    if (result.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) {
      throw new HttpError(400, 'Enter a valid email address.');
    }
    return result;
  }

  function password(value) {
    const result = String(value || '');
    if (result.length < 10 || Buffer.byteLength(result, 'utf8') > 72) {
      throw new HttpError(400, 'Use at least 10 characters and no more than 72 UTF-8 bytes.');
    }
    return result;
  }

  function workspaceName(value) {
    const result = String(value || '').trim();
    if (!result || result.length > 120) {
      throw new HttpError(400, 'Enter a workspace name of 1 to 120 characters.');
    }
    return result;
  }

  async function transaction(callback, selectedPool = pool) {
    const client = await selectedPool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function rateLimit(key, maximum) {
    const bucket = crypto.createHash('sha256').update(key).digest('hex');
    const window = new Date(Math.floor(Date.now() / 900000) * 900000);
    const result = await pool.query(`
      INSERT INTO public.saas_rate_limits(bucket_hash, window_start, attempts)
      VALUES ($1, $2, 1)
      ON CONFLICT (bucket_hash, window_start)
      DO UPDATE SET attempts = public.saas_rate_limits.attempts + 1
      RETURNING attempts
    `, [bucket, window]);
    if (result.rows[0].attempts > maximum) {
      throw new HttpError(429, 'Too many attempts. Please try again later.');
    }
  }

  // provisionTenant(client, tenant, { userId, termsAccepted, address }) runs in the creating
  // transaction before the owner's membership exists: userId is the owner-to-be; termsAccepted is
  // true only at signup with signupTerms; address is the request's remote address.
  async function createWorkspace(client, userId, name, context = {}) {
    const id = crypto.randomUUID();
    const slug = `ws-${id}`;
    const schemaName = `tenant_${id.replaceAll('-', '')}`;
    const result = await client.query(`
      INSERT INTO public.tenants(id, name, slug, schema_name)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [id, name, slug, schemaName]);
    await provisionTenant(client, result.rows[0], { userId, termsAccepted: false, address: null, ...context });
    await client.query(`
      INSERT INTO public.tenant_memberships(tenant_id, user_id, role)
      VALUES ($1, $2, 'owner')
    `, [id, userId]);
    return result.rows[0];
  }

  async function rotateSession(req, res, userId, tenantId, client = null) {
    const selectedStore = client ? new Datastore(client) : datastore;
    await destroySession({ req, res, datastore: selectedStore, config: settings });
    await createSession({ res, datastore: selectedStore, config: settings, userId, tenantId });
  }

  function returningBrowser(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    const sessionName = 'pm_sid_' + crypto.createHash('sha256')
      .update(settings.stack).digest('hex').slice(0, 16);
    return Boolean(cookies[ACCOUNT_HINT_COOKIE_NAME] || cookies[sessionName]);
  }

  const security = createAccountSecurity({
    pool, settings, readJson, sendJson, HttpError, signedIn, rateLimit,
    transaction, rotateSession, datastore
  });
  const accountMail = createAccountMail({
    pool, settings, readJson, sendJson, HttpError, signedIn, rateLimit,
    transaction, email, password, hashPassword, consumeFactor: security.consumeFactor
  });
  const requiredAccountTables = ['passkeys','webauthn_challenges','workspace_invitations',
    'account_authenticators','authenticator_enrollments','account_recovery_codes',
    'auth_login_challenges','account_mail_tokens'];
  let schemaReady;
  async function requireAccountSuite() {
    if (!schemaReady) schemaReady = pool.query(`
      SELECT name FROM unnest($1::text[]) AS required(name)
      WHERE to_regclass('public.' || name) IS NULL
    `, [requiredAccountTables]).then(result => {
      if (result.rowCount) throw new HttpError(503, 'Account security migrations are required. Run the application lifecycle.');
    }).catch(error => { schemaReady = null; throw error; });
    await schemaReady;
  }

  const handlePasskeys = createPasskeyHandler({
    pool, settings, readJson, sendJson, HttpError,
    signedIn, rateLimit, rotateSession, completeLogin: security.completeLogin,
    confirmProof: security.confirmProof
  });

  const handleInvitations = createInvitationHandler({
    pool, settings, readJson, sendJson, HttpError, owner,
    transaction, rateLimit, email, password, hashPassword, verifyPassword
  });

  async function handle(req, res, url, serveStatic) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');

    const assets = new Map([
      ['/foundation/security.js', ['security.js', 'text/javascript; charset=utf-8']],
      ['/foundation/invitations.js', ['invitations.js', 'text/javascript; charset=utf-8']],
      ['/foundation/account.js', ['account.js', 'text/javascript; charset=utf-8']],
      ['/foundation/account.css', ['account.css', 'text/css; charset=utf-8']],
      ['/foundation/passkeys.js', ['passkeys.js', 'text/javascript; charset=utf-8']]
    ]);

    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [filename, type] = assets.get(url.pathname);
      const body = await readFile(new URL(`../public/${filename}`, import.meta.url));
      res.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'no-store',
        'Content-Length': body.length
      });
      res.end(body);
      return true;
    }

    const accountPages = ['/login', '/setup', '/workspaces', '/account', '/invite', '/forgot-password', '/reset-password', '/verify-email'];
    const relevant = url.pathname.startsWith('/api/') ||
      ['/', '/index.html', '/app', ...accountPages].includes(url.pathname);
    if (!relevant || url.pathname === '/api/health') return false;

    await requireAccountSuite();
    res.setHeader('Cache-Control', 'no-store');
    try {
      await loadSession({ req, datastore });
    } catch (error) {
      if (error instanceof URIError) throw new HttpError(400, 'Invalid cookie.');
      throw error;
    }

    if (req.session?.user_id) {
      appendAccountHint(res, {
        email: req.session.email,
        display_name: req.session.display_name,
        slug: req.session.slug
      }, settings);
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.headers.origin !== settings.appBaseUrl ||
          req.headers['sec-fetch-site'] === 'cross-site') {
        throw new HttpError(403, 'This request must come from the application.');
      }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        throw new HttpError(415, 'Use an application/json request.');
      }
      await rateLimit(`address:${req.socket.remoteAddress}`, 300);
    }

    if (await security.handle(req, res, url)) return true;
    if (await accountMail.handle(req, res, url)) return true;
    if (await handlePasskeys(req, res, url)) return true;
    if (await handleInvitations(req, res, url)) return true;

    if (inviteOnly && req.method === 'POST' && ['/api/auth/signup', '/api/workspaces'].includes(url.pathname)) {
      throw new HttpError(404, 'Not found.');
    }
    if (inviteOnly && req.method === 'GET' && url.pathname === '/setup') return redirect(res, '/login');

    if (req.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      return redirect(res, !req.session?.user_id
        ? returningBrowser(req) || inviteOnly ? '/login' : '/setup'
        : req.session.tenant_id ? '/app' : '/workspaces');
    }

    if (req.method === 'GET' && url.pathname === '/app') {
      if (!req.session?.user_id) return redirect(res, '/login');
      if (!req.session.tenant_id) return redirect(res, '/workspaces');
      await serveStatic('/index.html', res);
      return true;
    }

    if (req.method === 'GET' && accountPages.includes(url.pathname)) {
      if (['/account', '/workspaces'].includes(url.pathname) && !req.session?.user_id) {
        return redirect(res, '/login');
      }
      if (['/login', '/setup'].includes(url.pathname) && req.session?.user_id) {
        return redirect(res, '/workspaces');
      }
      const body = Buffer.from(renderAccountDocument(
        await readFile(new URL('../public/account.html', import.meta.url), 'utf8'),
        brand
      ));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store', 'Content-Length': body.length
      });
      res.end(body);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/account') {
      const session = req.session;
      sendJson(res, 200, {
        appName: settings.appName, build, release, origin: settings.appBaseUrl,
        branding: brand, signup, signupTerms: terms,
        user: session ? {
          id: session.user_id, email: session.email,
          displayName: session.display_name
        } : null,
        workspace: session?.tenant_id ? {
          id: session.tenant_id, name: session.tenant_name, role: session.role
        } : null
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
      if (req.session?.user_id) throw new HttpError(409, 'You are already signed in.');
      const body = await readJson(req);
      const address = email(body.email);
      await rateLimit(`signup:${address}`, 5);
      const secret = password(body.password);
      if (body.confirmPassword !== undefined && secret !== body.confirmPassword) {
        throw new HttpError(400, 'The passwords do not match.');
      }
      const name = workspaceName(body.workspaceName || 'My workspace');
      if (terms.length && ![true, 'on', 'true'].includes(body.acceptTerms)) {
        throw new HttpError(400, 'Agree to the terms to create an account.');
      }
      const hash = await hashPassword(secret);
      let result;
      try {
        result = await transaction(async client => {
          const user = (await client.query(`
            INSERT INTO public.users(email, password_hash, display_name)
            VALUES ($1, $2, $3) RETURNING id
          `, [address, hash, String(body.displayName || '').trim().slice(0, 80)])).rows[0];
          const workspace = await createWorkspace(client, user.id, name,
            { termsAccepted: terms.length > 0, address: req.socket?.remoteAddress || null });
          return { userId: user.id, tenantId: workspace.id };
        }, provisioningPool);
      } catch (error) {
        if (error.code === '23505') {
          throw new HttpError(409, 'An account with those details already exists. Please sign in.');
        }
        throw error;
      }
      await rotateSession(req, res, result.userId, result.tenantId);
      const newUser = (await pool.query('SELECT * FROM public.users WHERE id=$1', [result.userId])).rows[0];
      accountMail.requestLink(newUser, 'verify_email').catch(() => {
        console.error(JSON.stringify({ at: new Date().toISOString(), stack: settings.stack,
          event: 'signup_verification_not_accepted' }));
      });
      sendJson(res, 201, { ok: true, redirectUrl: '/app' });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      const body = await readJson(req);
      const address = email(body.email);
      await rateLimit(`login:${address}`, 20);
      const secret = String(body.password || '');
      if (Buffer.byteLength(secret, 'utf8') > 72) {
        throw new HttpError(401, 'The email or password is incorrect.');
      }
      const user = (await pool.query(
        'SELECT id, password_hash, auth_revision FROM public.users WHERE email = $1',
        [address]
      )).rows[0];
      const matches = await verifyPassword(secret, user?.password_hash || await dummyHash);
      if (!user?.password_hash || !matches) {
        throw new HttpError(401, 'The email or password is incorrect.');
      }
      sendJson(res, 200, await security.completeLogin(req, res, user.id, null, accountRevision(user)));
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      await destroySession({ req, res, datastore, config: settings });
      sendJson(res, 200, { ok: true, redirectUrl: '/login' });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/account/password') {
      const session = signedIn(req);
      await rateLimit(`password:${session.user_id}`, 10);
      const body = await readJson(req);
      const next = password(body.password);
      if (next !== body.confirmPassword) {
        throw new HttpError(400, 'The passwords do not match.');
      }
      const current = (await pool.query(
        'SELECT password_hash FROM public.users WHERE id = $1',
        [session.user_id]
      )).rows[0];
      if (!current?.password_hash ||
          !await verifyPassword(String(body.currentPassword || '').slice(0, 512), current.password_hash)) {
        throw new HttpError(403, 'The current password is incorrect.');
      }
      const hash = await hashPassword(next);
      await transaction(async client => {
        await security.confirmProof(client, req, body);
        const updated = await client.query(`
          UPDATE public.users SET password_hash = $2, auth_revision=gen_random_uuid(), updated_at = now()
          WHERE id = $1 AND password_hash = $3 RETURNING id
        `, [session.user_id, hash, current.password_hash]);
        if (!updated.rowCount) throw new HttpError(409, 'Account security changed. Please sign in again.');
        await client.query('DELETE FROM public.sessions WHERE user_id = $1', [session.user_id]);
        await client.query('DELETE FROM public.auth_login_challenges WHERE user_id=$1', [session.user_id]);
        await client.query('DELETE FROM public.webauthn_challenges WHERE user_id=$1', [session.user_id]);
        await rotateSession(req, res, session.user_id, session.tenant_id || null, client);
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/workspaces') {
      const session = signedIn(req);
      const rows = await pool.query(`
        SELECT t.id, t.name, t.slug, m.role
        FROM public.tenant_memberships m
        JOIN public.tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND t.status = 'active'
        ORDER BY lower(t.name), t.id
      `, [session.user_id]);
      sendJson(res, 200, {
        workspaces: rows.rows, currentWorkspaceId: session.tenant_id || null
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/workspaces') {
      const session = signedIn(req);
      await rateLimit(`workspace-create:${session.user_id}`, 10);
      const body = await readJson(req);
      const name = workspaceName(body.name);
      const workspace = await transaction(client =>
        createWorkspace(client, session.user_id, name, { address: req.socket?.remoteAddress || null }), provisioningPool);
      sendJson(res, 201, { workspace });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/workspaces/select') {
      const session = signedIn(req);
      const body = await readJson(req);
      if (!idPattern.test(String(body.workspaceId || ''))) {
        throw new HttpError(400, 'Choose a workspace.');
      }
      const active = await pool.query(
        "SELECT id FROM public.tenants WHERE id = $1 AND status = 'active'",
        [body.workspaceId]
      );
      if (!active.rowCount || !await datastore.selectSessionWorkspace(
        session.session_id, session.user_id, body.workspaceId
      )) {
        throw new HttpError(403, 'You do not have access to that workspace.');
      }
      sendJson(res, 200, { ok: true, redirectUrl: '/app' });
      return true;
    }

    if (req.method === 'PATCH' && url.pathname === '/api/workspaces/current') {
      const workspace = owner(req);
      const body = await readJson(req);
      const result = await pool.query(`
        UPDATE public.tenants t SET name = $3, updated_at = now()
        WHERE t.id = $1 AND EXISTS (
          SELECT 1 FROM public.tenant_memberships
          WHERE tenant_id = t.id AND user_id = $2 AND role = 'owner'
        ) RETURNING id
      `, [workspace.id, req.session.user_id, workspaceName(body.name)]);
      if (!result.rowCount) throw new HttpError(403, 'Workspace ownership changed.');
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (url.pathname.startsWith('/api/auth/') ||
        url.pathname.startsWith('/api/account/') ||
        url.pathname.startsWith('/api/workspaces')) {
      signedIn(req);
      throw new HttpError(404, 'Not found.');
    }

    if (url.pathname.startsWith('/api/')) {
      req.tenantContext = tenant(req);
      const navigation = req.method === 'GET' && navigations.has(url.pathname);
      if (!navigation && req.headers['x-workspace-id'] !== req.tenantContext.id) {
        throw new HttpError(409, 'The selected workspace changed. Choose it again.', 'workspace_changed');
      }
      if (!['owner', 'member'].includes(req.session.role)) {
        throw new HttpError(403, 'Workspace membership is required.');
      }
    }
    return false;
  }

  return { handle, signup };
}
