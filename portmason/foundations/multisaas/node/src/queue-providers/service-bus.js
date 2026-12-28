// The queue provider for Azure Service Bus, over its REST API with the app's managed identity.
// Leases are Service Bus peek-locks: renewing posts to the lock, completing deletes the message.
// Service Bus has no retry backoff of its own, so a failed task is sent again for later with the
// delay doubling. On its last attempt it is abandoned instead, so the queue's maxDeliveryCount
// dead-letters it. Delays are scheduled messages (ScheduledEnqueueTimeUtc).
import { randomUUID } from 'node:crypto';
import { MAX_ATTEMPTS, retryDelay, sleep } from './shared.js';

let token = null;
export async function azureAccessToken(settings, fetchImpl, env = process.env) {
  if (token && token.expiresAt > Date.now() + 60_000) return token.token;
  const container = String(env.IDENTITY_ENDPOINT || '').trim();
  const url = new URL(container || 'http://169.254.169.254/metadata/identity/oauth2/token');
  url.searchParams.set('api-version', container ? '2019-08-01' : '2018-02-01');
  url.searchParams.set('resource', 'https://servicebus.azure.net/');
  if (settings.identityClientId) url.searchParams.set('client_id', settings.identityClientId);
  const response = await fetchImpl(url, {
    headers: container ? { 'X-IDENTITY-HEADER': String(env.IDENTITY_HEADER || '') } : { Metadata: 'true' },
    signal: AbortSignal.timeout(settings.timeoutMs)
  });
  if (!response.ok) throw new Error(`Azure managed identity token request failed with HTTP ${response.status}`);
  const body = await response.json();
  token = {
    token: body.access_token,
    expiresAt: Number(body.expires_on) > 0 ? Number(body.expires_on) * 1000 : Date.now() + Number(body.expires_in || 300) * 1000
  };
  return token.token;
}

function queueUrl(settings, suffix) {
  if (!settings.namespace) throw new Error('Service Bus needs PM_QUEUE_NAMESPACE');
  return `https://${settings.namespace}.servicebus.windows.net/${encodeURIComponent(settings.queue)}/${suffix}`;
}

export const serviceBus = {
  async publish(settings, message, { fetchImpl = fetch, getAccessToken = azureAccessToken, delayMs = 0, deliverAt = delayMs > 0 ? Date.now() + delayMs : null, messageId = message.id } = {}) {
    const broker = { MessageId: messageId, ...(deliverAt && { ScheduledEnqueueTimeUtc: new Date(deliverAt).toUTCString() }) };
    const response = await fetchImpl(`${queueUrl(settings, 'messages')}?api-version=2017-04`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await getAccessToken(settings, fetchImpl)}`, 'Content-Type': 'application/json', BrokerProperties: JSON.stringify(broker) },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(settings.timeoutMs)
    });
    if (!response.ok) throw new Error(`Service Bus publish failed with HTTP ${response.status}`);
    return `servicebus://${settings.namespace}/${settings.queue}/${message.id}`;
  },

  async receiver(settings, { fetchImpl = fetch, getAccessToken = azureAccessToken, logger, now = Date.now, idleMs = 5000 } = {}) {
    let stopped = false;
    const call = async (url, method) => {
      const response = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${await getAccessToken(settings, fetchImpl)}` }, signal: AbortSignal.timeout(settings.timeoutMs) });
      if (!response.ok) throw new Error(`Service Bus ${method} on a locked message failed with HTTP ${response.status}`);
    };
    const lease = (lock, message) => ({
      message,
      attempt: Number(message.attempt) > 0 ? Number(message.attempt) : 1,
      renew: () => call(lock, 'POST'),
      complete: () => call(lock, 'DELETE'),
      async release({ attempt = 1, error } = {}) {
        if (attempt >= MAX_ATTEMPTS) {
          logger?.error?.('Scheduled task failed on its last attempt; abandoning it to the dead-letter queue', { error, task: message.task, attempt });
          await call(lock, 'PUT');
          return;
        }
        const delayMs = retryDelay(settings.retryDelayMs, attempt);
        await serviceBus.publish(settings, { ...message, attempt: attempt + 1 }, { fetchImpl, getAccessToken, deliverAt: now() + delayMs, messageId: randomUUID() });
        await call(lock, 'DELETE');
      },
      async defer(ms) {
        await serviceBus.publish(settings, message, { fetchImpl, getAccessToken, deliverAt: now() + ms, messageId: randomUUID() });
        await call(lock, 'DELETE');
      },
    });
    // Waits up to 30 seconds for the first message, then takes whatever else is ready, up to max.
    async function receiveOne(waitSeconds) {
      const response = await fetchImpl(`${queueUrl(settings, 'messages/head')}?timeout=${waitSeconds}&api-version=2017-04`, {
        method: 'POST', headers: { Authorization: `Bearer ${await getAccessToken(settings, fetchImpl)}` }, signal: AbortSignal.timeout((waitSeconds + 10) * 1000)
      });
      if (response.status === 204) return null;
      if (!response.ok) throw new Error(`Service Bus receive failed with HTTP ${response.status}`);
      return lease(response.headers.get('location'), await response.json());
    }
    return {
      async receive(max) {
        const leases = [];
        try {
          const first = await receiveOne(30);
          if (first) leases.push(first);
          while (first && leases.length < max && !stopped) {
            const next = await receiveOne(0);
            if (!next) break;
            leases.push(next);
          }
        } catch (error) {
          logger?.error?.('Service Bus receive failed; trying again', { error });
          if (!stopped) await sleep(idleMs);
        }
        return leases;
      },
      async close() { stopped = true; },
    };
  },

  attach() { return false; },
};
