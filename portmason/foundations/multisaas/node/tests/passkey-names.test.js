// Passkey names (sql/005_passkey_names.sql) and the reset-link account check. Real migrations in
// an in-memory Postgres, real requests through createFoundation; only WebAuthn verification is
// replaced, since a test can't produce a genuine authenticator response.
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import { accountRevision, digest } from '../src/totp.js';
import { providerName, passkeyName } from '../src/passkey-names.js';

vi.mock('@simplewebauthn/server', async original => ({
  ...await original(),
  verifyRegistrationResponse: vi.fn(async ({ response }) => ({
    verified: true,
    registrationInfo: {
      aaguid: response.testAaguid,
      credential: { id: response.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: true
    }
  }))
}));

const settings = { appName: 'Names test', stack: 'names-test',
  appBaseUrl: 'https://names.example', sessionTtlHours: 24, cookieSecure: true };
const sql = file => readFile(new URL('../sql/' + file, import.meta.url), 'utf8');
const response = () => {
  const headers = new Map();
  return { headers, getHeader: name => headers.get(name), setHeader: (name, value) => headers.set(name, value) };
};
const request = (method, pathname, body = {}, cookie = '') => ({
  method, body, pathname, socket: { remoteAddress: '127.0.0.1' },
  headers: { origin: settings.appBaseUrl, 'content-type': 'application/json', cookie }
});
const cookieHeader = (res, prefix) => [].concat(res.getHeader('Set-Cookie') || [])
  .map(value => value.split(';')[0]).findLast(value => value.startsWith(prefix));

// A database with the first four foundation migrations, and optionally the fifth, behind a fresh
// foundation (each foundation looks up the name column once).
async function stack({ withNames }) {
  process.env.STACK = settings.stack;
  process.env.AUTHENTICATOR_ENCRYPTION_KEY = 'ab'.repeat(32);
  const db = new PGlite();
  await db.waitReady;
  const query = async (...args) => {
    const result = await db.query(...args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  for (const file of ['001_core.sql', '002_passkeys.sql', '003_invitations.sql', '004_account_security.sql']) {
    await db.exec(await sql(file));
  }
  if (withNames) await db.exec(await sql('005_passkey_names.sql'));
  const { createFoundation } = await import('../src/server.js');
  const foundation = createFoundation({ pool, provisioningPool: pool, settings,
    provisionTenant() { throw new Error('not used'); },
    readJson: async req => req.body, sendJson: (res, status, data) => { res.status = status; res.data = data; } });
  const call = async (method, path, body, cookie) => {
    const res = response();
    try {
      await foundation.handle(request(method, path, body, cookie), res, new URL(path, settings.appBaseUrl), () => {});
    } catch (error) {
      res.status = error.status; res.data = { error: error.message };
    }
    return res;
  };
  const auth = await import('../src/auth.js');
  // A user without an authenticator, signed in with a password.
  const person = async email => {
    const id = crypto.randomUUID();
    await db.query('INSERT INTO public.users(id,email,password_hash) VALUES ($1,$2,$3)',
      [id, email, await auth.hashPassword('test password 123')]);
    const login = await call('POST', '/api/auth/login', { email, password: 'test password 123' });
    return { id, email, cookie: cookieHeader(login, 'pm_sid_') };
  };
  return { db, call, person };
}

describe('default passkey names', () => {
  it('names a passkey after its provider, case-insensitively', () => {
    expect(providerName('EA9B8D66-4D01-1D21-3CE4-B6B48CB575D4')).toBe('Google Password Manager');
    expect(providerName('fbfc3007-154e-4ecc-8c0b-6e020557d7bd')).toBe('Apple Passwords');
    expect(providerName('08987058-cadc-4b81-b6e1-30de50dcbe96')).toBe('Windows Hello');
  });
  it('falls back to "Security key" or "Passkey" for providers it does not know', () => {
    expect(providerName('00000000-0000-0000-0000-000000000000', ['usb'])).toBe('Security key');
    expect(providerName('12345678-1234-1234-1234-123456789abc', ['nfc'])).toBe('Security key');
    expect(providerName(undefined, ['internal', 'hybrid'])).toBe('Passkey');
  });
  it('accepts typed names of 1 to 64 characters, tidied', () => {
    expect(passkeyName('  Work\tlaptop ')).toBe('Work laptop');
    expect(passkeyName('Clé USB 🔑')).toBe('Clé USB 🔑');
    expect(passkeyName('   ')).toBeNull();
    expect(passkeyName('x'.repeat(65))).toBeNull();
    expect(passkeyName('x'.repeat(64))).toHaveLength(64);
  });
});

describe('passkey names, migrated', () => {
  let s, alice, bob;
  beforeAll(async () => {
    s = await stack({ withNames: true });
    alice = await person('alice@example.test');
    bob = await person('bob@example.test');
  }, 60000);
  afterAll(async () => { await s?.db.close(); });
  const person = email => s.person(email);

  it('names a newly registered passkey after its provider', async () => {
    const started = await s.call('POST', '/api/auth/passkey/register/options',
      { currentPassword: 'test password 123' }, alice.cookie);
    expect(started.status).toBe(200);
    const verified = await s.call('POST', '/api/auth/passkey/register/verify', {
      challengeId: started.data.challengeId,
      credential: { id: 'cred-alice', testAaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', response: { transports: ['hybrid'] } }
    }, alice.cookie);
    expect(verified.status).toBe(201);
    const listed = await s.call('GET', '/api/account/passkeys', {}, alice.cookie);
    expect(listed.data.passkeys.map(key => key.name)).toEqual(['Google Password Manager']);
    const row = (await s.db.query("SELECT aaguid FROM public.passkeys WHERE credential_id='cred-alice'")).rows[0];
    expect(row.aaguid).toBe('ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4');
  });

  it('lets the owner rename it, and nobody else', async () => {
    const renamed = await s.call('POST', '/api/account/passkeys/rename',
      { credentialId: 'cred-alice', name: '  Pixel   phone ' }, alice.cookie);
    expect(renamed).toMatchObject({ status: 200, data: { name: 'Pixel phone' } });
    const listed = await s.call('GET', '/api/account/passkeys', {}, alice.cookie);
    expect(listed.data.passkeys[0].name).toBe('Pixel phone');

    const stranger = await s.call('POST', '/api/account/passkeys/rename',
      { credentialId: 'cred-alice', name: 'Taken over' }, bob.cookie);
    expect(stranger.status).toBe(404);
    expect((await s.call('POST', '/api/account/passkeys/rename',
      { credentialId: 'cred-alice', name: 'x'.repeat(65) }, alice.cookie)).status).toBe(400);
    expect((await s.call('POST', '/api/account/passkeys/rename',
      { credentialId: 'cred-alice', name: 'No session' })).status).toBe(401);
    const name = (await s.db.query("SELECT name FROM public.passkeys WHERE credential_id='cred-alice'")).rows[0].name;
    expect(name).toBe('Pixel phone');
  });
});

describe('passkey names migration', () => {
  it('names existing passkeys by date, and can run twice', async () => {
    const db = new PGlite();
    for (const file of ['001_core.sql', '002_passkeys.sql', '003_invitations.sql', '004_account_security.sql']) {
      await db.exec(await sql(file));
    }
    const id = crypto.randomUUID();
    await db.query("INSERT INTO public.users(id,email,password_hash) VALUES ($1,'old@example.test','x')", [id]);
    await db.query(`INSERT INTO public.passkeys(credential_id,user_id,public_key,created_at)
      VALUES ('old-key',$1,'\\x01','2026-03-07T10:00:00Z')`, [id]);
    await db.exec(await sql('005_passkey_names.sql'));
    await db.exec(await sql('005_passkey_names.sql'));
    expect((await db.query("SELECT name FROM public.passkeys WHERE credential_id='old-key'")).rows[0].name)
      .toBe('Passkey added Mar 7, 2026');
    // Code from before 0.18.0 inserts without a name and still works.
    await db.query("INSERT INTO public.passkeys(credential_id,user_id,public_key) VALUES ('older-code',$1,'\\x01')", [id]);
    expect((await db.query("SELECT name FROM public.passkeys WHERE credential_id='older-code'")).rows[0].name).toBe('Passkey');
    await expect(db.query("UPDATE public.passkeys SET name='' WHERE credential_id='old-key'")).rejects.toThrow();
    await db.close();
  });
});

describe('passkey names, before the migration', () => {
  let s, carol;
  beforeAll(async () => {
    s = await stack({ withNames: false });
    carol = await s.person('carol@example.test');
  }, 60000);
  afterAll(async () => { await s?.db.close(); });

  it('still registers and lists passkeys, named by date, and asks for the migration to rename', async () => {
    const started = await s.call('POST', '/api/auth/passkey/register/options',
      { currentPassword: 'test password 123' }, carol.cookie);
    const verified = await s.call('POST', '/api/auth/passkey/register/verify', {
      challengeId: started.data.challengeId,
      credential: { id: 'cred-carol', testAaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', response: {} }
    }, carol.cookie);
    expect(verified.status).toBe(201);
    const listed = await s.call('GET', '/api/account/passkeys', {}, carol.cookie);
    expect(listed.data.passkeys[0].name).toMatch(/^Passkey added [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    const renamed = await s.call('POST', '/api/account/passkeys/rename',
      { credentialId: 'cred-carol', name: 'Phone' }, carol.cookie);
    expect(renamed.status).toBe(503);
  });
});

describe('reset link account check', () => {
  let s, dana, eve;
  beforeAll(async () => {
    s = await stack({ withNames: true });
    dana = await s.person('dana@example.test');
    eve = await s.person('eve@example.test');
  }, 60000);
  afterAll(async () => { await s?.db.close(); });
  // A reset link as requestLink makes one, without sending email.
  const link = async (userId, minutes = 30) => {
    const token = crypto.randomBytes(32).toString('base64url');
    const user = (await s.db.query('SELECT * FROM public.users WHERE id=$1', [userId])).rows[0];
    await s.db.query(`INSERT INTO public.account_mail_tokens(token_hash,user_id,purpose,password_revision,expires_at)
      VALUES ($1,$2,'reset_password',$3,now()+make_interval(mins=>$4::integer))`,
    [digest(token), userId, accountRevision(user), minutes]);
    return token;
  };

  it('tells each link which account it resets', async () => {
    const forDana = await link(dana.id), forEve = await link(eve.id);
    expect((await s.call('POST', '/api/auth/password/check', { token: forDana })).data).toEqual({ ok: true, email: 'dana@example.test' });
    expect((await s.call('POST', '/api/auth/password/check', { token: forEve })).data).toEqual({ ok: true, email: 'eve@example.test' });
  });

  it('refuses malformed, expired and spent links', async () => {
    expect((await s.call('POST', '/api/auth/password/check', { token: 'short' })).status).toBe(400);
    expect((await s.call('POST', '/api/auth/password/check', { token: await link(dana.id, -1) })).status).toBe(400);
    const spent = await link(eve.id);
    const reset = await s.call('POST', '/api/auth/password/reset',
      { token: spent, password: 'brand new password 1', confirmPassword: 'brand new password 1' });
    expect(reset.status).toBe(200);
    expect((await s.call('POST', '/api/auth/password/check', { token: spent })).status).toBe(400);
  });
});
