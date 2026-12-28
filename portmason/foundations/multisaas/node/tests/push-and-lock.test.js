// The 0.19.0 queue standard: a scheduled task runs on one worker at a time (a lease row in the app's
// database, through a pooler too), Pub/Sub pushes each message to the worker, and work for later goes
// through Cloud Tasks.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { Readable } from 'node:stream';
import { createTaskLock } from '../src/task-lock.js';
import { createJobRunner, queueSettings } from '../src/scheduled-tasks.js';
import { pubsub } from '../src/queue-providers/pubsub.js';

let pool;
beforeAll(async () => {
  const db = new PGlite();
  await db.exec(await readFile(new URL('../sql/006_task_locks.sql', import.meta.url), 'utf8'));
  pool = { query: (sql, params) => db.query(sql, params) };
});

describe('scheduled-task lock', () => {
  it('one holder at a time; released, or run out, it can be taken again', async () => {
    const lock = createTaskLock(pool, { leaseSeconds: 90 });
    const first = await lock.acquire('mint-sync');
    expect(first).not.toBeNull();
    expect(await lock.acquire('mint-sync')).toBeNull();
    expect(await lock.acquire('review-alerts')).not.toBeNull();
    await first.release();
    const second = await lock.acquire('mint-sync');
    expect(second).not.toBeNull();
    await pool.query("UPDATE public.scheduled_task_locks SET locked_until = now() - interval '1 second' WHERE task = 'mint-sync'");
    expect(await lock.acquire('mint-sync')).not.toBeNull();
    await second.release();
    expect((await pool.query("SELECT count(*)::int AS n FROM public.scheduled_task_locks WHERE task = 'mint-sync'")).rows[0].n).toBe(1);
  });

  it('a second scheduled message while the task runs elsewhere is acknowledged and discarded; work is never locked', async () => {
    const lock = createTaskLock(pool);
    const elsewhere = await lock.acquire('db-backup');
    const ran = [];
    const runner = createJobRunner({ tasks: { 'db-backup': async m => { ran.push(m.kind); return 'ok'; } }, taskLock: lock, heartbeat: async () => ({ reported: false, reason: 'not-configured' }) });
    const outcome = [];
    const lease = message => ({ message, attempt: 1, renew: async () => {}, defer: async () => {},
      complete: async () => outcome.push('completed'), release: async () => outcome.push('released') });
    await runner.start(lease({ kind: 'scheduled', task: 'db-backup', id: '1' }));
    expect(ran).toEqual([]);
    expect(outcome).toEqual(['completed']);
    await runner.start(lease({ kind: 'work', task: 'db-backup', id: '2', payload: {} }));
    expect(ran).toEqual(['work']);
    await elsewhere.release();
    await runner.start(lease({ kind: 'scheduled', task: 'db-backup', id: '3' }));
    expect(ran).toEqual(['work', 'scheduled']);
    expect(await lock.acquire('db-backup')).not.toBeNull();
  });

  it('a job that can’t reach the database for its lock is handed back, to be retried', async () => {
    const broken = { acquire: async () => { throw new Error('connection refused'); } };
    const runner = createJobRunner({ tasks: { x: async () => 'ok' }, taskLock: broken });
    const outcome = [];
    await runner.start({ message: { kind: 'scheduled', task: 'x', id: '1' }, attempt: 1, renew: async () => {}, defer: async () => {},
      complete: async () => outcome.push('completed'), release: async () => outcome.push('released') });
    expect(outcome).toEqual(['released']);
  });
});

describe('Pub/Sub push', () => {
  const settings = queueSettings({ PM_QUEUE_PROVIDER: 'pubsub', PM_QUEUE_PROJECT: 'p', PM_QUEUE_TOPIC: 't', PM_QUEUE_PUSH_PATH: '/api/queue/push' });
  const push = (body, path = '/api/queue/push') => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url: path });
  const envelope = (message, attempt) => ({ message: { data: Buffer.from(JSON.stringify(message)).toString('base64'), messageId: 'm1' }, deliveryAttempt: attempt });
  const response = () => { const r = { status: null }; r.writeHead = status => { r.status = status; return r; }; r.end = () => r; return r; };

  it('is the default delivery: no pulling, the default time limit fits the push deadline', async () => {
    expect(settings.subscription).toBe('');
    expect(settings.timeLimitMs).toBe(540_000);
    const receiver = await pubsub.receiver(settings);
    expect(receiver.delivery).toBe('push');
    const waiting = receiver.receive(4);
    await receiver.close();
    expect(await waiting).toEqual([]);
  });

  it('runs a pushed message: 204 acknowledges, 500 has Pub/Sub retry it', async () => {
    const seen = [];
    let res = response();
    expect(await pubsub.attach(settings, push(envelope({ kind: 'scheduled', task: 'mint-sync' }, 2)), res, async (m, d) => { seen.push([m.task, d.attempt]); })).toBe(true);
    expect(res.status).toBe(204);
    expect(seen).toEqual([['mint-sync', 2]]);
    res = response();
    await pubsub.attach(settings, push(envelope({ kind: 'scheduled', task: 'x' })), res, async () => { throw new Error('failed'); });
    expect(res.status).toBe(500);
    res = response();
    expect(await pubsub.attach(settings, push(envelope({}), '/elsewhere'), res, async () => {})).toBe(false);
    expect(await pubsub.attach({ ...settings, subscription: 's' }, push(envelope({})), res, async () => {})).toBe(false);
  });

  it('publishes work for later through Cloud Tasks, which publishes it to the topic when due', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url, body: init.body && JSON.parse(init.body) }); return { ok: true, json: async () => ({}) }; };
    const delayed = { ...settings, scheduledWork: { project: 'p', location: 'us-central1', queue: 'w-scheduled', serviceAccount: 'w@p.iam.gserviceaccount.com' } };
    const getAccessToken = async () => 'token';
    expect(await pubsub.publish(delayed, { id: 'a' }, { fetchImpl, getAccessToken, delayMs: 60_000, now: () => Date.parse('2026-12-15T10:00:00Z') })).toBe('cloudtasks://w-scheduled/a');
    const task = calls[0].body.task;
    expect(calls[0].url).toBe('https://cloudtasks.googleapis.com/v2/projects/p/locations/us-central1/queues/w-scheduled/tasks');
    expect(task.scheduleTime).toBe('2026-12-15T10:01:00.000Z');
    expect(task.httpRequest.url).toBe('https://pubsub.googleapis.com/v1/projects/p/topics/t:publish');
    expect(task.httpRequest.oauthToken.serviceAccountEmail).toBe('w@p.iam.gserviceaccount.com');
    await pubsub.publish(delayed, { id: 'b' }, { fetchImpl, getAccessToken });
    expect(calls[1].url).toBe('https://pubsub.googleapis.com/v1/projects/p/topics/t:publish');
  });
});
