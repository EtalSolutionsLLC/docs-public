// The queue provider for AWS SQS, over its JSON API signed with Signature V4 (no SDK). Leases are the
// visibility timeout: a received message is hidden for leaseSeconds; renewing extends it, completing
// deletes the message, releasing makes it visible again after the retry delay. SQS counts receives
// and moves a message to the dead-letter queue after MAX_ATTEMPTS (the queue's redrive policy,
// set by Portmason's AWS adapter). Settings: PM_QUEUE_URL, PM_QUEUE_REGION, PM_QUEUE_LEASE_SECONDS.
// Delays use DelaySeconds, at most 15 minutes; a longer one is reached in steps (the job runner defers
// a message that arrives early again).
import { awsCredentials, signRequest } from './aws-sigv4.js';
import { retryDelay, sleep } from './shared.js';

const delaySeconds = ms => Math.min(900, Math.max(0, Math.ceil(ms / 1000)));

async function call(settings, action, payload, { fetchImpl, getCredentials, timeoutMs = settings.timeoutMs }) {
  if (!settings.url || !settings.region) throw new Error('SQS needs PM_QUEUE_URL and PM_QUEUE_REGION');
  const endpoint = `https://sqs.${settings.region}.amazonaws.com/`;
  const body = JSON.stringify({ QueueUrl: settings.url, ...payload });
  const headers = signRequest({
    method: 'POST', url: endpoint, body, region: settings.region, service: 'sqs', credentials: await getCredentials({ fetchImpl }),
    headers: { 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `AmazonSQS.${action}` },
  });
  const response = await fetchImpl(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`SQS ${action} failed with HTTP ${response.status}: ${result.message || result.__type || ''}`.trim());
  return result;
}

export const sqs = {
  async publish(settings, message, { fetchImpl = fetch, getCredentials = awsCredentials, delayMs = 0 } = {}) {
    const { MessageId } = await call(settings, 'SendMessage', {
      MessageBody: JSON.stringify(message), ...(delayMs > 0 && { DelaySeconds: delaySeconds(delayMs) }),
    }, { fetchImpl, getCredentials });
    return `sqs://${settings.url.split('/').slice(-2).join('/')}/${MessageId || message.id}`;
  },

  async receiver(settings, { fetchImpl = fetch, getCredentials = awsCredentials, logger, idleMs = 5000 } = {}) {
    let stopped = false;
    const options = { fetchImpl, getCredentials };
    const visibility = (handle, seconds) => call(settings, 'ChangeMessageVisibility', { ReceiptHandle: handle, VisibilityTimeout: seconds }, options);
    return {
      async receive(max) {
        try {
          const { Messages = [] } = await call(settings, 'ReceiveMessage', {
            MaxNumberOfMessages: Math.min(10, Math.max(1, max)), WaitTimeSeconds: 20, VisibilityTimeout: settings.leaseSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }, { ...options, timeoutMs: 30_000 });
          return Messages.map(({ Body, ReceiptHandle, Attributes = {} }) => ({
            message: JSON.parse(Body),
            attempt: Number(Attributes.ApproximateReceiveCount) > 0 ? Number(Attributes.ApproximateReceiveCount) : 1,
            renew: () => visibility(ReceiptHandle, settings.leaseSeconds),
            complete: () => call(settings, 'DeleteMessage', { ReceiptHandle }, options),
            release: ({ attempt = 1 } = {}) => visibility(ReceiptHandle, Math.min(43_200, Math.round(retryDelay(settings.retryDelayMs, attempt) / 1000))),
            // Not due yet: sent again with a delay, and this receive deleted (no attempt counted).
            async defer(ms) {
              await call(settings, 'SendMessage', { MessageBody: Body, DelaySeconds: delaySeconds(ms) }, options);
              await call(settings, 'DeleteMessage', { ReceiptHandle }, options);
            },
          }));
        } catch (error) {
          logger?.error?.('SQS receive failed; trying again', { error });
          if (!stopped) await sleep(idleMs);
          return [];
        }
      },
      async close() { stopped = true; },
    };
  },

  attach() { return false; },
};
