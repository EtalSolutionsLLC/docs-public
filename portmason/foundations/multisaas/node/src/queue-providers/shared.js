// What every queue provider shares: the delivery limit and the retry backoff.

// Every platform tries a failed task at most this many times; Portmason sets the same limit on each
// queue (RabbitMQ x-delivery-limit, Pub/Sub --max-delivery-attempts, SQS maxReceiveCount, Service Bus
// maxDeliveryCount).
export const MAX_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 600_000;

// The pause before a failed task is tried again: doubling from baseMs, up to ten minutes.
export const retryDelay = (baseMs, attempt) => Math.min(baseMs * 2 ** (Math.max(1, attempt) - 1), MAX_RETRY_DELAY_MS);

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A delayed message waits in a holding queue named for a power-of-two number of seconds, at most this
// long (RabbitMQ); the job runner defers what arrives early again, so any delay is reached in steps.
export const MAX_HOLD_SECONDS = 2 ** 16;
export const holdSeconds = ms => Math.min(MAX_HOLD_SECONDS, 2 ** Math.floor(Math.log2(Math.max(1, Math.floor(ms / 1000)))));
