import crypto from 'node:crypto';
import { parseCookies, verifyPassword, destroySession } from './auth.js';
import { digest, accountRevision, base32, sealSecret, openSecret, verifyTotp,
  recoveryCodes, recoveryDigest } from './totp.js';

export async function revokeSessions(client, userId, currentSessionId, body) {
  await client.query('SELECT id FROM public.users WHERE id=$1 FOR UPDATE', [userId]);
  if (body.allOthers === true) {
    const result = await client.query(
      'DELETE FROM public.sessions WHERE user_id=$1 AND id<>$2', [userId, currentSessionId]);
    await client.query('DELETE FROM public.auth_login_challenges WHERE user_id=$1', [userId]);
    await client.query('DELETE FROM public.webauthn_challenges WHERE user_id=$1', [userId]);
    await client.query('UPDATE public.users SET auth_revision=gen_random_uuid() WHERE id=$1', [userId]);
    return result.rowCount;
  }
  if (!/^[a-f0-9]{64}$/.test(String(body.id || ''))) return 0;
  const sessions = await client.query('SELECT id FROM public.sessions WHERE user_id=$1', [userId]);
  const target = sessions.rows.find(row => digest(row.id) === body.id && row.id !== currentSessionId);
  if (!target) return 0;
  return (await client.query('DELETE FROM public.sessions WHERE user_id=$1 AND id=$2',
    [userId, target.id])).rowCount;
}

