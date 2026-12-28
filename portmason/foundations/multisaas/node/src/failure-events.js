const DEFAULT_TIMEOUT_MS = 1500;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 10000;

function clean(value, maxLength) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);
}

function optionalString(record, key, maxLength) {
  const value = clean(record?.[key], maxLength);
  return value ? { [key]: value } : {};
}

function timeoutFromEnv(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= MIN_TIMEOUT_MS && parsed <= MAX_TIMEOUT_MS
    ? parsed
    : DEFAULT_TIMEOUT_MS;
}

function endpointFromEnv(value) {
  const candidate = clean(value, 2048);
  if (!candidate) return '';

  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return '';
    return url.toString();
  } catch {
    return '';
  }
}

export function failureEventFromLogRecord(record = {}) {
  const severity = clean(record.severity, 16).toUpperCase();
  const operationalFailure = record.operationalFailure === true;
  const status = Number(record.status);

  if (!operationalFailure && severity !== 'ERROR') return null;
  if (!operationalFailure && Number.isInteger(status) && status >= 400 && status < 500) return null;

  const timestamp = clean(record.timestamp, 64) || new Date().toISOString();
  const event = {
    dt: timestamp,
    timestamp,
    level: severity === 'ERROR' ? 'error' : 'warning',
    severity: severity || 'ERROR',
    event_type: operationalFailure ? 'operational_failure' : 'application_failure',
    message: clean(record.message, 500) || 'Application failure',
    ...optionalString(record, 'service', 160),
    ...optionalString(record, 'script', 160),
    ...optionalString(record, 'project_id', 160),
    ...optionalString(record, 'deployment_id', 160),
    ...optionalString(record, 'stack', 160),
    ...optionalString(record, 'errorName', 160),
    ...optionalString(record, 'errorCode', 160),
    ...optionalString(record, 'publicCode', 160),
    ...optionalString(record, 'referenceId', 160),
    ...optionalString(record, 'task', 80)
  };

  if (Number.isInteger(status) && status >= 100 && status <= 599) event.status = status;
  if (record.monitoringTest === true) event.monitoring_test = true;
  return Object.freeze(event);
}

export function createFailureEventHttpReporter(
  env = process.env,
  { fetchImpl = globalThis.fetch } = {}
) {
  const endpoint = endpointFromEnv(env.MONITORING_FAILURE_EVENT_HTTP_ENDPOINT);
  const token = clean(env.MONITORING_FAILURE_EVENT_HTTP_BEARER_TOKEN, 4096);
  const timeoutMs = timeoutFromEnv(env.MONITORING_FAILURE_EVENT_HTTP_TIMEOUT_MS);
  const configured = Boolean(endpoint && token && typeof fetchImpl === 'function');

  async function report(record) {
    const event = failureEventFromLogRecord(record);
    if (!event) return { reported: false, reason: 'not-eligible' };
    if (!configured) return { reported: false, reason: 'not-configured' };

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(event),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) return { reported: false, reason: `http-${response.status}` };
      return { reported: true, status: response.status };
    } catch {
      return { reported: false, reason: 'request-failed' };
    }
  }

  return Object.freeze({ configured, report });
}
