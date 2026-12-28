// Scheduled tasks over the queue Portmason sets up: a scheduler publishes a task by name and the
// app's worker runs it. Same message on every platform:
//
//   { kind: 'scheduled', task: 'mint-sync', id, publishedAt }
//
// An app also queues work that carries data (0.17.12), optionally for later:
//
//   { kind: 'work', task: 'billing-reconcile', id, publishedAt, payload, notBefore? }
//
// publishWork(task, payload, { delayMs, id }) sends it. Work messages are not skipped when their task
// is already running (each carries its own data), and no heartbeat is reported for them. A message
// whose notBefore is still ahead is deferred, not run: the lease's defer(ms) holds it back without
// counting a delivery attempt. Providers deliver late where they can (RabbitMQ holding queues,
// Service Bus scheduled messages, SQS DelaySeconds up to 15 minutes); Pub/Sub has no delayed
// publish, so its receiver holds the message by extending the ack deadline until it is due.
//
// The queue standard (0.19.0): a worker runs only what arrives on its queue, and nothing runs while
// the queue is empty. Where the platform can deliver to it (Pub/Sub push on GCP), the queue pushes
// each message to the worker and the platform scales it to zero between messages; elsewhere the
// worker pulls with a short lease, renewed as a heartbeat while a job runs, and the platform scales it
// on the queue's length (Azure Container Apps, AWS) or keeps it running (local Docker). Each job runs
// in its own process (with a task module), with a time limit (540 s, inside Pub/Sub push's 10-minute
// limit); a job that stops beating or overruns is killed and handed back. Success completes the
// task; failure hands it back at once, to be tried again after a doubling pause; after MAX_ATTEMPTS
// the queue dead-letters it. Workers keep no timers of their own: every schedule is a message.
//
// A scheduled task runs on one worker at a time, however many instances run: the worker takes the
// task's lease in the app's database (task-lock.js) before running it. A scheduled message for a task
// another worker holds is acknowledged and discarded ("already running; skipped"); the next schedule
// runs it. Work messages aren't locked. Tasks must be safe to run twice (every queue can redeliver).
//
// Queue providers (queue-providers/*) all implement the same three pieces, and the worker calls
// whichever is configured without knowing which it is:
//   publish(settings, message, { delayMs, ...options }) -> uri
//   receiver(settings, options) -> { receive(max) -> [lease], close() }
//       lease: { message, attempt, renew(), complete(), release({ attempt, error }), defer(ms) }
//   attach(settings, req, res, run, options)           -> true when it handled an HTTP request
//
// Settings Portmason injects:
//   PM_QUEUE_PROVIDER    rabbitmq (default) | pubsub | service-bus | sqs
//   PM_QUEUE_URL         RabbitMQ amqp:// URL, or the SQS queue URL
//   PM_QUEUE_NAME        RabbitMQ or Service Bus queue (default scheduled-tasks)
//   PM_QUEUE_PROJECT, PM_QUEUE_TOPIC                               Pub/Sub
//   PM_QUEUE_PUSH_PATH   Pub/Sub push: where Pub/Sub posts each message (push unless a subscription is set)
//   PM_QUEUE_SUBSCRIPTION  Pub/Sub pull, for a worker that still pulls
//   PM_SCHEDULED_WORK_PROJECT, _LOCATION, _QUEUE, _SERVICE_ACCOUNT  Cloud Tasks, for delayed work on Pub/Sub
//   PM_QUEUE_NAMESPACE, PM_IDENTITY_CLIENT_ID                     Service Bus
//   PM_QUEUE_REGION      SQS (or AWS_REGION)
//   PM_QUEUE_LEASE_SECONDS       the short lease (default 60)
//   PM_QUEUE_RETRY_DELAY_MS      first retry pause (default 10000)
//   PM_WORKER_CONCURRENCY        jobs a worker runs at once (default 4)
//   PM_TASK_TIME_LIMIT_SECONDS   a job's time limit (default 540)
import { randomUUID } from 'node:crypto';
import { reportHeartbeat } from './heartbeats.js';
import { fork } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rabbitmq } from './queue-providers/rabbitmq.js';
import { pubsub } from './queue-providers/pubsub.js';
import { serviceBus } from './queue-providers/service-bus.js';
import { sqs } from './queue-providers/sqs.js';
import { createTaskLock, createLocalTaskLock } from './task-lock.js';

