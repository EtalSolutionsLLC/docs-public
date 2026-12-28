import { describe, expect, it } from 'vitest';
import { heartbeatKey, heartbeatUrl, reportHeartbeat } from '../src/heartbeats.js';
import { createJobRunner, taskMessage } from '../src/scheduled-tasks.js';

const URL_OK = 'https://uptime.betterstack.com/api/v1/heartbeat/abc123';

describe('Better Stack task heartbeats', () => {
  it('names each task\'s key by convention and accepts only https heartbeat URLs', () => {
    expect(heartbeatKey('sanctions-refresh')).toBe('MONITORING_HEARTBEAT_SANCTIONS_REFRESH_TOKEN_SECURED_URL');
    expect(heartbeatKey('outbound-communications')).toBe('MONITORING_HEARTBEAT_OUTBOUND_COMMUNICATIONS_TOKEN_SECURED_URL');
    const env = (value) => ({ MONITORING_HEARTBEAT_SANCTIONS_REFRESH_TOKEN_SECURED_URL: value });
    expect(heartbeatUrl('sanctions-refresh', env(`${URL_OK}/`))).toBe(URL_OK);
    expect(heartbeatUrl('sanctions-refresh', env('http://uptime.betterstack.com/api/v1/heartbeat/abc'))).toBe('');
    expect(heartbeatUrl('sanctions-refresh', env('https://example.com/ping'))).toBe('');
    expect(heartbeatUrl('sanctions-refresh', env('${UNEXPANDED}'))).toBe('');
    expect(heartbeatUrl('sanctions-refresh', {})).toBe('');
  });

  it('reports to /fail on request and never throws when Better Stack is unreachable', async () => {
    const env = { MONITORING_HEARTBEAT_HOUSEKEEPING_TOKEN_SECURED_URL: URL_OK };
    const calls = [];
    await reportHeartbeat('housekeeping', { env, failed: true, fetchImpl: async (url) => { calls.push(url); return { ok: true }; } });
    expect(calls).toEqual([`${URL_OK}/fail`]);
    const down = await reportHeartbeat('housekeeping', { env, fetchImpl: async () => { throw new Error('down'); } });
    expect(down).toMatchObject({ reported: false, reason: 'unreachable' });
  });

  it('the job runner pings after a successful run, not after a failed one, and a ping failure never fails the task', async () => {
    const pinged = [];
    const heartbeat = async (task) => { pinged.push(task); return { reported: false, reason: 'unreachable', task }; };
    const runner = createJobRunner({ heartbeat, tasks: { ok: async () => 'done', broken: async () => { throw new Error('boom'); } } });
    await runner.runNow(taskMessage('ok'));
    await expect(runner.runNow(taskMessage('broken'))).rejects.toThrow('boom');
    expect(pinged).toEqual(['ok']);
  });

  it('tells observeTask about every job, success or failure, so the worker process records task metrics', async () => {
    const seen = [];
    const observeTask = { started: task => seen.push(['started', task]), finished: (task, { outcome, seconds }) => seen.push([outcome, task, typeof seconds]) };
    const runner = createJobRunner({ observeTask, heartbeat: async () => ({ reported: false, reason: 'not-configured' }),
      tasks: { ok: async () => 'done', broken: async () => { throw new Error('boom'); } } });
    await runner.runNow(taskMessage('ok'));
    await expect(runner.runNow(taskMessage('broken'))).rejects.toThrow('boom');
    expect(seen).toEqual([['started', 'ok'], ['success', 'ok', 'number'], ['started', 'broken'], ['failure', 'broken', 'number']]);
  });
});
