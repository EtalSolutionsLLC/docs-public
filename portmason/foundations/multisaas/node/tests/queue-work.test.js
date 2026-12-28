import { describe, expect, it } from 'vitest';
import { workMessage, publishWork, createJobRunner, dueIn, QUEUE_PROVIDERS } from '../src/scheduled-tasks.js';
import { holdSeconds } from '../src/queue-providers/shared.js';

const settingsFor = provider => ({ provider, queue: 'jobs', url: 'https://sqs.example/123/jobs', region: 'us-east-1', project: 'p', topic: 't',
  subscription: 's', namespace: 'ns', leaseSeconds: 60, retryDelayMs: 10_000, timeoutMs: 1000 });

const fakeLease = (message, log) => ({
  message, attempt: 1,
  renew: async () => {}, complete: async () => log.push(`complete ${message.id}`),
  release: async () => log.push(`release ${message.id}`), defer: async ms => log.push(`defer ${message.id} ${ms > 0}`),
});

function fakeAmqp() {
  const sent = [];
  const asserted = [];
  const acked = [];
  let consumer = null;
  const channel = {
    assertQueue: async (name, options) => { asserted.push({ name, options }); },
    prefetch: async () => {}, close: async () => {}, waitForConfirms: async () => {}, cancel: async () => {},
    sendToQueue: (queue, content, options) => { sent.push({ queue, message: JSON.parse(content.toString()), options }); return true; },
    consume: async (_queue, fn) => { consumer = fn; return { consumerTag: 'c' }; },
    ack: delivery => acked.push(delivery), nack: () => {},
  };
  const connection = { createChannel: async () => channel, createConfirmChannel: async () => channel, close: async () => {} };
  return { client: { connect: async () => connection }, sent, asserted, acked, deliver: message => consumer({ content: Buffer.from(JSON.stringify(message)), properties: { headers: {}, messageId: message.id } }) };
}

function recordingFetch(respond = () => ({})) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const { status = 200, body = {}, headers = {} } = respond(call) ?? {};
    return { ok: status < 300, status, json: async () => body, headers: { get: name => headers[name.toLowerCase()] ?? null } };
  };
  return { calls, fetchImpl };
}

describe('work messages', () => {
  it('carry a payload, a stable id when given, and notBefore when delayed', () => {
    const now = () => new Date('2026-01-01T00:00:00Z');
    expect(workMessage('billing-reconcile', { a: 1 }, { id: 'checkout:1', now }))
      .toEqual({ kind: 'work', task: 'billing-reconcile', id: 'checkout:1', publishedAt: '2026-01-01T00:00:00.000Z', payload: { a: 1 } });
    const later = workMessage('billing-reconcile', {}, { delayMs: 30_000, now });
    expect(later.notBefore).toBe('2026-01-01T00:00:30.000Z');
    expect(dueIn(later, Date.parse('2026-01-01T00:00:10Z'))).toBe(20_000);
    expect(() => workMessage('Bad Name', {})).toThrow(/Not a valid task name/);
  });

  it('run side by side for the same task, without heartbeats, and defer what is not due', async () => {
    const log = [];
    const beats = [];
    const seen = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const runner = createJobRunner({ concurrency: 3, heartbeat: async task => { beats.push(task); return { reported: false, reason: 'not-configured' }; },
      tasks: { deliver: async message => { seen.push(message.payload.n); await gate; return message.payload.n; } } });
    const first = runner.start(fakeLease(workMessage('deliver', { n: 1 }, { id: 'a' }), log));
    const second = runner.start(fakeLease(workMessage('deliver', { n: 2 }, { id: 'b' }), log));
    await runner.start(fakeLease(workMessage('deliver', { n: 3 }, { id: 'c', delayMs: 60_000 }), log));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(seen).toEqual([1, 2]);
    release();
    await Promise.all([first, second]);
    expect(log).toEqual(['defer c true', 'complete a', 'complete b']);
    expect(beats).toEqual([]);
  });

  it('use power-of-two holding queues up to the cap', () => {
    expect(holdSeconds(500)).toBe(1);
    expect(holdSeconds(30_000)).toBe(16);
    expect(holdSeconds(300_000)).toBe(256);
    expect(holdSeconds(1e12)).toBe(65_536);
  });
});