export { MAX_ATTEMPTS, retryDelay } from './queue-providers/shared.js';
export { signRequest, awsCredentials } from './queue-providers/aws-sigv4.js';

const TASK = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const JOB_PROCESS = fileURLToPath(new URL('./job-process.js', import.meta.url));

export const QUEUE_PROVIDERS = Object.freeze({ rabbitmq, pubsub, 'service-bus': serviceBus, sqs });
const ALIASES = { amqp: 'rabbitmq', 'gcp-pubsub': 'pubsub', servicebus: 'service-bus', azure: 'service-bus', aws: 'sqs', 'aws-sqs': 'sqs' };

const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

export function queueSettings(env = process.env, { providers = QUEUE_PROVIDERS } = {}) {
  const given = String(env.PM_QUEUE_PROVIDER || 'rabbitmq').trim().toLowerCase().replace(/[\s_]+/g, '-');
  const provider = ALIASES[given] ?? given;
  if (!Object.hasOwn(providers, provider)) throw new Error(`Unsupported queue provider: ${given}`);
  return {
    provider,
    url: env.PM_QUEUE_URL || env.INBOUND_EVENT_STORAGE_URL || '',
    queue: env.PM_QUEUE_NAME || env.PM_QUEUE_TOPIC || env.INBOUND_EVENT_STORAGE_TOPIC || 'scheduled-tasks',
    project: env.PM_QUEUE_PROJECT || env.PROJECT_ID || '',
    topic: env.PM_QUEUE_TOPIC || '',
    subscription: env.PM_QUEUE_SUBSCRIPTION || '',
    pushPath: env.PM_QUEUE_PUSH_PATH || '',
    scheduledWork: {
      project: env.PM_SCHEDULED_WORK_PROJECT || '',
      location: env.PM_SCHEDULED_WORK_LOCATION || '',
      queue: env.PM_SCHEDULED_WORK_QUEUE || '',
      serviceAccount: env.PM_SCHEDULED_WORK_SERVICE_ACCOUNT || '',
    },
    namespace: env.PM_QUEUE_NAMESPACE || '',
    identityClientId: env.PM_IDENTITY_CLIENT_ID || '',
    region: env.PM_QUEUE_REGION || env.AWS_REGION || '',
    leaseSeconds: positive(env.PM_QUEUE_LEASE_SECONDS, 60),
    retryDelayMs: positive(env.PM_QUEUE_RETRY_DELAY_MS, 10_000),
    concurrency: positive(env.PM_WORKER_CONCURRENCY, 4),
    timeLimitMs: positive(env.PM_TASK_TIME_LIMIT_SECONDS, 540) * 1000,
    timeoutMs: 10_000,
  };
}

export function taskMessage(task, { now = () => new Date(), id = randomUUID } = {}) {
  if (!TASK.test(String(task))) throw new Error(`Not a valid task name: ${task}`);
  return { kind: 'scheduled', task, id: id(), publishedAt: now().toISOString() };
}

// A message carrying data for a task. id defaults to a random UUID; pass a stable one when the
// app wants to recognize a repeat of the same work.
export function workMessage(task, payload = {}, { delayMs = 0, id = null, now = () => new Date() } = {}) {
  if (!TASK.test(String(task))) throw new Error(`Not a valid task name: ${task}`);
  const at = now();
  const delay = Math.max(0, Math.round(Number(delayMs) || 0));
  return {
    kind: 'work', task, id: id ? String(id) : randomUUID(), publishedAt: at.toISOString(), payload: payload ?? {},
    ...(delay > 0 && { notBefore: new Date(at.getTime() + delay).toISOString() }),
  };
}

