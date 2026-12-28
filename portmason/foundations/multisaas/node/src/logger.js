import fs from 'node:fs';
import path from 'node:path';
import { createFailureEventHttpReporter } from './failure-events.js';
import { sharedOtlpLogExporter } from './otlp-logs.js';

const LEVELS = Object.freeze({ DEBUG: 10, INFO: 20, WARNING: 30, WARN: 30, ERROR: 40 });
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;

function normalizeLevel(value = 'INFO') {
  const level = String(value).trim().toUpperCase();
  return Object.hasOwn(LEVELS, level) ? level : 'INFO';
}

function safeComponent(value = 'app') {
  return String(value).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

function errorFields(error) {
  if (!(error instanceof Error)) return {};
  return {
    errorName: error.name,
    errorMessage: error.message,
    ...(error.code ? { errorCode: String(error.code) } : {}),
    ...(error.stack ? { errorStack: error.stack } : {})
  };
}

function sanitizeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      if (value instanceof Error) return [key, value.message];
      if (typeof value === 'bigint') return [key, value.toString()];
      return [key, value];
    }));
}

function rotate(filePath, maxBytes, maxFiles) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < maxBytes) return;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    const source = `${filePath}.${index}`;
    const target = `${filePath}.${index + 1}`;
    if (fs.existsSync(source)) fs.renameSync(source, target);
  }
  fs.renameSync(filePath, `${filePath}.1`);
}

export function createPmLogger(component, env = process.env, options = {}) {
  const name = safeComponent(component);
  const threshold = LEVELS[normalizeLevel(env.LOG_LEVEL)];
  const format = String(env.LOG_FORMAT || 'json').trim().toLowerCase() === 'text' ? 'text' : 'json';
  const logDir = String(env.PM_LOG_DIR || '/var/log/portmason').trim();
  const filePath = path.join(logDir, `${name}.log`);
  const maxBytes = Number(env.PM_LOG_MAX_BYTES) || DEFAULT_MAX_BYTES;
  const maxFiles = Number(env.PM_LOG_MAX_FILES) || DEFAULT_MAX_FILES;
  let fileEnabled = String(env.PM_LOG_TO_FILE || 'true').toLowerCase() !== 'false';
  const failureEventReporter = options.failureEventReporter
    || createFailureEventHttpReporter(env, { fetchImpl: options.fetchImpl });
  // Every app sends its own logs over OTLP (see otlp-logs.js); null when telemetry is off.
  const otlpLogs = options.otlpLogs !== undefined ? options.otlpLogs
    : sharedOtlpLogExporter(env, { fetchImpl: options.fetchImpl });

  function reportFailureEvent(record) {
    try {
      const result = failureEventReporter.report(record);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // Failure reporting is best-effort and must never recurse through logging.
    }
  }

  function emit(levelInput, message, fields = {}) {
    const level = normalizeLevel(levelInput);
    if (LEVELS[level] < threshold) return;

    const timestamp = new Date().toISOString();
    const cleanFields = sanitizeFields(fields);
    const record = {
      severity: level === 'WARN' ? 'WARNING' : level,
      timestamp,
      message: String(message ?? ''),
      service: env.K_SERVICE || env.CLOUD_RUN_SERVICE || env.STACK || 'portmason',
      script: name,
      project_id: env.PROJECT_ID || undefined,
      deployment_id: env.DEPLOYMENT_ID || undefined,
      stack: env.STACK || undefined,
      pid: process.pid,
      ...cleanFields
    };

    const line = format === 'json'
      ? `${JSON.stringify(record)}\n`
      : `[${timestamp}][${record.severity}][${name}] ${record.message}${Object.keys(cleanFields).length ? ` ${JSON.stringify(cleanFields)}` : ''}\n`;

    process.stderr.write(line);
    otlpLogs?.add(record, line);

    if (fileEnabled) {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        rotate(filePath, maxBytes, maxFiles);
        fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o640 });
      } catch (error) {
        fileEnabled = false;
        const fallback = {
          severity: 'ERROR', timestamp: new Date().toISOString(),
          message: 'Portmason file logging disabled after write failure',
          service: record.service, script: name, pid: process.pid,
          ...errorFields(error)
        };
        process.stderr.write(`${JSON.stringify(fallback)}\n`);
      }
    }

    reportFailureEvent(record);
  }

  return Object.freeze({
    debug: (message, fields) => emit('DEBUG', message, fields),
    info: (message, fields) => emit('INFO', message, fields),
    warn: (message, fields) => emit('WARNING', message, fields),
    error: (message, fields = {}) => {
      const error = fields instanceof Error ? fields : fields.error;
      const rest = fields instanceof Error ? {} : fields;
      emit('ERROR', message, { ...rest, ...errorFields(error) });
    },
    child: childName => createPmLogger(`${name}.${childName}`, env, { failureEventReporter, otlpLogs }),
    flush: () => otlpLogs?.flush() ?? Promise.resolve()
  });
}