describe('delayed delivery per provider', () => {
  it('RabbitMQ: publishes a delayed message to a holding queue that dead-letters into the main queue', async () => {
    const amqp = fakeAmqp();
    await publishWork('deliver', { n: 1 }, { delayMs: 30_000, env: { PM_QUEUE_PROVIDER: 'rabbitmq', PM_QUEUE_URL: 'amqp://x', PM_QUEUE_NAME: 'jobs' }, options: { client: amqp.client } });
    expect(amqp.sent[0].queue).toBe('jobs.hold.16s');
    const hold = amqp.asserted.find(q => q.name === 'jobs.hold.16s');
    expect(hold.options.arguments).toMatchObject({ 'x-message-ttl': 16_000, 'x-dead-letter-routing-key': 'jobs' });
  });

  it('RabbitMQ: defer moves the delivery to a holding queue and acknowledges it', async () => {
    const amqp = fakeAmqp();
    const receiver = await QUEUE_PROVIDERS.rabbitmq.receiver({ ...settingsFor('rabbitmq'), url: 'amqp://x' }, { client: amqp.client, waitMs: 5 });
    amqp.deliver(workMessage('deliver', {}, { id: 'm1', delayMs: 5000 }));
    const [lease] = await receiver.receive(1);
    await lease.defer(5000);
    expect(amqp.sent.at(-1)).toMatchObject({ queue: 'jobs.hold.4s', message: { id: 'm1' } });
    expect(amqp.acked).toHaveLength(1);
    await receiver.close();
  });

  it('SQS: DelaySeconds on publish (capped at 15 minutes); defer resends and deletes', async () => {
    const { calls, fetchImpl } = recordingFetch(call => ({ body: call.headers['x-amz-target'] === 'AmazonSQS.ReceiveMessage'
      ? { Messages: [{ Body: JSON.stringify(workMessage('deliver', {}, { id: 'q1', delayMs: 7_200_000 })), ReceiptHandle: 'h1', Attributes: {} }] } : {} }));
    const getCredentials = async () => ({ accessKeyId: 'AKIA', secretAccessKey: 'secret' });
    const settings = settingsFor('sqs');
    await QUEUE_PROVIDERS.sqs.publish(settings, workMessage('deliver', {}), { fetchImpl, getCredentials, delayMs: 7_200_000 });
    expect(calls[0].body.DelaySeconds).toBe(900);
    const receiver = await QUEUE_PROVIDERS.sqs.receiver(settings, { fetchImpl, getCredentials });
    const [lease] = await receiver.receive(1);
    await lease.defer(30_000);
    expect(calls.slice(-2).map(c => [c.headers['x-amz-target'], c.body.DelaySeconds ?? c.body.ReceiptHandle]))
      .toEqual([['AmazonSQS.SendMessage', 30], ['AmazonSQS.DeleteMessage', 'h1']]);
  });

  it('Service Bus: schedules delayed messages; the last failed attempt is abandoned to dead-letter', async () => {
    const message = workMessage('deliver', {}, { id: 'sb1' });
    const { calls, fetchImpl } = recordingFetch(call => call.url.includes('messages/head')
      ? { status: 201, body: { ...message, attempt: 5 }, headers: { location: 'https://ns/lock/1' } } : {});
    const getAccessToken = async () => 'token';
    const settings = settingsFor('service-bus');
    await QUEUE_PROVIDERS['service-bus'].publish(settings, message, { fetchImpl, getAccessToken, delayMs: 60_000 });
    expect(JSON.parse(calls[0].headers.BrokerProperties).ScheduledEnqueueTimeUtc).toBeTruthy();
    const receiver = await QUEUE_PROVIDERS['service-bus'].receiver(settings, { fetchImpl, getAccessToken });
    const [lease] = await receiver.receive(1);
    await lease.release({ attempt: 5, error: new Error('no') });
    expect(calls.at(-1)).toMatchObject({ url: 'https://ns/lock/1', method: 'PUT' });
    await lease.defer(1000);
    const resent = calls.at(-2);
    expect(JSON.parse(resent.headers.BrokerProperties).MessageId).not.toBe('sb1');
    expect(resent.body.id).toBe('sb1');
    expect(calls.at(-1).method).toBe('DELETE');
  });

  it('Pub/Sub: holds a message by extending its deadline, then hands it over when due', async () => {
    let clock = 1_000_000;
    const message = workMessage('deliver', {}, { id: 'ps1' });
    let pulled = false;
    const { calls, fetchImpl } = recordingFetch(call => (call.url.endsWith(':pull') && !pulled
      ? (pulled = true, { body: { receivedMessages: [{ ackId: 'a1', deliveryAttempt: 1, message: { data: Buffer.from(JSON.stringify(message)).toString('base64') } }] } })
      : { body: {} }));
    const receiver = await QUEUE_PROVIDERS.pubsub.receiver(settingsFor('pubsub'), { fetchImpl, getAccessToken: async () => 't', now: () => clock });
    const [lease] = await receiver.receive(1);
    await lease.defer(20);
    expect(calls.at(-1)).toMatchObject({ body: { ackIds: ['a1'], ackDeadlineSeconds: 31 } });
    clock += 20;
    await new Promise(resolve => setTimeout(resolve, 40));
    const again = await receiver.receive(1);
    expect(again.map(l => l.message.id)).toEqual(['ps1']);
    await receiver.close();
  });
});
