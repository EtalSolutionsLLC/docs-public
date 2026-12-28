
export class Datastore {
  constructor(pool) { this.pool = pool; }

  async getSession(id) {
    const result = await this.pool.query(`
      SELECT s.id AS session_id, s.expires_at,
             u.id AS user_id, u.email, u.display_name, u.email_verified_at,
             t.id AS tenant_id, t.name AS tenant_name, t.slug, t.schema_name,
             t.onboarding_completed_at, t.created_at, t.time_zone,
             t.email_locale, m.role
      FROM public.sessions s
      JOIN public.users u ON u.id = s.user_id
      LEFT JOIN public.tenant_memberships m
        ON m.user_id = u.id AND m.tenant_id = s.tenant_id
      LEFT JOIN public.tenants t
        ON t.id = m.tenant_id AND t.status = 'active'
      WHERE s.id = $1 AND s.expires_at > now()
      LIMIT 1
    `, [id]);
    return result.rows[0] || null;
  }
  async createSession({ id, userId, tenantId, expiresAt }) {
    await this.pool.query(`
      INSERT INTO public.sessions (id, user_id, tenant_id, expires_at)
      VALUES ($1, $2, $3, $4)
    `, [id, userId, tenantId, expiresAt]);
  }

  async deleteSession(id) {
    await this.pool.query('DELETE FROM public.sessions WHERE id = $1', [id]);
  }

  async touchSession(id) {
    await this.pool.query('UPDATE public.sessions SET last_seen_at = now() WHERE id = $1', [id]);
  }

  async listUserWorkspaces(userId) {
    return (await this.pool.query(`
      SELECT t.id, t.name, t.slug, m.role
      FROM public.tenant_memberships m JOIN public.tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1 ORDER BY lower(t.name), t.id
    `, [userId])).rows;
  }

  async selectSessionWorkspace(sessionId, userId, tenantId) {
    const result = await this.pool.query(`
      UPDATE public.sessions s SET tenant_id = $3
      WHERE s.id = $1 AND s.user_id = $2 AND s.expires_at > now()
        AND EXISTS (SELECT 1 FROM public.tenant_memberships WHERE user_id = $2 AND tenant_id = $3)
      RETURNING s.id
    `, [sessionId, userId, tenantId]);
    return result.rowCount > 0;
  }

}
