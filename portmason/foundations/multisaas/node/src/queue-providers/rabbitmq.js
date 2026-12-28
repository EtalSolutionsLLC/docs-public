// The queue provider for RabbitMQ (local, Docker Compose). A quorum queue with a dead-letter queue
// after MAX_ATTEMPTS deliveries. Leases: a delivered message stays the worker's while its connection
// lives, so renewing is nothing to do; a worker that dies drops its connection and RabbitMQ hands the
// message back at once. The queue's consumer timeout (a policy Portmason sets) is the outer limit.
// Delays: a delayed message waits in a holding queue (<queue>.hold.<seconds>s, a power of two) whose
// expired messages dead-letter into the main queue; holding queues delete themselves when unused.
import { MAX_ATTEMPTS, holdSeconds, retryDelay } from './shared.js';

// Declares the holding queue for a delay and returns its name.
async function holdQueue(channel, settings, ms, declared = new Set()) {
  const seconds = holdSeconds(ms);
  const name = `${settings.queue}.hold.${seconds}s`;
  if (!declared.has(name)) {
    await channel.assertQueue(name, { durable: true, arguments: {
      'x-message-ttl': seconds * 1000, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': settings.queue,
      'x-expires': seconds * 1000 + 3_600_000,
    } });
    declared.add(name);
  }
  return name;
}

async function open(settings, client, { confirm = false, prefetch = 1 } = {}) {
  if (!settings.url) throw new Error('RabbitMQ needs PM_QUEUE_URL');
  const amqp = client ?? (await import('amqplib')).default;
  const connection = await amqp.connect(settings.url);
  const channel = confirm ? await connection.createConfirmChannel() : await connection.createChannel();
  const dead = `${settings.queue}.dead`;
  await channel.assertQueue(dead, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await channel.assertQueue(settings.queue, {
    durable: true,
    arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': MAX_ATTEMPTS, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': dead }
  });
  await channel.prefetch(prefetch);
  const close = async () => {
    await channel.close().catch(() => {});
    await connection.close().catch(() => {});
  };
  return { channel, close };
}

export const rabbitmq = {
  async publish(settings, message, { client, delayMs = 0 } = {}) {
    const { channel, close } = await open(settings, client, { confirm: true });
    try {
      const queue = delayMs > 0 ? await holdQueue(channel, settings, delayMs) : settings.queue;
      channel.sendToQueue(queue, Buffer.from(JSON.stringify(message)), {
        persistent: true, contentType: 'application/json', messageId: message.id
      });
      await channel.waitForConfirms();
      return `amqp://${settings.queue}/${message.id}`;
    } finally {
      await close();
    }
  },

  // Deliveries wait in a buffer until the worker asks for them; prefetch keeps RabbitMQ from sending
  // more than the worker has room for.
  async receiver(settings, { client, logger, concurrency = 1, waitMs = 5000 } = {}) {
    const { channel, close } = await open(settings, client, { prefetch: concurrency });
    const buffer = [];
    const waiting = [];
    const timers = new Set();
    const declared = new Set();
    const settle = action => {
      try { action(); } catch (error) { logger?.warn?.('Could not settle a queue message; RabbitMQ will redeliver it', { error }); }
    };
    const { consumerTag } = await channel.consume(settings.queue, delivery => {
      if (!delivery) return;
      buffer.push(delivery);
      waiting.shift()?.();
    }, { noAck: false });
    const lease = delivery => ({
      message: JSON.parse(delivery.content.toString('utf8')),
      attempt: Number(delivery.properties?.headers?.['x-delivery-count'] ?? 0) + 1,
      async renew() {},
      async complete() { settle(() => channel.ack(delivery)); },
      // Back on the queue after a pause that doubles from retryDelayMs, so a failing task doesn't
      // hammer what it depends on.
      async release({ attempt = 1 } = {}) {
        const timer = setTimeout(() => { timers.delete(timer); settle(() => channel.nack(delivery, false, true)); }, retryDelay(settings.retryDelayMs, attempt));
        timers.add(timer);
      },
      // Not due yet: a copy waits in a holding queue and this delivery is acknowledged.
      async defer(ms) {
        const queue = await holdQueue(channel, settings, ms, declared);
        channel.sendToQueue(queue, delivery.content, { persistent: true, contentType: 'application/json', messageId: delivery.properties?.messageId });
        settle(() => channel.ack(delivery));
      },
    });
    return {
      async receive(max) {
        if (!buffer.length) await new Promise(resolve => { const t = setTimeout(resolve, waitMs); waiting.push(() => { clearTimeout(t); resolve(); }); });
        return buffer.splice(0, max).map(lease);
      },
      async close() {
        await channel.cancel(consumerTag).catch(() => {});
        for (const timer of timers) clearTimeout(timer);
        waiting.splice(0).forEach(resolve => resolve());
        await close();
      },
    };
  },

  attach() { return false; },
};
