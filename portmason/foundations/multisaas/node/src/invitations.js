
import crypto from 'node:crypto';

const digest = token => crypto.createHash('sha256').update(token).digest('hex');

import { sendEmail } from './mail.js';

async function deliverInvitation(message) {
  const result = await sendEmail({ ...message, idempotencyKey: `workspace-invitation-${message.id}` });
  return result.accepted;
}

export function createInvitationHandler({
  pool, settings, readJson, sendJson, HttpError, owner,
  transaction, rateLimit, email, password, hashPassword, verifyPassword
}) {
  const fail = () => new HttpError(
    409, 'This invitation is unavailable, or the password does not match the invited account.'
  );

  return async function handleInvitations(req, res, url) {
    const path = url.pathname;
    const base = '/api/workspaces/invitations';

    if (path === base && req.method === 'GET') {
      const workspace = owner(req);
      const result = await pool.query(`
        SELECT i.id, i.email, i.expires_at
        FROM public.workspace_invitations i
        WHERE i.tenant_id = $1 AND i.accepted_at IS NULL AND i.expires_at > now()
          AND EXISTS (
            SELECT 1 FROM public.tenant_memberships
            WHERE tenant_id = i.tenant_id AND user_id = $2 AND role = 'owner'
          )
        ORDER BY i.created_at DESC
      `, [workspace.id, req.session.user_id]);
      sendJson(res, 200, { invitations: result.rows });
      return true;
    }

    if (path === base && req.method === 'POST') {
      const workspace = owner(req);
      await rateLimit(`invite:${req.session.user_id}`, 20);
      const body = await readJson(req);
      const address = email(body.email);
      const token = crypto.randomBytes(32).toString('base64url');
      const invitation = await transaction(async client => {
        const ownership = await client.query(`
          SELECT tenant_id FROM public.tenant_memberships
          WHERE tenant_id=$1 AND user_id=$2 AND role='owner' FOR UPDATE
        `, [workspace.id, req.session.user_id]);
        if (!ownership.rowCount) throw new HttpError(403, 'Workspace ownership changed.');
        const member = await client.query(`
          SELECT 1 FROM public.tenant_memberships m JOIN public.users u ON u.id=m.user_id
          WHERE m.tenant_id=$1 AND lower(u.email)=$2
        `, [workspace.id, address]);
        if (member.rowCount) throw new HttpError(409, 'That person already belongs to this workspace.');
        return (await client.query(`
          INSERT INTO public.workspace_invitations
            (tenant_id,email,token_hash,invited_by,expires_at)
          VALUES ($1,$2,$3,$4,now()+interval '7 days')
          RETURNING id,email,expires_at
        `, [workspace.id, address, digest(token), req.session.user_id])).rows[0];
      });
      let sent = false;
      try {
        sent = await deliverInvitation({
          to: address, id: invitation.id,
          subject: `Invitation to ${workspace.name} on ${settings.appName}`,
          text: `You have been invited to join ${workspace.name} as a member.\n\n` +
            `Accept your invitation:\n${settings.appBaseUrl}/invite#${token}\n\n` +
            'This invitation expires in seven days. Confirm your password to join. ' +
            'Accepting does not change the account currently signed in to your browser.'
        });
      } catch {
        // Provider output and invitation tokens must not enter application logs.
      }
      if (!sent) {
        await pool.query(
          'DELETE FROM public.workspace_invitations WHERE id=$1 AND accepted_at IS NULL',
          [invitation.id]
        );
        throw new HttpError(503, 'Invitation email could not be sent. Check the existing email delivery settings and try again.');
      }
      sendJson(res, 201, { ok: true, invitation });
      return true;
    }

    const revoke = path.match(/^\/api\/workspaces\/invitations\/([0-9a-f-]{36})$/i);
    if (revoke && req.method === 'DELETE') {
      const workspace = owner(req);
      const removed = await pool.query(`
        DELETE FROM public.workspace_invitations i
        WHERE i.id=$1 AND i.tenant_id=$2 AND i.accepted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM public.tenant_memberships
            WHERE tenant_id=i.tenant_id AND user_id=$3 AND role='owner'
          ) RETURNING i.id
      `, [revoke[1], workspace.id, req.session.user_id]);
      if (!removed.rowCount) throw new HttpError(404, 'Invitation is no longer pending.');
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (![base + '/inspect', base + '/accept'].includes(path) || req.method !== 'POST') {
      return false;
    }

    const body = await readJson(req);
    const token = String(body.token || '');
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw fail();
    const tokenHash = digest(token);
    await rateLimit(`invite-token:${tokenHash}`, 20);

    if (path.endsWith('/inspect')) {
      const result = await pool.query(`
        SELECT i.email,t.name FROM public.workspace_invitations i
        JOIN public.tenants t ON t.id=i.tenant_id
        WHERE i.token_hash=$1 AND i.accepted_at IS NULL
          AND i.expires_at>now() AND t.status='active'
      `, [tokenHash]);
      if (!result.rowCount) throw fail();
      sendJson(res, 200, { invitation: result.rows[0] });
      return true;
    }

    const secret = password(body.password);
    if (secret !== body.confirmPassword) {
      throw new HttpError(400, 'The passwords do not match.');
    }

    await transaction(async client => {
      const invitation = (await client.query(`
        SELECT i.* FROM public.workspace_invitations i
        JOIN public.tenants t ON t.id=i.tenant_id
        WHERE i.token_hash=$1 AND i.accepted_at IS NULL
          AND i.expires_at>now() AND t.status='active'
        FOR UPDATE OF i
      `, [tokenHash])).rows[0];
      if (!invitation) throw fail();

      // Serialize acceptance for this email across different invitation links.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [invitation.email]
      );
      let user = (await client.query(`
        SELECT id,password_hash FROM public.users WHERE email=$1 FOR UPDATE
      `, [invitation.email])).rows[0];

      if (user) {
        if (!await verifyPassword(secret, user.password_hash)) throw fail();
      } else {
        const hash = await hashPassword(secret);
        user = (await client.query(`
          INSERT INTO public.users(email,password_hash,display_name)
          VALUES ($1,$2,'') ON CONFLICT(email) DO NOTHING RETURNING id,password_hash
        `, [invitation.email, hash])).rows[0];
        if (!user) throw fail();
      }

      await client.query(`
        INSERT INTO public.tenant_memberships(tenant_id,user_id,role)
        VALUES ($1,$2,'member') ON CONFLICT(tenant_id,user_id) DO NOTHING
      `, [invitation.tenant_id, user.id]);
      await client.query(
        'UPDATE public.workspace_invitations SET accepted_at=now() WHERE id=$1',
        [invitation.id]
      );
    });
    // Deliberately do not create, destroy, or select a browser session.
    sendJson(res, 200, { ok: true });
    return true;
  };
}