export async function publishWork(task, payload = {}, { delayMs = 0, id = null, env = process.env, providers = QUEUE_PROVIDERS, options = {} } = {}) {
  const settings = queueSettings(env, { providers });
  const message = workMessage(task, payload, { delayMs, id });
  const delay = message.notBefore ? Date.parse(message.notBefore) - Date.parse(message.publishedAt) : 0;
  return { message, uri: await providers[settings.provider].publish(settings, message, { ...options, delayMs: delay }) };
}

const KINDS = new Set(['scheduled', 'work']);
// How long until a message is due (0 when it is due now).
export const dueIn = (message, now = Date.now()) => Math.max(0, (Date.parse(message?.notBefore ?? '') || 0) - now);

export async function publishTask(task, { env = process.env, providers = QUEUE_PROVIDERS, options = {} } = {}) {
  const settings = queueSettings(env, { providers });
  const message = taskMessage(task);
  return { message, uri: await providers[settings.provider].publish(settings, message, options) };
}

// Runs one task per message, in-process, never the same task twice at once (a message for a task
// already running counts as handled: the next schedule tick runs it anyway). Kept for apps that pass
// task functions; startWorker uses it inside the job runner.
export function createTaskRunner(tasks, { logger } = {}) {
  const running = new Set();
  return async function run(message) {
    if (!KINDS.has(message?.kind)) throw new Error('Not a scheduled task message');
    const task = String(message.task ?? '');
    const work = Object.hasOwn(tasks, task) ? tasks[task] : null;
    if (!work) throw new Error(`Unknown scheduled task: ${task}`);
    if (message.kind === 'work') return work(message, { progress() {} });
    if (running.has(task)) {
      logger?.info?.('Scheduled task already running; skipped', { task });
      return { skipped: true };
    }
    running.add(task);
    const started = Date.now();
    try {
      const result = await work(message, { progress() {} });
      logger?.info?.('Scheduled task finished', { task, ms: Date.now() - started, result });
      return result;
    } finally {
      running.delete(task);
    }
  };
}

