// Better Stack heartbeats for scheduled tasks: "did it run?" is answered outside the app, so it works
// even when the app's own telemetry is not arriving. Each task that should run on a schedule gets a
// heartbeat monitor in Better Stack (its period = the task's schedule, plus a grace period); the job
// runner pings it after every successful run. A missed ping (the worker is down or crash-looping, the
// task keeps failing, or nothing schedules it) opens a Better Stack incident.
//
// Convention: MONITORING_HEARTBEAT_<TASK>_TOKEN_SECURED_URL, the task name in upper snake case
// (sanctions-refresh -> MONITORING_HEARTBEAT_SANCTIONS_REFRESH_TOKEN_SECURED_URL). Unset = no ping.

const PATH = /^\/api\/v1\/heartbeat\/[^/]+\/?$/;

export function heartbeatKey(task) {
  return `MONITORING_HEARTBEAT_${String(task).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}_TOKEN_SECURED_URL`;
}

// The task's heartbeat URL, or '' when unset, unexpanded, or not an https Better Stack heartbeat path.
export function heartbeatUrl(task, env = process.env) {
  const value = String(env[heartbeatKey(task)] ?? '').trim();
  if (!value || value.includes('$')) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && PATH.test(url.pathname) ? value.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

// Pings the task's heartbeat (or its /fail endpoint). Never throws: returns { reported, reason }.
export async function reportHeartbeat(task, { env = process.env, failed = false, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const base = heartbeatUrl(task, env);
  if (!base) return { reported: false, reason: 'not-configured', task };
  try {
    const response = await fetchImpl(failed ? `${base}/fail` : base,
      { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    return response.ok ? { reported: true, task, failed } : { reported: false, reason: `http-${response.status}`, task };
  } catch (error) {
    return { reported: false, reason: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable', task };
  }
}