export function createAccountSecurity({ pool, settings, readJson, sendJson, HttpError,
  signedIn, rateLimit, transaction, rotateSession, datastore }) {
  const key = process.env.AUTHENTICATOR_ENCRYPTION_KEY;
  if (!/^[a-f0-9]{64}$/i.test(String(key || ''))) {
    throw new Error('Account security requires AUTHENTICATOR_ENCRYPTION_KEY from the platform secret environment');
  }
  const cookieName = `pm_mfa_${digest(settings.stack).slice(0, 16)}`;
  const binding = userId => `${settings.stack}:${userId}`;
  function cookie(res, token = '') {
    const value = `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/api/auth/mfa/; ` +
      `Max-Age=${token ? 300 : 0}${settings.cookieSecure ? '; Secure' : ''}`;
    const prior = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(prior ? [].concat(prior) : []), value]);
  }

  async function consumeFactor(client, userId, code) {
    const factor = (await client.query(
      'SELECT * FROM public.account_authenticators WHERE user_id=$1 FOR UPDATE', [userId])).rows[0];
    if (!factor) return false;
    const step = verifyTotp(openSecret(factor.secret_ciphertext, key, binding(userId)),
      String(code || '').trim(), factor.last_step);
    if (step !== null) {
      await client.query('UPDATE public.account_authenticators SET last_step=$2 WHERE user_id=$1',
        [userId, step]);
      return true;
    }
    const recovery = await client.query(`
      UPDATE public.account_recovery_codes SET used_at=now()
      WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL RETURNING code_hash
    `, [userId, recoveryDigest(userId, code)]);
    if (!recovery.rowCount) throw new HttpError(403, 'The authenticator or recovery code is invalid or already used.');
    return true;
  }

  async function confirmProof(client, req, body, factorRequired = true) {
    const session = signedIn(req);
    const user = (await client.query(
      'SELECT id,email,password_hash,auth_revision FROM public.users WHERE id=$1 FOR UPDATE', [session.user_id])).rows[0];
    const active = await client.query(
      'SELECT 1 FROM public.sessions WHERE id=$1 AND user_id=$2 AND expires_at>now()',
      [session.session_id, session.user_id]);
    if (!active.rowCount) throw new HttpError(401, 'Please sign in again.');
    const secret = String(body.currentPassword || '');
    if (!user || !secret || Buffer.byteLength(secret) > 72 ||
        !await verifyPassword(secret, user.password_hash)) {
      throw new HttpError(403, 'The current password is incorrect.');
    }
    if (factorRequired) await consumeFactor(client, user.id, body.code);
    return user;
  }

  async function completeLogin(req, res, userId, tenantId, revision) {
    return transaction(async client => {
      const user = (await client.query(
        'SELECT id,password_hash,auth_revision FROM public.users WHERE id=$1 FOR UPDATE', [userId])).rows[0];
      if (!user || accountRevision(user) !== revision) {
        throw new HttpError(401, 'Account security changed. Please sign in again.');
      }
      const factor = (await client.query(
        'SELECT factor_id FROM public.account_authenticators WHERE user_id=$1', [userId])).rows[0];
      if (!factor) {
        await rotateSession(req, res, userId, tenantId, client);
        return { ok: true, redirectUrl: tenantId ? '/app' : '/workspaces' };
      }
      const token = crypto.randomBytes(32).toString('base64url');
      await client.query('DELETE FROM public.auth_login_challenges WHERE expires_at<=now()');
      await client.query(`
        INSERT INTO public.auth_login_challenges
          (token_hash,user_id,factor_id,password_revision,expires_at)
        VALUES ($1,$2,$3,$4,now()+interval '5 minutes')
      `, [digest(token), userId, factor.factor_id, revision]);
      // A pending factor challenge never has an application session.
      await destroySession({ req, res, datastore: {
        deleteSession: id => client.query('DELETE FROM public.sessions WHERE id=$1', [id])
      }, config: settings });
      cookie(res, token);
      return { mfaRequired: true };
    });
  }

  async function storeRecoveryCodes(client, userId) {
    const codes = recoveryCodes();
    await client.query('DELETE FROM public.account_recovery_codes WHERE user_id=$1', [userId]);
    for (const code of codes) await client.query(`
      INSERT INTO public.account_recovery_codes(user_id,code_hash) VALUES ($1,$2)
    `, [userId, recoveryDigest(userId, code)]);
    return codes;
  }

  async function handle(req, res, url) {
    const path = url.pathname;
    if (path === '/api/auth/mfa/verify' && req.method === 'POST') {
      const body = await readJson(req);
      const token = parseCookies(req.headers.cookie || '')[cookieName] || '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(401, 'Sign in again to request a new code challenge.');
      const tokenHash = digest(token);
      await rateLimit(`mfa-challenge:${tokenHash}`, 20);
      const subject = (await pool.query(
        'SELECT user_id FROM public.auth_login_challenges WHERE token_hash=$1', [tokenHash])).rows[0];
      if (!subject) throw new HttpError(401, 'This sign-in challenge has expired. Sign in again.');
      await rateLimit(`mfa-user:${subject.user_id}`, 20);
      const valid = await transaction(async client => {
        const user = (await client.query(
          'SELECT password_hash,auth_revision FROM public.users WHERE id=$1 FOR UPDATE', [subject.user_id])).rows[0];
        const challenge = (await client.query(`
          SELECT * FROM public.auth_login_challenges
          WHERE token_hash=$1 AND expires_at>now() AND attempts<5 FOR UPDATE
        `, [tokenHash])).rows[0];
        if (!user || !challenge || accountRevision(user) !== challenge.password_revision) return false;
        await client.query('UPDATE public.auth_login_challenges SET attempts=attempts+1 WHERE token_hash=$1', [tokenHash]);
        try {
          if (!await consumeFactor(client, subject.user_id, body.code)) return false;
        } catch (error) {
          if (error.status === 403) return false;
          throw error;
        }
        await client.query('DELETE FROM public.auth_login_challenges WHERE token_hash=$1', [tokenHash]);
        await rotateSession(req, res, subject.user_id, null, client);
        return true;
      });
      if (!valid) throw new HttpError(401, 'The code is invalid, already used, or the challenge expired.');
      cookie(res);
      sendJson(res, 200, { ok: true, redirectUrl: '/workspaces' });
      return true;
    }
    if (path === '/api/auth/mfa/cancel' && req.method === 'POST') {
      const token = parseCookies(req.headers.cookie || '')[cookieName] || '';
      await pool.query('DELETE FROM public.auth_login_challenges WHERE token_hash=$1', [digest(token)]);
      cookie(res);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (path === '/api/account/security' && req.method === 'GET') {
      const session = signedIn(req);
      const result = await pool.query(`
        SELECT u.email_verified_at,
          EXISTS(SELECT 1 FROM public.account_authenticators a WHERE a.user_id=u.id) AS mfa_enabled,
          (SELECT count(*)::integer FROM public.account_recovery_codes r
           WHERE r.user_id=u.id AND r.used_at IS NULL) AS recovery_codes_remaining
        FROM public.users u WHERE u.id=$1
      `, [session.user_id]);
      sendJson(res, 200, result.rows[0]); return true;
    }
    if (path === '/api/account/sessions' && req.method === 'GET') {
      const session = signedIn(req);
      const result = await pool.query(`
        SELECT id,created_at,last_seen_at,expires_at FROM public.sessions
        WHERE user_id=$1 AND expires_at>now() ORDER BY last_seen_at DESC
      `, [session.user_id]);
      sendJson(res, 200, { sessions: result.rows.map(row => ({
        id: digest(row.id), current: row.id === session.session_id,
        createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.expires_at
      })) }); return true;
    }
    const actions = new Set([
      '/api/account/authenticator/start','/api/account/authenticator/confirm',
      '/api/account/authenticator/disable','/api/account/recovery/regenerate',
      '/api/account/sessions/revoke'
    ]);
    if (!actions.has(path) || req.method !== 'POST') return false;
    const session = signedIn(req);
    await rateLimit(`security:${session.user_id}`, 20);
    const body = await readJson(req);
    if (path === '/api/account/sessions/revoke') {
      const revoked = await transaction(client =>
        revokeSessions(client, session.user_id, session.session_id, body));
      sendJson(res, 200, { revoked }); return true;
    }
    if (path === '/api/account/authenticator/start') {
      const secret = crypto.randomBytes(20);
      await transaction(async client => {
        const user = await confirmProof(client, req, body, false);
        const existing = await client.query(
          'SELECT 1 FROM public.account_authenticators WHERE user_id=$1', [user.id]);
        if (existing.rowCount) throw new HttpError(409, 'An authenticator is already enabled.');
        await client.query(`
          INSERT INTO public.authenticator_enrollments
            (user_id,session_id,secret_ciphertext,password_revision,expires_at)
          VALUES ($1,$2,$3,$4,now()+interval '5 minutes')
          ON CONFLICT(user_id) DO UPDATE SET session_id=excluded.session_id,
            secret_ciphertext=excluded.secret_ciphertext,
            password_revision=excluded.password_revision,expires_at=excluded.expires_at
        `, [user.id, session.session_id, sealSecret(secret, key, binding(user.id)), accountRevision(user)]);
      });
      const seed = base32(secret);
      const uri = new URL(`otpauth://totp/${encodeURIComponent(settings.appName + ':' + session.email)}`);
      uri.searchParams.set('secret', seed); uri.searchParams.set('issuer', settings.appName);
      uri.searchParams.set('algorithm', 'SHA1'); uri.searchParams.set('digits', '6'); uri.searchParams.set('period', '30');
      sendJson(res, 200, { secret: seed, uri: uri.href }); return true;
    }
    if (path === '/api/account/authenticator/confirm') {
      const codes = await transaction(async client => {
        const user = (await client.query(
          'SELECT password_hash,auth_revision FROM public.users WHERE id=$1 FOR UPDATE', [session.user_id])).rows[0];
        const pending = (await client.query(`
          SELECT * FROM public.authenticator_enrollments
          WHERE user_id=$1 AND session_id=$2 AND expires_at>now() FOR UPDATE
        `, [session.user_id, session.session_id])).rows[0];
        if (!pending || !user || pending.password_revision !== accountRevision(user)) {
          throw new HttpError(409, 'Authenticator setup expired. Start again.');
        }
        const step = verifyTotp(openSecret(pending.secret_ciphertext, key, binding(session.user_id)), String(body.code || '').trim());
        if (step === null) throw new HttpError(403, 'Enter the current six-digit authenticator code.');
        await client.query(`
          INSERT INTO public.account_authenticators(user_id,secret_ciphertext,last_step) VALUES ($1,$2,$3)
        `, [session.user_id, pending.secret_ciphertext, step]);
        const generated = await storeRecoveryCodes(client, session.user_id);
        await client.query('UPDATE public.users SET auth_revision=gen_random_uuid() WHERE id=$1', [session.user_id]);
        await client.query('DELETE FROM public.sessions WHERE user_id=$1', [session.user_id]);
        await client.query('DELETE FROM public.webauthn_challenges WHERE user_id=$1', [session.user_id]);
        await rotateSession(req, res, session.user_id, session.tenant_id, client);
        return generated;
      });
      sendJson(res, 201, { ok: true, recoveryCodes: codes }); return true;
    }
    const codes = await transaction(async client => {
      const user = await confirmProof(client, req, body);
      const exists = await client.query('SELECT 1 FROM public.account_authenticators WHERE user_id=$1', [user.id]);
      if (!exists.rowCount) throw new HttpError(409, 'Enable an authenticator first.');
      let generated = null;
      if (path === '/api/account/authenticator/disable') {
        await client.query('DELETE FROM public.account_authenticators WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM public.account_recovery_codes WHERE user_id=$1', [user.id]);
      } else generated = await storeRecoveryCodes(client, user.id);
      await client.query('UPDATE public.users SET auth_revision=gen_random_uuid() WHERE id=$1', [user.id]);
      await client.query('DELETE FROM public.auth_login_challenges WHERE user_id=$1', [user.id]);
      await client.query('DELETE FROM public.sessions WHERE user_id=$1', [user.id]);
      await client.query('DELETE FROM public.webauthn_challenges WHERE user_id=$1', [user.id]);
      await rotateSession(req, res, user.id, session.tenant_id, client);
      return generated;
    });
    sendJson(res, 200, { ok: true, ...(codes ? { recoveryCodes: codes } : {}) }); return true;
  }
  return { handle, completeLogin, confirmProof, consumeFactor };
}
