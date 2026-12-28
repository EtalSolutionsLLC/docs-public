import crypto from 'node:crypto';
import { digest, accountRevision } from './totp.js';
import { sendEmail, emailDeliveryReady } from './mail.js';

export function createAccountMail({ pool, settings, readJson, sendJson, HttpError,
  signedIn, rateLimit, transaction, email, password, hashPassword, consumeFactor }) {
  async function requestLink(user, purpose) {
    if (!emailDeliveryReady()) throw new HttpError(503, 'Account email delivery is unavailable. Please try again later.');
    if (!user) return;
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = digest(token);
    const verification = purpose === 'verify_email';
    await pool.query(`
      INSERT INTO public.account_mail_tokens(token_hash,user_id,purpose,password_revision,expires_at)
      VALUES ($1,$2,$3,$4,now()+make_interval(mins=>$5::integer))
    `, [tokenHash, user.id, purpose, accountRevision(user), verification ? 1440 : 30]);
    const result = await sendEmail({ to: user.email,
      subject: `${settings.appName}: ${verification ? 'verify your email' : 'reset your password'}`,
      text: `${verification ? 'Verify your email address' : 'Choose a new password'}:\n\n` +
        `${settings.appBaseUrl}/${verification ? 'verify-email' : 'reset-password'}#${token}\n\n` +
        `This link expires in ${verification ? '24 hours' : '30 minutes'}. ` +
        'If you did not request it, you can ignore this email.',
      idempotencyKey: `account-${purpose}-${tokenHash}`
    });
    if (!result.accepted) {
      await pool.query('DELETE FROM public.account_mail_tokens WHERE token_hash=$1', [tokenHash]);
      // Operational failure is observable without disclosing account existence to anonymous callers.
      console.error(JSON.stringify({ at: new Date().toISOString(), stack: settings.stack,
        event: 'account_email_not_accepted', purpose, reason: result.reason,
        attempts: (result.attempts ?? []).map(a => `${a.provider}:${a.reason}${a.status ? `:${a.status}` : ''}`) }));
      if (verification) throw new HttpError(503, 'Verification email could not be sent. Please try again later.');
    }
  }

  async function handle(req, res, url) {
    const path = url.pathname;
    if (req.method !== 'POST') return false;
    if (path === '/api/account/email/request') {
      const session = signedIn(req);
      await rateLimit(`verify-email:${session.user_id}`, 5);
      const user = (await pool.query('SELECT * FROM public.users WHERE id=$1', [session.user_id])).rows[0];
      if (!user.email_verified_at) await requestLink(user, 'verify_email');
      sendJson(res, 200, { ok: true }); return true;
    }
    if (path === '/api/auth/password/request') {
      const body = await readJson(req);
      const address = email(body.email);
      await rateLimit(`reset-request:${address}`, 5);
      if (!emailDeliveryReady()) throw new HttpError(503, 'Account email delivery is unavailable. Please try again later.');
      const user = (await pool.query('SELECT * FROM public.users WHERE email=$1', [address])).rows[0];
      requestLink(user, 'reset_password').catch(() => {
        console.error(JSON.stringify({ at: new Date().toISOString(), stack: settings.stack, event: 'reset_email_not_accepted' }));
      });
      sendJson(res, 200, { ok: true,
        message: 'If an account exists, a password-reset email has been requested.' }); return true;
    }
    // Which account a reset link is for, so the page can show it before anyone types a new
    // password. Only the holder of a live link learns the address, and it is the inbox the link
    // was sent to.
    if (path === '/api/auth/password/check') {
      const body = await readJson(req);
      const token = String(body.token || '');
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(400, 'This link is invalid or expired.');
      const tokenHash = digest(token);
      await rateLimit(`mail-token:${tokenHash}`, 10);
      const found = (await pool.query(`
        SELECT u.*, t.password_revision AS link_revision
        FROM public.account_mail_tokens t JOIN public.users u ON u.id = t.user_id
        WHERE t.token_hash=$1 AND t.purpose='reset_password' AND t.expires_at>now()
      `, [tokenHash])).rows[0];
      if (!found || found.link_revision !== accountRevision(found)) {
        throw new HttpError(400, 'This link is invalid or expired.');
      }
      sendJson(res, 200, { ok: true, email: found.email }); return true;
    }
    if (!['/api/auth/password/reset', '/api/auth/email/verify'].includes(path)) return false;
    const body = await readJson(req);
    const token = String(body.token || '');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(400, 'This link is invalid or expired.');
    const tokenHash = digest(token);
    await rateLimit(`mail-token:${tokenHash}`, 10);
    const purpose = path.endsWith('/verify') ? 'verify_email' : 'reset_password';
    let nextHash;
    if (purpose === 'reset_password') {
      const next = password(body.password);
      if (next !== body.confirmPassword) throw new HttpError(400, 'The passwords do not match.');
      nextHash = await hashPassword(next);
    }
    const subject = (await pool.query(`
      SELECT user_id FROM public.account_mail_tokens WHERE token_hash=$1 AND purpose=$2
    `, [tokenHash, purpose])).rows[0];
    if (!subject) throw new HttpError(400, 'This link is invalid or expired.');
    await rateLimit(`mail-confirm:${subject.user_id}`, 10);
    await transaction(async client => {
      const user = (await client.query(
        'SELECT * FROM public.users WHERE id=$1 FOR UPDATE', [subject.user_id])).rows[0];
      const stored = (await client.query(`
        SELECT * FROM public.account_mail_tokens
        WHERE token_hash=$1 AND purpose=$2 AND expires_at>now() FOR UPDATE
      `, [tokenHash, purpose])).rows[0];
      if (!user || !stored || stored.password_revision !== accountRevision(user)) {
        throw new HttpError(400, 'This link is invalid or expired.');
      }
      if (purpose === 'verify_email') {
        await client.query('UPDATE public.users SET email_verified_at=coalesce(email_verified_at,now()) WHERE id=$1', [user.id]);
      } else {
        // An email reset does not bypass an enabled authenticator.
        await consumeFactor(client, user.id, body.code);
        await client.query(`
          UPDATE public.users SET password_hash=$2,auth_revision=gen_random_uuid(),updated_at=now() WHERE id=$1
        `, [user.id, nextHash]);
        await client.query('DELETE FROM public.sessions WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM public.auth_login_challenges WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM public.webauthn_challenges WHERE user_id=$1', [user.id]);
      }
      await client.query('DELETE FROM public.account_mail_tokens WHERE user_id=$1 AND purpose=$2', [user.id, purpose]);
    });
    sendJson(res, 200, { ok: true, redirectUrl: purpose === 'verify_email' ? '/account' : '/login' });
    return true;
  }
  return { handle, requestLink };
}
