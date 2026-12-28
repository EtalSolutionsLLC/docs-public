
import { AsyncLocalStorage } from 'node:async_hooks';

export function createTenantDatabase(pool) {
  const context = new AsyncLocalStorage();

  function tenantId() {
    const tenant = context.getStore();
    if (!tenant?.id) throw new Error('A tenant context is required');
    return tenant.id;
  }

  function runInTenant(tenant, callback) {
    if (!tenant?.id || !/^tenant_[a-z0-9_]+$/.test(tenant.schema_name || '')) {
      throw new Error('Invalid tenant context');
    }
    return context.run(Object.freeze({
      id: tenant.id,
      schema_name: tenant.schema_name
    }), callback);
  }

  async function transaction(callback) {
    const tenant = context.getStore();
    if (!tenant?.id || !/^tenant_[a-z0-9_]+$/.test(tenant.schema_name || '')) {
      throw new Error('A tenant context is required');
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${tenant.schema_name}", pg_catalog`);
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

  function query(text, parameters = []) {
    return transaction(client => client.query(text, parameters));
  }

  return { tenantId, runInTenant, transaction, query };
}


export function resolveDdlConnectionString() {
  const raw = String(process.env.DB_DIRECT_URL || '').trim();
  if (!raw) throw new Error('DB_DIRECT_URL is required');

  let direct;
  try {
    direct = new URL(raw);
  } catch {
    throw new Error('DB_DIRECT_URL must be a valid PostgreSQL URL');
  }
  if (!['postgres:', 'postgresql:'].includes(direct.protocol)) {
    throw new Error('DB_DIRECT_URL must use PostgreSQL');
  }

  // The resolved runtime port is authoritative for the same database host.
  // Preserve a separately configured direct hostname.
  const runtimeHost = String(process.env.DB_HOST || '').trim().toLowerCase();
  if (runtimeHost && direct.hostname.toLowerCase() === runtimeHost) {
    const port = Number(process.env.DB_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('DB_PORT must be a valid resolved database port');
    }
    direct.port = String(port);
  }
  return direct.href;
}

export function createProvisioningPool(Pool) {
  const mode = String(process.env.DB_SSL_MODE || '').toLowerCase();
  if (!['disable', 'require', 'verify-ca', 'verify-full', 'no-verify'].includes(mode)) {
    throw new Error('A supported DB_SSL_MODE is required');
  }

  const ssl = mode === 'disable' ? false
    : mode === 'require' ? { rejectUnauthorized: true }
    : mode === 'no-verify' ? { rejectUnauthorized: false }
    : undefined;

  const pool = new Pool({
    connectionString: resolveDdlConnectionString(),
    ssl,
    max: 1,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    application_name: `${process.env.STACK}-ddl`
  });

  pool.on('error', error => {
    console.error('DDL connection error', { code: error.code });
  });
  return pool;
}

export async function grantTenantAccess(client, tenant, runtimeRole) {
  if (!/^tenant_[a-z0-9_]+$/.test(tenant.schema_name || '')) {
    throw new Error('Invalid tenant schema');
  }
  if (!runtimeRole || typeof runtimeRole !== 'string') {
    throw new Error('The application database role is required');
  }

  const schema = `"${tenant.schema_name}"`;
  const role = `"${runtimeRole.replaceAll('"', '""')}"`;

  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`
  );
  await client.query(
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`
  );
}
