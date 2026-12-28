import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  createFailureEventHttpReporter,
  failureEventFromLogRecord
} from '../src/failure-events.js';

const configuredEnv = Object.freeze({
  MONITORING_FAILURE_EVENT_HTTP_ENDPOINT: 'https://failure-events.example.test/',
  MONITORING_FAILURE_EVENT_HTTP_BEARER_TOKEN: 'test-bearer-token',
  MONITORING_FAILURE_EVENT_HTTP_TIMEOUT_MS: '1500'
});

test('failure event sanitizer forwards only an allowlisted diagnostic envelope', () => {
  const event = failureEventFromLogRecord({
    timestamp: '2026-07-29T12:00:00.000Z',
    severity: 'ERROR',
    message: 'Request failed',
    service: 'reviewnudge-prd-web',
    script: 'reviewnudge-web',
    project_id: 'reviewnudge-prd',
    deployment_id: 'reviewnudge-prd-001',
    stack: 'reviewnudge-prd',
    status: 503,
    errorName: 'DatabaseError',
    errorCode: 'CONNECTION_FAILED',
    publicCode: 'internal_error',
    referenceId: 'RN-ABC12345',
    monitoringTest: true,
    tenantId: 'tenant-secret',
    customerId: 'customer-secret',
    path: '/w/private-workspace',
    errorMessage: 'contains private provider details',
    errorStack: 'contains internal source paths'
  });

  assert.deepEqual(event, {
    dt: '2026-07-29T12:00:00.000Z',
    timestamp: '2026-07-29T12:00:00.000Z',
    level: 'error',
    severity: 'ERROR',
    event_type: 'application_failure',
    message: 'Request failed',
    service: 'reviewnudge-prd-web',
    script: 'reviewnudge-web',
    project_id: 'reviewnudge-prd',
    deployment_id: 'reviewnudge-prd-001',
    stack: 'reviewnudge-prd',
    errorName: 'DatabaseError',
    errorCode: 'CONNECTION_FAILED',
    publicCode: 'internal_error',
    referenceId: 'RN-ABC12345',
    status: 503,
    monitoring_test: true
  });
  assert.doesNotMatch(JSON.stringify(event), /tenant-secret|customer-secret|private-workspace|provider details|source paths/);
});

test('routine records and client errors are not failure events', () => {
  assert.equal(failureEventFromLogRecord({ severity: 'INFO', message: 'Started' }), null);
  assert.equal(failureEventFromLogRecord({ severity: 'WARNING', message: 'Expected warning' }), null);
  assert.equal(failureEventFromLogRecord({ severity: 'ERROR', status: 404, message: 'Not found' }), null);
});

test('explicit operational failures can be forwarded from warning logs', () => {
  const event = failureEventFromLogRecord({
    timestamp: '2026-07-29T12:00:00.000Z',
    severity: 'WARNING',
    message: 'Heartbeat reporting failed',
    task: 'external-sync',
    operationalFailure: true,
    errorMessage: 'credential must not leave the runtime'
  });

  assert.equal(event.event_type, 'operational_failure');
  assert.equal(event.level, 'warning');
  assert.equal(event.task, 'external-sync');
  assert.equal('errorMessage' in event, false);
});

test('configured reporter posts JSON with bearer authentication', async () => {
  const calls = [];
  const reporter = createFailureEventHttpReporter(configuredEnv, {
    fetchImpl: async (...args) => {
      calls.push(args);
      return { ok: true, status: 202 };
    }
  });

  const result = await reporter.report({
    timestamp: '2026-07-29T12:00:00.000Z',
    severity: 'ERROR',
    message: 'Scheduled jobs failed'
  });

  assert.deepEqual(result, { reported: true, status: 202 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], configuredEnv.MONITORING_FAILURE_EVENT_HTTP_ENDPOINT);
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers.authorization, 'Bearer test-bearer-token');
  assert.equal(calls[0][1].headers['content-type'], 'application/json');
  assert.equal(JSON.parse(calls[0][1].body).message, 'Scheduled jobs failed');
  assert.equal(calls[0][1].redirect, 'error');
});

test('reporter is inactive unless a valid endpoint and token are both configured', async () => {
  let requests = 0;
  const fetchImpl = async () => {
    requests += 1;
    return { ok: true, status: 202 };
  };

  for (const env of [
    {},
    { MONITORING_FAILURE_EVENT_HTTP_ENDPOINT: configuredEnv.MONITORING_FAILURE_EVENT_HTTP_ENDPOINT },
    { MONITORING_FAILURE_EVENT_HTTP_BEARER_TOKEN: configuredEnv.MONITORING_FAILURE_EVENT_HTTP_BEARER_TOKEN },
    { ...configuredEnv, MONITORING_FAILURE_EVENT_HTTP_ENDPOINT: 'http://failure-events.example.test/' }
  ]) {
    const reporter = createFailureEventHttpReporter(env, { fetchImpl });
    const result = await reporter.report({ severity: 'ERROR', message: 'Failure' });
    assert.deepEqual(result, { reported: false, reason: 'not-configured' });
  }
  assert.equal(requests, 0);
});

test('reporting failures are contained and never thrown into application work', async () => {
  const reporter = createFailureEventHttpReporter(configuredEnv, {
    fetchImpl: async () => { throw new Error('telemetry unavailable'); }
  });

  assert.deepEqual(
    await reporter.report({ severity: 'ERROR', message: 'Original application failure' }),
    { reported: false, reason: 'request-failed' }
  );
});
