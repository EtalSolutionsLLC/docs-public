// AWS Signature Version 4 for requests to AWS APIs (used by the SQS queue provider), without the AWS
// SDK, and the credentials an AWS runtime provides: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY /
// AWS_SESSION_TOKEN, or the container credentials endpoint ECS and App Runner set
// (AWS_CONTAINER_CREDENTIALS_FULL_URI or _RELATIVE_URI, with AWS_CONTAINER_AUTHORIZATION_TOKEN).
import { createHash, createHmac } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();

// Returns the headers to send: the given ones plus host, x-amz-date, x-amz-security-token (with a
// session token) and authorization. Header names are signed lowercase, sorted.
export function signRequest({ method = 'POST', url, headers = {}, body = '', region, service, credentials, now = new Date() }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
    host: target.host, 'x-amz-date': amzDate, ...(credentials.sessionToken && { 'x-amz-security-token': credentials.sessionToken }) };
  const names = Object.keys(all).sort();
  const query = [...target.searchParams].map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, target.pathname || '/', query, names.map(n => `${n}:${all[n]}\n`).join(''), names.join(';'), sha256(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = [day, region, service, 'aws4_request'].reduce((k, part) => hmac(k, part), `AWS4${credentials.secretAccessKey}`);
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

let cached = null;
// The runtime's credentials, cached until five minutes before they expire.
export async function awsCredentials({ env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || '' };
  }
  if (cached && cached.expiresAt > Date.now() + 300_000) return cached.credentials;
  const uri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI
    || (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ? `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}` : '');
  if (!uri) throw new Error('No AWS credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run where the container credentials endpoint is available');
  const response = await fetchImpl(uri, {
    headers: env.AWS_CONTAINER_AUTHORIZATION_TOKEN ? { Authorization: env.AWS_CONTAINER_AUTHORIZATION_TOKEN } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`AWS container credentials request failed with HTTP ${response.status}`);
  const body = await response.json();
  const credentials = { accessKeyId: body.AccessKeyId, secretAccessKey: body.SecretAccessKey, sessionToken: body.Token || '' };
  cached = { credentials, expiresAt: Date.parse(body.Expiration) || Date.now() + 900_000 };
  return credentials;
}
