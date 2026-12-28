import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import { accountRevision, sealSecret, totpAt, digest, recoveryDigest } from '../src/totp.js';

let db, foundation, auth, datastore, userId, user, sessionId, key;
const settings = { appName: 'Protocol test', stack: 'suite-test',
  appBaseUrl: 'https://suite.example', sessionTtlHours: 24, cookieSecure: true };
function response() {
  const headers = new Map();
  return { headers, getHeader: name => headers.get(name),
    setHeader: (name,value) => headers.set(name,value) };
}
const json = (res, status, data) => { res.status = status; res.data = data; };
const request = (method, pathname, body = {}, cookie = '') => ({
  method, body, socket: { remoteAddress: '127.0.0.1' },
  headers: { origin: settings.appBaseUrl, 'content-type': 'application/json', cookie },
  pathname
});
const cookieHeader = (res, prefix) => [].concat(res.getHeader('Set-Cookie') || [])
  .map(value => value.split(';')[0]).findLast(value => value.startsWith(prefix));
async function handle(req, res) {
  return foundation.handle(req, res, new URL(req.pathname, settings.appBaseUrl), () => {});
}
beforeAll(async () => {
  process.env.STACK = settings.stack;
  key = 'ab'.repeat(32); process.env.AUTHENTICATOR_ENCRYPTION_KEY = key;
  db = new PGlite();
  await db.waitReady;
  const pgQuery = async (...args) => {
    const result = await db.query(...args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  };
  const pool = { query: pgQuery, connect: async () => ({ query: pgQuery, release() {} }) };
  for (const file of ['001_core.sql','002_passkeys.sql','003_invitations.sql','004_account_security.sql']) {
    await db.exec(await readFile(new URL('../sql/' + file, import.meta.url), 'utf8'));
  }
  auth = await import('../src/auth.js');
  const { Datastore } = await import('../src/store.js');
  datastore = new Datastore(pool);
  const { createFoundation } = await import('../src/server.js');
  foundation = createFoundation({ pool, provisioningPool: pool, settings,
    provisionTenant() { throw new Error('Not used by security tests'); },
    readJson: async req => req.body, sendJson: json });
  userId = crypto.randomUUID();
  await db.query('INSERT INTO public.users(id,email,password_hash) VALUES ($1,$2,$3)',
    [userId, 'protocol@example.test', await auth.hashPassword('test password 123')]);
  user = (await db.query('SELECT * FROM public.users WHERE id=$1',[userId])).rows[0];
  await db.query(`INSERT INTO public.account_authenticators(user_id,secret_ciphertext)
    VALUES ($1,$2)`, [userId, sealSecret(Buffer.alloc(20,9),key,`${settings.stack}:${userId}`)]);
}, 60000);
afterAll(async () => { await db?.close(); });

describe('shared authentication boundary', () => {
  it('does not issue an application session after password proof while MFA is pending', async () => {
    const req = request('POST','/api/auth/login', { email: user.email, password:'test password 123' });
    const res = response(); await handle(req,res);
    expect(res.data).toEqual({ mfaRequired:true });
    expect((await db.query('SELECT count(*)::integer AS n FROM public.sessions')).rows[0].n).toBe(0);
    const pending = cookieHeader(res,'pm_mfa_');
    expect(pending).toBeTruthy();
    const app = request('GET','/api/dashboard',{},pending);
    await expect(handle(app,response())).rejects.toMatchObject({ status:401 });
    const good = request('POST','/api/auth/mfa/verify', {
      code:totpAt(Buffer.alloc(20,9),Math.floor(Date.now()/30000))
    },pending);
    const verified = response(); await handle(good,verified);
    expect(verified.data.redirectUrl).toBe('/workspaces');
    const sessionCookie = cookieHeader(verified,'pm_sid_');
    expect(sessionCookie).toBeTruthy();
    sessionId = decodeURIComponent(sessionCookie.split('=')[1]);
    expect(await datastore.getSession(sessionId)).toBeTruthy();
    await expect(handle(good,response())).rejects.toMatchObject({ status:401 });
  });
  it('consumes a recovery code once across separate primary-login challenges', async () => {
    const recovery = '12345678-12345678-12345678-12345678';
    await db.query('INSERT INTO public.account_recovery_codes(user_id,code_hash) VALUES ($1,$2)',
      [userId,recoveryDigest(userId,recovery)]);
    const begin = async () => {
      const res=response();
      await handle(request('POST','/api/auth/login',{email:user.email,password:'test password 123'}),res);
      return cookieHeader(res,'pm_mfa_');
    };
    const first=response();
    await handle(request('POST','/api/auth/mfa/verify',{code:recovery},await begin()),first);
    expect(first.data.ok).toBe(true);
    await expect(handle(request('POST','/api/auth/mfa/verify',{code:recovery},await begin()),response()))
      .rejects.toMatchObject({status:401});
    expect((await db.query('SELECT used_at FROM public.account_recovery_codes WHERE user_id=$1',[userId]))
      .rows[0].used_at).toBeTruthy();
  });
  it('limits a browser-bound challenge to five failures', async () => {
    const started=response();
    await handle(request('POST','/api/auth/login',{email:user.email,password:'test password 123'}),started);
    const pending=cookieHeader(started,'pm_mfa_');
    for(let i=0;i<6;i++) await expect(handle(
      request('POST','/api/auth/mfa/verify',{code:'not-a-code'},pending),response()))
      .rejects.toMatchObject({status:401});
    const token=pending.split('=')[1];
    const row=(await db.query('SELECT attempts FROM public.auth_login_challenges WHERE token_hash=$1',[digest(token)])).rows[0];
    expect(row.attempts).toBe(5);
  });
  it('revokes other sessions without exposing their bearer tokens or revoking the current session', async () => {
    const current='web.'+crypto.randomBytes(32).toString('base64url');
    const other='web.'+crypto.randomBytes(32).toString('base64url');
    for(const id of [current,other]) await db.query(`INSERT INTO public.sessions(id,user_id,expires_at)
      VALUES ($1,$2,now()+interval '1 hour')`,[id,userId]);
    const name='pm_sid_'+digest(settings.stack).slice(0,16);
    const cookie=`${name}=${encodeURIComponent(current)}`;
    const listed=response(); await handle(request('GET','/api/account/sessions',{},cookie),listed);
    expect(JSON.stringify(listed.data)).not.toContain(current);
    expect(JSON.stringify(listed.data)).not.toContain(other);
    const revoked=response();
    await handle(request('POST','/api/account/sessions/revoke',{allOthers:true},cookie),revoked);
    expect(revoked.data.revoked).toBeGreaterThanOrEqual(1);
    expect(await datastore.getSession(current)).toBeTruthy();
    expect(await datastore.getSession(other)).toBeNull();
    expect((await db.query('SELECT count(*)::integer AS n FROM public.auth_login_challenges')).rows[0].n).toBe(0);
  });
});
