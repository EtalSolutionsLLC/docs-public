// The queue provider for Google Pub/Sub, over its REST API with the runtime's service account.
//
// Push (0.19.0, the default): Pub/Sub posts each message to the worker's PM_QUEUE_PUSH_PATH, Cloud Run
// starts the worker for it and scales it to zero when the queue is empty. A 2xx answer acknowledges;
// any other answer has Pub/Sub retry it after its backoff (10 s doubling to 600 s) and dead-letter it
// after MAX_ATTEMPTS. The push subscription's ack deadline (600 s) bounds a job, hence the 540 s time
// limit. Work published for later goes through Cloud Tasks (PM_SCHEDULED_WORK_*), which publishes it
// to the topic when it is due, since Pub/Sub has no delayed publish.
//
// Pull, where PM_QUEUE_SUBSCRIPTION is set: renewing extends the ack deadline, completing acknowledges,
// releasing sets the deadline to the retry delay (Pub/Sub redelivers then; it counts deliveries and
// dead-letters after MAX_ATTEMPTS). Pub/Sub has no delayed publish: a message that isn't due yet is
// held by the receiver, its ack deadline extended (which counts no delivery attempt) until it is due,
// then handed to the worker. If the worker stops first, Pub/Sub redelivers it when the deadline ends.
import { retryDelay, sleep } from './shared.js';

