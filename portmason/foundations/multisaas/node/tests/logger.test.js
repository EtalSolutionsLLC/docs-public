import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { createPmLogger } from '../src/logger.js';

test('PM logger persists structured records with Portmason identity', () => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-log-'));
  const logger = createPmLogger('test-module', {
    LOG_FORMAT: 'json', LOG_LEVEL: 'DEBUG', PM_LOG_DIR: logDir, PM_LOG_TO_FILE: 'true',
    STACK: 'product-test', PROJECT_ID: 'product-test-001', DEPLOYMENT_ID: 'product-test-deploy-001'
  });

  logger.info('contract test', { tenantId: 'tenant-001' });
  const record = JSON.parse(fs.readFileSync(path.join(logDir, 'test-module.log'), 'utf8').trim());
  assert.equal(record.severity, 'INFO');
  assert.equal(record.script, 'test-module');
  assert.equal(record.service, 'product-test');
  assert.equal(record.stack, 'product-test');
  assert.equal(record.project_id, 'product-test-001');
  assert.equal(record.deployment_id, 'product-test-deploy-001');
  assert.equal(record.tenantId, 'tenant-001');
});

test('PM logger defaults identity when the product sets none', () => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = line => { lines.push(line); return true; };
  try {
    createPmLogger(undefined, { LOG_FORMAT: 'json', PM_LOG_TO_FILE: 'false' }, { failureEventReporter: { report() {} } })
      .info('defaults');
  } finally {
    process.stderr.write = write;
  }
  const record = JSON.parse(lines[0]);
  assert.equal(record.script, 'app');
  assert.equal(record.service, 'portmason');
});

test('PM logger offers records to the failure reporter without coupling logging to delivery', () => {
  const records = [];
  const logger = createPmLogger('test-module', {
    LOG_FORMAT: 'json', LOG_LEVEL: 'DEBUG', PM_LOG_TO_FILE: 'false',
    STACK: 'product-test', PROJECT_ID: 'product-test-001'
  }, {
    failureEventReporter: {
      report(record) {
        records.push(record);
        return Promise.resolve({ reported: false, reason: 'not-configured' });
      }
    }
  });

  logger.error('contract failure', {
    error: Object.assign(new Error('private failure detail'), { code: 'TEST_FAILURE' }),
    tenantId: 'tenant-001'
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].message, 'contract failure');
  assert.equal(records[0].errorCode, 'TEST_FAILURE');
});

test('PM logger sends each record over OTLP with the app identity and the exact stderr line', async () => {
  const { createOtlpLogExporter } = await import('../src/otlp-logs.js');
  const posts = [];
  const fetchImpl = async (url, init) => { posts.push({ url, init }); return { ok: true }; };
  const env = { TELEMETRY_ENABLED: 'true', TELEMETRY_OTLP_ENDPOINT: 'https://otlp.example/otlp/', TELEMETRY_OTLP_INSTANCE_ID: '123',
    TELEMETRY_OTLP_AUTH_TOKEN: 'secret', STACK: 'corp-worker-prd', DEPLOY_ENV: 'prd', CONTAINER_APP_NAME: 'corp-worker-prd-worker',
    LOG_FORMAT: 'json', PM_LOG_TO_FILE: 'false' };
  const otlpLogs = createOtlpLogExporter(env, { fetchImpl, flushMs: 60_000 });
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = line => { lines.push(line); return true; };
  try {
    const logger = createPmLogger('corp-worker', env, { failureEventReporter: { report() {} }, otlpLogs });
    logger.warn('Card order held by sanctions screening', { decision: 'unavailable' });
    logger.child('sanctions').error('Sanctions list refresh failed (uk)', new Error('boom'));
    await logger.flush();
  } finally {
    process.stderr.write = write;
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://otlp.example/otlp/v1/logs');
  assert.equal(posts[0].init.headers.authorization, `Basic ${Buffer.from('123:secret').toString('base64')}`);
  const { resourceLogs: [{ resource, scopeLogs: [{ logRecords }] }] } = JSON.parse(posts[0].init.body);
  const attrs = Object.fromEntries(resource.attributes.map(a => [a.key, a.value.stringValue]));
  assert.deepEqual(attrs, { 'service.name': 'corp-worker-prd-worker', 'service.namespace': 'solutions.etal',
    'solutions.etal.stack': 'corp-worker-prd', 'deployment.environment.name': 'prd' });
  assert.equal(logRecords.length, 2);
  assert.equal(logRecords[0].body.stringValue, lines[0].replace(/\n$/, ''));
  assert.equal(logRecords[0].severityText, 'WARNING');
  assert.equal(logRecords[1].severityNumber, 17);
  assert.equal(JSON.parse(logRecords[1].body.stringValue).script, 'corp-worker.sanctions');
});

test('OTLP log shipping is off without telemetry, and a failing endpoint never throws', async () => {
  const { createOtlpLogExporter } = await import('../src/otlp-logs.js');
  assert.equal(createOtlpLogExporter({ TELEMETRY_ENABLED: 'false', TELEMETRY_OTLP_ENDPOINT: 'https://x' }), null);
  assert.equal(createOtlpLogExporter({ TELEMETRY_ENABLED: 'true' }), null);
  assert.equal(createOtlpLogExporter({ TELEMETRY_ENABLED: 'true', TELEMETRY_OTLP_ENDPOINT: 'https://x', TELEMETRY_OTLP_LOGS: 'false' }), null);
  const failing = createOtlpLogExporter({ TELEMETRY_ENABLED: 'true', TELEMETRY_OTLP_ENDPOINT: 'https://x' },
    { fetchImpl: async () => { throw new Error('down'); }, flushMs: 60_000 });
  failing.add({ severity: 'ERROR', timestamp: new Date().toISOString(), script: 'a' }, '{"m":1}\n');
  await failing.flush();
  assert.equal(failing.dropped, 1);
});
