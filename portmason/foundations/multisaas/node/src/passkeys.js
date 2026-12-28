
import crypto from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} from '@simplewebauthn/server';
import { parseCookies } from './auth.js';
import { accountRevision } from './totp.js';
import { providerName, passkeyName } from './passkey-names.js';

export function createPasskeyHandler({
  pool, settings, readJson, sendJson, HttpError,
  signedIn, rateLimit, rotateSession, completeLogin, confirmProof
}) {
  const rpID = new URL(settings.appBaseUrl).hostname;
  const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  const cookieName = `pm_webauthn_${digest(settings.stack).slice(0, 16)}`;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function appendCookie(res, token, clear = false) {
    const cookie = [
      `${cookieName}=${clear ? '' : token}`,
      'HttpOnly', 'SameSite=Strict', 'Path=/api/auth/passkey/',
      `Max-Age=${clear ? 0 : 300}`,
      settings.cookieSecure ? 'Secure' : ''
    ].filter(Boolean).join('; ');
    const existing = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [
      ...(existing ? Array.isArray(existing) ? existing : [existing] : []),
      cookie
    ]);
  }

  async function transaction(callback) {
    const client = await pool.connect();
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

  async function confirmPassword(req, value, code) {
    return transaction(client => confirmProof(client, req, { currentPassword: value, code }));
  }

  // Passkey names arrive with sql/005_passkey_names.sql. Until an application has run it, passkeys
  // are listed with a name made from their date and can't be renamed; nothing else changes.
  let namesReady;
  async function namesColumn() {
    if (namesReady === undefined) {
      namesReady = pool.query(`
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'passkeys' AND column_name = 'name'
      `).then(result => result.rowCount > 0, error => { namesReady = undefined; throw error; });
    }
    const ready = await namesReady;
    if (!ready) namesReady = undefined;  // looked up again next time, so it starts working once migrated
    return ready;
  }
  const dated = createdAt => `Passkey added ${new Date(createdAt).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;

  async function keys(userId) {
    return (await pool.query(
      'SELECT * FROM public.passkeys WHERE user_id = $1 ORDER BY created_at',
      [userId]
    )).rows;
  }

  async function challenge(userId, purpose, value, binding) {
    await pool.query(`
      DELETE FROM public.webauthn_challenges
      WHERE expires_at < now() - interval '1 day'
    `);
    return (await pool.query(`
      INSERT INTO public.webauthn_challenges
        (user_id, tenant_id, purpose, challenge, expires_at)
      VALUES ($1, NULL, $2, $3, now() + interval '5 minutes')
      RETURNING id
    `, [userId, purpose, JSON.stringify({
      challenge: value, binding: digest(binding)
    })])).rows[0].id;
  }

  async function lockedChallenge(client, id, purpose, binding, userId = null) {
    if (!uuid.test(String(id || '')) || !binding) {
      throw new HttpError(401, 'The passkey request expired. Please try again.');
    }
    const row = (await client.query(`
      SELECT * FROM public.webauthn_challenges
      WHERE id = $1 AND purpose = $2
        AND expires_at > now() AND used_at IS NULL
      FOR UPDATE
    `, [id, purpose])).rows[0];

    let data;
    try { data = JSON.parse(row?.challenge || 'null'); } catch {}
    if (!row || !data?.challenge || data.binding !== digest(binding) ||
        (userId && row.user_id !== userId)) {
      throw new HttpError(401, 'The passkey request expired. Please try again.');
    }
    return { row, expectedChallenge: data.challenge };
  }

  async function consumed(client, id) {
    await client.query(
      'UPDATE public.webauthn_challenges SET used_at = now() WHERE id = $1',
      [id]
    );
  }

  return async function handle(req, res, url) {
    const path = url.pathname;
    const known = [
      '/api/auth/passkey/register/options',
      '/api/auth/passkey/register/verify',
      '/api/auth/passkey/login/options',
      '/api/auth/passkey/login/verify',
      '/api/account/passkeys',
      '/api/account/passkeys/remove',
      '/api/account/passkeys/rename'
    ];
    if (!known.includes(path)) return false;

    if (path === '/api/account/passkeys' && req.method === 'GET') {
      const session = signedIn(req);
      const items = await keys(session.user_id);
      sendJson(res, 200, {
        passkeys: items.map(item => ({
          id: item.credential_id,
          name: item.name || dated(item.created_at),
          createdAt: item.created_at,
          lastUsedAt: item.last_used_at,
          backedUp: item.backed_up
        }))
      });
      return true;
    }

    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const body = await readJson(req);

    if (path === '/api/auth/passkey/register/options') {
      const session = signedIn(req);
      await rateLimit(`passkey-enroll:${session.user_id}`, 20);
      await confirmPassword(req, body.currentPassword, body.code);
      const existing = await keys(session.user_id);
      const options = await generateRegistrationOptions({
        rpName: settings.appName, rpID,
        userID: new TextEncoder().encode(session.user_id),
        userName: session.email,
        userDisplayName: session.display_name || session.email,
        attestationType: 'none',
        authenticatorSelection: {
          residentKey: 'preferred', userVerification: 'required'
        },
        excludeCredentials: existing.map(item => ({
          id: item.credential_id, transports: item.transports || []
        }))
      });
      const challengeId = await challenge(
        session.user_id, 'registration', options.challenge, session.session_id
      );
      sendJson(res, 200, { options, challengeId });
      return true;
    }

    if (path === '/api/auth/passkey/register/verify') {
      const session = signedIn(req);
      await rateLimit(`passkey-enroll-verify:${session.user_id}`, 30);
      await transaction(async client => {
        const stored = await lockedChallenge(
          client, body.challengeId, 'registration',
          session.session_id, session.user_id
        );
        let verification;
        try {
          verification = await verifyRegistrationResponse({
            response: body.credential,
            expectedChallenge: stored.expectedChallenge,
            expectedOrigin: settings.appBaseUrl,
            expectedRPID: rpID,
            requireUserVerification: true
          });
        } catch {
          throw new HttpError(400, 'Passkey registration could not be verified.');
        }
        if (!verification.verified || !verification.registrationInfo) {
          throw new HttpError(400, 'Passkey registration could not be verified.');
        }
        const info = verification.registrationInfo;
        const transports = (body.credential?.response?.transports || [])
          .filter(item => ['usb','nfc','ble','internal','hybrid','smart-card'].includes(item));
        const values = [
          info.credential.id, session.user_id,
          Buffer.from(info.credential.publicKey), info.credential.counter,
          transports, info.credentialDeviceType, info.credentialBackedUp
        ];
        const named = await namesColumn();
        const result = await client.query(named ? `
          INSERT INTO public.passkeys(
            credential_id, user_id, tenant_id, public_key, counter,
            transports, device_type, backed_up, name, aaguid
          )
          VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (credential_id) DO NOTHING RETURNING credential_id
        ` : `
          INSERT INTO public.passkeys(
            credential_id, user_id, tenant_id, public_key, counter,
            transports, device_type, backed_up
          )
          VALUES ($1, $2, NULL, $3, $4, $5, $6, $7)
          ON CONFLICT (credential_id) DO NOTHING RETURNING credential_id
        `, named ? [...values, providerName(info.aaguid, transports), info.aaguid || null] : values);
        if (!result.rowCount) throw new HttpError(409, 'That passkey is already registered.');
        await consumed(client, stored.row.id);
      });
      sendJson(res, 201, { ok: true });
      return true;
    }

    if (path === '/api/auth/passkey/login/options') {
      const email = String(body.email || '').trim().toLowerCase();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new HttpError(400, 'Enter your email address first.');
      }
      await rateLimit(`passkey-login:${email}`, 20);
      const user = (await pool.query(
        'SELECT id FROM public.users WHERE email = $1', [email]
      )).rows[0];
      const existing = user ? await keys(user.id) : [];
      if (!existing.length) {
        throw new HttpError(401, 'Passkey logon is unavailable. Use your email and password.');
      }
      const options = await generateAuthenticationOptions({
        rpID, userVerification: 'required',
        allowCredentials: existing.map(item => ({
          id: item.credential_id, transports: item.transports || []
        }))
      });
      const token = crypto.randomBytes(32).toString('base64url');
      const challengeId = await challenge(
        user.id, 'authentication', options.challenge, token
      );
      appendCookie(res, token);
      sendJson(res, 200, { options, challengeId });
      return true;
    }

    if (path === '/api/auth/passkey/login/verify') {
      await rateLimit(`passkey-verify:${String(body.challengeId || '').slice(0, 64)}`, 20);
      const token = parseCookies(req.headers.cookie || '')[cookieName];
      const login = await transaction(async client => {
        const stored = await lockedChallenge(
          client, body.challengeId, 'authentication', token
        );
        const user = (await client.query(
          'SELECT password_hash,auth_revision FROM public.users WHERE id=$1 FOR UPDATE',
          [stored.row.user_id])).rows[0];
        if (!user) throw new HttpError(401, 'Account unavailable.');
        const credential = (await client.query(`
          SELECT * FROM public.passkeys
          WHERE credential_id = $1 AND user_id = $2 FOR UPDATE
        `, [
          String(body.credential?.id || '').slice(0, 2048),
          stored.row.user_id
        ])).rows[0];
        if (!credential) throw new HttpError(401, 'Passkey logon could not be verified.');

        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response: body.credential,
            expectedChallenge: stored.expectedChallenge,
            expectedOrigin: settings.appBaseUrl,
            expectedRPID: rpID,
            credential: {
              id: credential.credential_id,
              publicKey: new Uint8Array(credential.public_key),
              counter: Number(credential.counter),
              transports: credential.transports || []
            },
            requireUserVerification: true
          });
        } catch {
          throw new HttpError(401, 'Passkey logon could not be verified.');
        }
        if (!verification.verified) {
          throw new HttpError(401, 'Passkey logon could not be verified.');
        }
        await client.query(`
          UPDATE public.passkeys
          SET counter = $2, last_used_at = now(), backed_up = $3
          WHERE credential_id = $1
        `, [
          credential.credential_id,
          verification.authenticationInfo.newCounter,
          verification.authenticationInfo.credentialBackedUp
        ]);
        await consumed(client, stored.row.id);
        return { userId: credential.user_id, revision: accountRevision(user) };
      });
      appendCookie(res, '', true);
      sendJson(res, 200, await completeLogin(req, res, login.userId, null, login.revision));
      return true;
    }

    // Renaming changes only the label its owner sees, so it needs no password: just a session.
    if (path === '/api/account/passkeys/rename') {
      const session = signedIn(req);
      await rateLimit(`passkey-rename:${session.user_id}`, 30);
      const name = passkeyName(body.name);
      if (!name) throw new HttpError(400, 'Use a name of 1 to 64 characters.');
      if (!await namesColumn()) {
        throw new HttpError(503, 'Account security migrations are required. Run the application lifecycle.');
      }
      const result = await pool.query(
        'UPDATE public.passkeys SET name = $3 WHERE credential_id = $1 AND user_id = $2 RETURNING name',
        [String(body.credentialId || ''), session.user_id, name]
      );
      if (!result.rowCount) throw new HttpError(404, 'That passkey was not found.');
      sendJson(res, 200, { ok: true, name: result.rows[0].name });
      return true;
    }

    if (path === '/api/account/passkeys/remove') {
      const session = signedIn(req);
      await rateLimit(`passkey-remove:${session.user_id}`, 20);
      await confirmPassword(req, body.currentPassword, body.code);
      const result = await pool.query(`
        DELETE FROM public.passkeys
        WHERE credential_id = $1 AND user_id = $2 RETURNING credential_id
      `, [
        String(body.credentialId || '').slice(0, 2048), session.user_id
      ]);
      if (!result.rowCount) throw new HttpError(404, 'Passkey not found.');
      sendJson(res, 200, { ok: true });
      return true;
    }

    throw new HttpError(404, 'Not found.');
  };
}