let token = null;
export async function gcpAccessToken(fetchImpl, timeoutMs) {
  if (token && token.expiresAt > Date.now() + 60_000) return token.token;
  const response = await fetchImpl('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`GCP metadata token request failed with HTTP ${response.status}`);
  const body = await response.json();
  token = { token: body.access_token, expiresAt: Date.now() + Number(body.expires_in || 300) * 1000 };
  return token.token;
}

async function api(settings, path, body, { fetchImpl, getAccessToken, timeoutMs = settings.timeoutMs }) {
  const response = await fetchImpl(`https://pubsub.googleapis.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getAccessToken(fetchImpl, settings.timeoutMs)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Pub/Sub ${path.split(':').pop()} failed with HTTP ${response.status}`);
  return response.json().catch(() => ({}));
}


const decode = data => JSON.parse(Buffer.from(String(data), 'base64').toString('utf8'));

export const pubsub = {
  async publish(settings, message, { fetchImpl = fetch, getAccessToken = gcpAccessToken, delayMs = 0, now = Date.now } = {}) {
    if (!settings.project || !settings.topic) throw new Error('Pub/Sub needs PM_QUEUE_PROJECT and PM_QUEUE_TOPIC');
    const publishPath = `projects/${encodeURIComponent(settings.project)}/topics/${encodeURIComponent(settings.topic)}:publish`;
    const body = { messages: [{ data: Buffer.from(JSON.stringify(message)).toString('base64') }] };
    const work = settings.scheduledWork ?? {};
    if (delayMs > 0 && work.queue) {
      // Cloud Tasks publishes it to the topic when it is due (the queue Portmason sets up, at most 30 days ahead).
      const queue = `projects/${encodeURIComponent(work.project || settings.project)}/locations/${encodeURIComponent(work.location)}/queues/${encodeURIComponent(work.queue)}`;
      const response = await fetchImpl(`https://cloudtasks.googleapis.com/v2/${queue}/tasks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await getAccessToken(fetchImpl, settings.timeoutMs)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: {
          scheduleTime: new Date(now() + delayMs).toISOString(),
          httpRequest: { httpMethod: 'POST', url: `https://pubsub.googleapis.com/v1/${publishPath}`, headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify(body)).toString('base64'),
            oauthToken: { serviceAccountEmail: work.serviceAccount, scope: 'https://www.googleapis.com/auth/cloud-platform' } },
        } }),
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
      if (!response.ok) throw new Error(`Cloud Tasks scheduling failed with HTTP ${response.status}`);
      return `cloudtasks://${work.queue}/${message.id}`;
    }
    await api(settings, publishPath, body, { fetchImpl, getAccessToken });
    return `pubsub://${settings.project}/${settings.topic}/${message.id}`;
  },

  async receiver(settings, { fetchImpl = fetch, getAccessToken = gcpAccessToken, logger, idleMs = 5000, now = Date.now } = {}) {
    if (!settings.subscription) {
      // Push: messages arrive through attach(); there is nothing to pull.
      let closed;
      const done = new Promise(resolve => { closed = resolve; });
      return { delivery: 'push', receive: async () => { await done; return []; }, close: async () => closed() };
    }
    let stopped = false;
    if (!settings.project || !settings.subscription) throw new Error('Pub/Sub pull needs PM_QUEUE_PROJECT and PM_QUEUE_SUBSCRIPTION');
    const subscription = `projects/${encodeURIComponent(settings.project)}/subscriptions/${encodeURIComponent(settings.subscription)}`;
    const options = { fetchImpl, getAccessToken };
    const deadline = (ackId, seconds) => api(settings, `${subscription}:modifyAckDeadline`, { ackIds: [ackId], ackDeadlineSeconds: seconds }, options);
    const ready = [];
    const timers = new Set();
    const later = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); };
    // Keeps a lease until due: extends its deadline past the next check, then hands it over.
    const hold = (lease, due) => {
      const left = due - now();
      if (left <= 0) { ready.push(lease); return; }
      deadline(lease.ackId, Math.min(600, Math.ceil(left / 1000) + 30))
        .catch(error => logger?.warn?.('Could not extend a held message; Pub/Sub will redeliver it', { error }));
      later(() => hold(lease, due), Math.min(left, 540_000));
    };
    const lease = ({ ackId, message, deliveryAttempt }) => {
      const value = {
        ackId,
        message: decode(message.data),
        attempt: Number(deliveryAttempt) > 0 ? Number(deliveryAttempt) : 1,
        renew: () => deadline(ackId, settings.leaseSeconds),
        complete: () => api(settings, `${subscription}:acknowledge`, { ackIds: [ackId] }, options),
        release: ({ attempt = 1 } = {}) => deadline(ackId, Math.min(600, Math.round(retryDelay(settings.retryDelayMs, attempt) / 1000))),
        async defer(ms) { hold(value, now() + ms); },
      };
      return value;
    };
    return {
      async receive(max) {
        if (ready.length) return ready.splice(0, max);
        try {
          const { receivedMessages = [] } = await api(settings, `${subscription}:pull`, { maxMessages: max }, { ...options, timeoutMs: 60_000 });
          return receivedMessages.map(lease);
        } catch (error) {
          logger?.error?.('Pub/Sub pull failed; trying again', { error });
          if (!stopped) await sleep(idleMs);
          return [];
        }
      },
      async close() {
        stopped = true;
        for (const timer of timers) clearTimeout(timer);
      },
    };
  },

  // Push delivery: Pub/Sub's request (Cloud Run has checked its token: the worker takes no other
  // traffic). The message is run to the end; 204 acknowledges it, 500 has Pub/Sub retry it.
  async attach(settings, req, res, run, { logger, maxBytes = 1024 * 1024 } = {}) {
    if (settings.subscription || !settings.pushPath || req.method !== 'POST') return false;
    if (new URL(req.url || '/', 'http://worker.internal').pathname !== settings.pushPath) return false;
    let message, attempt;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) throw new Error('Push body is too large');
        chunks.push(chunk);
      }
      const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      message = decode(envelope?.message?.data);
      attempt = Number(envelope?.deliveryAttempt) > 0 ? Number(envelope.deliveryAttempt) : 1;
    } catch (error) {
      logger?.error?.('Not a Pub/Sub push; refused', { error });
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"ok":false}');
      return true;
    }
    try {
      await run(message, { attempt });
      res.writeHead(204).end();
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"ok":false}');
    }
    return true;
  },
};