// The job runner: takes leased tasks up to its concurrency, runs each (in its own process with a task
// module, in-process with task functions), renews the lease while the job beats, enforces the time
// limit, then completes or releases the lease. taskLock (task-lock.js) keeps a scheduled task to one
// worker at a time; without one, to one job at a time in this process. observeTask { started(task), finished(task, { outcome,
// seconds }) } is told about every job here in the worker process, so an app records task metrics
// from one long-lived process even when each job runs in its own short-lived one.
export function createJobRunner({
  tasks = null, taskModule = null, concurrency = 4, timeLimitMs = 540_000, renewEveryMs = 20_000, stallMs = 90_000,
  logger, forkImpl = fork, env = process.env, heartbeat = reportHeartbeat, observeTask = null, taskLock = createLocalTaskLock(),
} = {}) {
  if (!tasks && !taskModule) throw new Error('The job runner needs a task module (or task functions)');
  const active = new Set();
  let slotWaiters = [];

  // Runs the message's task to the end; resolves with its result or rejects. beat() is called on
  // every sign of life.
  function execute(message, beat) {
    if (taskModule) {
      return new Promise((resolve, reject) => {
        const child = forkImpl(JOB_PROCESS, [taskModule, message.task], { env: { ...env, PM_JOB_HEARTBEAT_MS: String(Math.min(5000, renewEveryMs / 2)) }, stdio: 'inherit' });
        let outcome = null;
        const kill = reason => {
          if (child.exitCode !== null) return;
          outcome ??= { error: new Error(reason) };
          child.kill('SIGTERM');
          setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000).unref();
        };
        const limit = setTimeout(() => kill(`Scheduled task ${message.task} ran past its time limit`), timeLimitMs);
        child.on('message', event => {
          if (event?.type === 'done') outcome = { result: event.result };
          else if (event?.type === 'failed') outcome = { error: Object.assign(new Error(event.error?.message), { code: event.error?.code }) };
          else beat(kill);
        });
        child.once('error', error => { outcome ??= { error }; });
        child.once('exit', code => {
          clearTimeout(limit);
          if (outcome?.result !== undefined && code === 0) resolve(outcome.result);
          else reject(outcome?.error ?? new Error(`Scheduled task ${message.task} exited with code ${code}`));
        });
        child.send({ message });
        beat(kill);
      });
    }
    const work = Object.hasOwn(tasks, message.task) ? tasks[message.task] : null;
    if (!work) return Promise.reject(Object.assign(new Error(`Unknown scheduled task: ${message.task}`), { code: 'unknown_task' }));
    return Promise.race([
      Promise.resolve().then(() => work(message, { progress: () => beat() })),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Scheduled task ${message.task} ran past its time limit`)), timeLimitMs).unref()),
    ]);
  }

  async function handle(lease) {
    const { message } = lease;
    if (!KINDS.has(message?.kind) || !TASK.test(String(message.task ?? ''))) {
      logger?.error?.('Not a scheduled task message; handing it back', { message });
      await lease.release({ attempt: lease.attempt }).catch(() => {});
      return;
    }
    const task = message.task;
    const scheduled = message.kind === 'scheduled';
    const wait = dueIn(message);
    if (wait > 0) {
      await lease.defer(wait).catch(error => logger?.error?.('Could not defer a task that is not due yet', { task, error }));
      return;
    }
    let held = null;
    if (scheduled) {
      try {
        held = await taskLock.acquire(task);
      } catch (error) {
        logger?.error?.('Could not take the scheduled-task lock; handing the task back', { task, error });
        await lease.release({ attempt: lease.attempt, error }).catch(() => {});
        return;
      }
      if (!held) {
        logger?.info?.('Scheduled task already running; skipped', { task });
        await lease.complete().catch(error => logger?.warn?.('Could not complete a skipped task', { task, error }));
        return;
      }
    }
    observeTask?.started?.(task);
    const started = Date.now();
    let lastBeat = Date.now();
    let killer = null;
    const beat = kill => { lastBeat = Date.now(); if (kill) killer = kill; };
    const renewal = setInterval(() => {
      if (Date.now() - lastBeat > stallMs) { killer?.(`Scheduled task ${task} stopped responding`); return; }
      lease.renew().catch(error => logger?.warn?.('Could not renew a task lease', { task, error }));
      held?.renew().catch(error => logger?.warn?.('Could not renew the scheduled-task lock', { task, error }));
    }, renewEveryMs);
    try {
      const result = await execute(message, beat);
      clearInterval(renewal);
      await lease.complete();
      observeTask?.finished?.(task, { outcome: 'success', seconds: (Date.now() - started) / 1000 });
      logger?.info?.('Scheduled task finished', { task, ms: Date.now() - started, result });
      // Better Stack heartbeat for a scheduled task (heartbeats.js); a failure here never fails the task.
      if (scheduled) {
        const beatResult = await heartbeat(task, { env });
        if (!beatResult.reported && beatResult.reason !== 'not-configured') logger?.warn?.('Heartbeat not reported', beatResult);
      }
    } catch (error) {
      clearInterval(renewal);
      observeTask?.finished?.(task, { outcome: 'failure', seconds: (Date.now() - started) / 1000 });
      logger?.error?.('Scheduled task failed; it will be retried', { task, attempt: lease.attempt, error });
      await lease.release({ attempt: lease.attempt, error }).catch(failure => logger?.error?.('Could not hand a failed task back', { task, error: failure }));
    } finally {
      await held?.release().catch(error => logger?.warn?.('Could not release the scheduled-task lock; it runs out on its own', { task, error }));
    }
  }

  return {
    free: () => Math.max(0, concurrency - active.size),
    start(lease) {
      const job = handle(lease).finally(() => {
        active.delete(job);
        const waiters = slotWaiters;
        slotWaiters = [];
        waiters.forEach(resolve => resolve());
      });
      active.add(job);
      return job;
    },
    // Resolves when a slot is free.
    waitForSlot() {
      return active.size < concurrency ? Promise.resolve() : new Promise(resolve => slotWaiters.push(resolve));
    },
    // Runs a message now and resolves or rejects with the outcome (for push delivery: the queue
    // retries a rejection). A skipped task resolves: it is handled.
    async runNow(message, { attempt = 1 } = {}) {
      let failure = null;
      await handle({ message, attempt, renew: async () => {}, complete: async () => {}, release: async ({ error } = {}) => { failure = error ?? new Error('Task handed back'); },
        defer: async ms => { failure = new Error(`Task ${message.task} is not due for ${ms} ms`); } });
      if (failure) throw failure;
    },
    drain: () => Promise.allSettled([...active]),
  };
}

// The worker: answers health checks on PORT, lets the queue provider take pushed messages if it uses
// them, and otherwise pulls leased tasks into the job runner. Pass taskModule (a path to a module
// exporting tasks) to run each job in its own process; tasks (functions) run in-process. pool is the
// app's database (pg Pool or anything with query()), for the scheduled-task lock: required.
export async function startWorker({
  tasks = null, taskModule = null, logger, env = process.env, port = Number(env.PORT || 8080),
  providers = QUEUE_PROVIDERS, options = {}, runnerOptions = {}, pool = null,
}) {
  if (typeof pool?.query !== 'function') {
    throw new Error('startWorker needs the app database (pool) for the scheduled-task lock (multisaas-foundation 0.19.0)');
  }
  const settings = queueSettings(env, { providers });
  const provider = providers[settings.provider];
  const stallMs = 90_000;
  const runner = createJobRunner({ tasks, taskModule, concurrency: settings.concurrency, timeLimitMs: settings.timeLimitMs,
    renewEveryMs: Math.max(1000, (settings.leaseSeconds * 1000) / 3), stallMs, logger, env,
    taskLock: createTaskLock(pool, { leaseSeconds: stallMs / 1000 }), ...runnerOptions });
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url || '/', 'http://worker.internal');
    if (req.method === 'GET' && (pathname === '/livez' || pathname === '/readyz')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (await provider.attach(settings, req, res, (message, details) => runner.runNow(message, details), { logger })) return;
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"ok":false}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  const receiver = await provider.receiver(settings, { ...options, logger, concurrency: settings.concurrency });
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await runner.waitForSlot();
      if (stopped) break;
      const leases = await receiver.receive(runner.free());
      for (const lease of leases) runner.start(lease);
    }
  })();
  logger?.info?.('Worker started', { provider: settings.provider, queue: settings.queue, delivery: receiver.delivery ?? 'pull', concurrency: settings.concurrency,
    leaseSeconds: settings.leaseSeconds, isolation: taskModule ? 'process' : 'in-process', port: server.address().port });
  return {
    port: server.address().port,
    async close() {
      stopped = true;
      await receiver.close();
      await loop.catch(() => {});
      await runner.drain();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// Command line, for the scheduler: node scheduled-tasks.js publish <task>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, task] = process.argv.slice(2);
  if (command !== 'publish' || !task) {
    console.error('Usage: node scheduled-tasks.js publish <task>');
    process.exit(2);
  }
  publishTask(task).then(
    ({ uri }) => console.log(JSON.stringify({ level: 'INFO', message: 'Scheduled task published', task, uri })),
    error => {
      console.error(JSON.stringify({ level: 'ERROR', message: 'Scheduled task publish failed', task, error: error.message }));
      process.exitCode = 1;
    }
  );
}
