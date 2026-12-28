import { describe, expect, it } from 'vitest';
import { queueSettings, taskMessage, createJobRunner, QUEUE_PROVIDERS } from '../src/scheduled-tasks.js';

const lease = (task, log) => ({
  message: taskMessage(task), attempt: 1,
  renew: async () => log.push(`renew ${task}`), complete: async () => log.push(`complete ${task}`),
  release: async ({ attempt }) => log.push(`release ${task} ${attempt}`),
});

describe('scheduled tasks', () => {
  it('read every provider from the registry, with the lease standard', () => {
    expect(Object.keys(QUEUE_PROVIDERS)).toEqual(['rabbitmq', 'pubsub', 'service-bus', 'sqs']);
    expect(queueSettings({ PM_QUEUE_PROVIDER: 'aws', PM_QUEUE_URL: 'https://sqs/q', AWS_REGION: 'us-west-2' }))
      .toMatchObject({ provider: 'sqs', region: 'us-west-2', leaseSeconds: 60, concurrency: 4 });
    expect(() => queueSettings({ PM_QUEUE_PROVIDER: 'kafka' })).toThrow(/Unsupported queue provider/);
    for (const provider of Object.values(QUEUE_PROVIDERS)) for (const fn of ['publish', 'receiver', 'attach']) expect(typeof provider[fn]).toBe('function');
  });

  it('complete a finished job, release a failed one, skip a duplicate, renew while it runs', async () => {
    const log = [];
    let finish;
    const runner = createJobRunner({ concurrency: 3, renewEveryMs: 10, tasks: {
      slow: () => new Promise(resolve => { finish = resolve; }), broken: () => { throw new Error('no'); },
    } });
    const slow = runner.start(lease('slow', log));
    runner.start(lease('slow', log));
    await runner.start(lease('broken', log));
    await new Promise(r => setTimeout(r, 35));
    finish('ok');
    await slow;
    expect(log).toContain('complete slow');
    expect(log).toContain('release broken 1');
    expect(log.filter(l => l === 'complete slow')).toHaveLength(2);
    expect(log).toContain('renew slow');
  });

  it('kill a job that runs past its time limit and hand it back', async () => {
    const log = [];
    const runner = createJobRunner({ timeLimitMs: 20, tasks: { stuck: () => new Promise(() => {}) } });
    await runner.start(lease('stuck', log));
    expect(log).toEqual(['release stuck 1']);
  });
});
