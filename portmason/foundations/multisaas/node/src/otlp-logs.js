// Sends Portmason log records to the app's OTLP endpoint, the same endpoint and credentials its
// metrics use (TELEMETRY_OTLP_*). Every app ships its own logs this way, on every platform, so no
// log collector sits between the app and the observability store.
//
// On whenever TELEMETRY_ENABLED is true and TELEMETRY_OTLP_ENDPOINT is set; TELEMETRY_OTLP_LOGS=false
// turns it off. Each record's body is the exact line the logger writes to stderr, so log queries
// (|= text, | json fields) match it unchanged. Resource attributes carry the identity alert rules
// filter on: service.name, solutions.etal.stack, deployment.environment.name.
//
// Best-effort by design: a bounded queue, batched OTLP/HTTP JSON posts, one short timeout, and a
// failed batch is dropped. It never throws and never logs through the logger (no recursion). A
// process killed outright (out of memory, a signal) can't send its last lines; those stay in the
// platform's own log store, and heartbeat/restart metric alerts catch the crash itself.

const SEVERITY_NUMBER = Object.freeze({ DEBUG: 5, INFO: 9, WARNING: 13, WARN: 13, ERROR: 17 });
const MAX_QUEUE = 5000;
const BATCH_SIZE = 200;
const FLUSH_MS = 5000;
const TIMEOUT_MS = 10000;

const exporters = new Map();

const text = (key, value) => ({ key, value: { stringValue: String(value) } });

function settingsFrom(env) {
  if (String(env.TELEMETRY_ENABLED || '').toLowerCase() !== 'true') return null;
  if (String(env.TELEMETRY_OTLP_LOGS || 'true').toLowerCase() === 'false') return null;
  const endpoint = String(env.TELEMETRY_OTLP_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (!endpoint) return null;
  const token = String(env.TELEMETRY_OTLP_AUTH_TOKEN || '');
  const instance = String(env.TELEMETRY_OTLP_INSTANCE_ID || '');
  const headers = { 'content-type': 'application/json' };
  if (token) {
    headers.authorization = instance
      ? `Basic ${Buffer.from(`${instance}:${token}`).toString('base64')}`
      : `Bearer ${token}`;
  }
  const service = env.OTEL_SERVICE_NAME || env.K_SERVICE || env.CONTAINER_APP_NAME || env.STACK || 'portmason';
  const resource = [text('service.name', service), text('service.namespace', 'solutions.etal')];
  if (env.STACK) resource.push(text('solutions.etal.stack', env.STACK));
  if (env.DEPLOY_ENV) resource.push(text('deployment.environment.name', env.DEPLOY_ENV));
  return { url: `${endpoint}/v1/logs`, headers, resource };
}

export function createOtlpLogExporter(env = process.env, { fetchImpl = globalThis.fetch, flushMs = FLUSH_MS } = {}) {
  const settings = settingsFrom(env);
  if (!settings || typeof fetchImpl !== 'function') return null;
  let queue = [];
  let timer = null;
  let inflight = Promise.resolve();
  let dropped = 0;

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, flushMs);
    timer.unref?.();
  }

  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!queue.length) return inflight;
    const batch = queue.splice(0, BATCH_SIZE);
    const body = JSON.stringify({
      resourceLogs: [{
        resource: { attributes: settings.resource },
        scopeLogs: [{ scope: { name: 'portmason' }, logRecords: batch }],
      }],
    });
    inflight = inflight.then(async () => {
      try {
        await fetchImpl(settings.url, { method: 'POST', headers: settings.headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        dropped += batch.length; // best-effort: the line is still on stderr and in the platform's log store
      }
    });
    if (queue.length) schedule();
    return inflight;
  }

  return Object.freeze({
    add(record, line) {
      try {
        if (queue.length >= MAX_QUEUE) { dropped += 1; return; }
        const severity = String(record.severity || 'INFO').toUpperCase();
        const nanos = `${Date.parse(record.timestamp) || Date.now()}000000`;
        queue.push({
          timeUnixNano: nanos,
          observedTimeUnixNano: nanos,
          severityNumber: SEVERITY_NUMBER[severity] ?? 9,
          severityText: severity,
          body: { stringValue: String(line).replace(/\n$/, '') },
          attributes: [text('script', record.script ?? 'app')],
        });
        if (queue.length >= BATCH_SIZE) flush(); else schedule();
      } catch {
        // never let log shipping affect the app
      }
    },
    flush: () => { while (queue.length) flush(); return inflight; },
    get dropped() { return dropped; },
  });
}

// One exporter per destination for the whole process, shared by every logger and child.
export function sharedOtlpLogExporter(env = process.env, options = {}) {
  const settings = settingsFrom(env);
  if (!settings) return null;
  const key = `${settings.url}\u0000${settings.headers.authorization ?? ''}\u0000${JSON.stringify(settings.resource)}`;
  if (!exporters.has(key)) {
    const exporter = createOtlpLogExporter(env, options);
    exporters.set(key, exporter);
    if (exporter) process.once('beforeExit', () => { exporter.flush(); });
  }
  return exporters.get(key);
}
