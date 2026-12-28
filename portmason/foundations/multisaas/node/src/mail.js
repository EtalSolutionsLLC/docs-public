// Canonical Portmason mail boundary. Consumers supply content, not transport code.
//
// Providers, tried in order for each email: the first that accepts it wins, and one that rejects it
// or can't be reached hands the same email to the next. So a revoked key, an exhausted free tier or
// a provider outage doesn't stop a password reset.
//
//   EMAIL_PROVIDERS=resend,mailgun,smtp2go
//
// Each provider reads its own settings, named as in the emailer workload:
//
//   resend     RESEND_API_KEY, RESEND_FROM                   (RESEND_API_URL)
//   sendgrid   SENDGRID_API_KEY, SENDGRID_FROM
//   mailgun    MAILGUN_API_KEY, MAILGUN_DOMAIN, MAILGUN_FROM (MAILGUN_API_URL, e.g. the EU region)
//   smtp2go    SMTP2GO_API_KEY, SMTP2GO_FROM
//   sparkpost  SPARKPOST_API_KEY, SPARKPOST_FROM             (SPARKPOST_API_URL, e.g. the EU region)
//   mailjet    MAILJET_API_KEY, MAILJET_SECRET_KEY, MAILJET_FROM
//   brevo      BREVO_API_KEY, BREVO_FROM
//
// <PROVIDER>_FROM falls back to EMAIL_FROM. EMAIL_REPLY_TO and EMAIL_TIMEOUT_MS apply to all.
// A listed provider without its settings is skipped. Every provider's From domain must be verified
// with that provider, or it rejects the email and the next one is tried.
//
// Without EMAIL_PROVIDERS, the original contract works unchanged: MESSAGE_TRANSPORT=bulkemailer,
// BULKEMAILER_PROVIDER=resend and BULKEMAILER_API_KEY / _FROM / _API_URL / _REPLY_TO / _TIMEOUT_MS
// mean a single Resend provider. OUTBOUND_EMAIL_ENABLED=false turns all sending off.
//
// Beyond plain text, an email may carry html, attachments ({ filename, content: base64, contentType,
// contentId } — a contentId makes it an inline image for <img src="cid:…">), extra headers and tags
// ({ name, value }). A per-email `from` is used by a provider only when it shares that provider's
// From domain (the only addresses it will send for); otherwise the provider's own From is used, so
// the email still goes out. Brevo can't send inline images: they arrive as plain attachments.
//
// A provider that accepted an email but whose answer was lost (a timeout after the handoff) looks
// like a failure, so the next provider may send it again: for account email a rare duplicate is
// better than a missing reset link. Resend also receives the idempotency key, when one is given.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FILENAME = /^[^\\/\r\n]{1,200}$/;
const value = (env, name) => (typeof env[name] === 'string' && env[name].trim()) ? env[name].trim() : '';

// "Name <address@host>" or a bare address, as { email, name? }; null when it isn't one.
export function parseMailbox(text) {
  const raw = String(text ?? '').trim();
  const match = raw.match(/^(.*?)\s*<([^<>]+)>$/u);
  const email = (match ? match[2] : raw).trim();
  if (!EMAIL.test(email)) return null;
  const name = match ? match[1].trim().replace(/^"(.*)"$/, '$1') : '';
  return name ? { email, name } : { email };
}

const domainOf = text => parseMailbox(text)?.email.split('@')[1]?.toLowerCase() ?? '';
const formatMailbox = box => (box.name ? `${box.name} <${box.email}>` : box.email);

// The From a provider uses for this email: the email's own when it is on the provider's domain.
function senderFor(configuredFrom, requestedFrom) {
  const configured = typeof configuredFrom === 'string' ? configuredFrom : formatMailbox(configuredFrom);
  if (requestedFrom && domainOf(requestedFrom) && domainOf(requestedFrom) === domainOf(configured)) return requestedFrom;
  return configured;
}

function httpsUrl(text, fallback) {
  try {
    const url = new URL(text || fallback);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const inline = m => m.attachments.filter(a => a.contentId);
const regular = m => m.attachments.filter(a => !a.contentId);
const tagValues = m => m.tags.map(t => t.value);
const headerList = (m, extra = {}) => Object.entries({ ...m.headers, ...extra });

// Each adapter: settings(env, legacy) → its settings, or null when incomplete; request(settings,
// mail) → [url, fetch init] with mail.from already chosen for it; messageId(status, headers, body)
// → the provider's message ID, or null when it didn't accept the email.
const ADAPTERS = {
  resend: {
    settings(env, legacy) {
      const apiKey = value(env, 'RESEND_API_KEY') || (legacy ? value(env, 'BULKEMAILER_API_KEY') : '');
      const from = value(env, 'RESEND_FROM') || (legacy ? value(env, 'BULKEMAILER_FROM') : '') || value(env, 'EMAIL_FROM');
      const url = httpsUrl(value(env, 'RESEND_API_URL') || (legacy ? value(env, 'BULKEMAILER_API_URL') : ''), 'https://api.resend.com/emails');
      return apiKey && parseMailbox(from) && url ? { apiKey, from, url } : null;
    },
    request: (s, m) => [s.url, {
      headers: {
        Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json',
        ...(m.idempotencyKey ? { 'Idempotency-Key': m.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: m.from, to: [m.to], subject: m.subject, text: m.text,
        ...(m.html ? { html: m.html } : {}),
        ...(m.replyTo ? { reply_to: m.replyTo } : {}),
        ...(m.attachments.length ? { attachments: m.attachments.map(a => ({
          filename: a.filename, content: a.content,
          ...(a.contentType ? { content_type: a.contentType } : {}), ...(a.contentId ? { content_id: a.contentId } : {}),
        })) } : {}),
        ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
        ...(m.tags.length ? { tags: m.tags.map(t => ({ name: t.name, value: t.value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 256) })) } : {}),
      }),
    }],
    messageId: (status, headers, body) => (status < 300 && typeof body?.id === 'string' ? body.id : null),
  },

  sendgrid: {
    settings(env) {
      const apiKey = value(env, 'SENDGRID_API_KEY');
      const from = parseMailbox(value(env, 'SENDGRID_FROM') || value(env, 'EMAIL_FROM'));
      return apiKey && from ? { apiKey, from } : null;
    },
    request: (s, m) => ['https://api.sendgrid.com/v3/mail/send', {
      headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: m.to }] }], from: parseMailbox(m.from), subject: m.subject,
        content: [{ type: 'text/plain', value: m.text }, ...(m.html ? [{ type: 'text/html', value: m.html }] : [])],
        ...(m.replyTo ? { reply_to: parseMailbox(m.replyTo) } : {}),
        ...(m.attachments.length ? { attachments: m.attachments.map(a => ({
          content: a.content, filename: a.filename, ...(a.contentType ? { type: a.contentType } : {}),
          disposition: a.contentId ? 'inline' : 'attachment', ...(a.contentId ? { content_id: a.contentId } : {}),
        })) } : {}),
        ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
        ...(m.tags.length ? { categories: tagValues(m).slice(0, 10) } : {}),
      }),
    }],
    // 202 with an empty body; the ID is a header.
    messageId: (status, headers) => (status === 202 ? headers?.get?.('x-message-id') || 'sendgrid-accepted' : null),
  },

  mailgun: {
    settings(env) {
      const apiKey = value(env, 'MAILGUN_API_KEY');
      const domain = value(env, 'MAILGUN_DOMAIN');
      const from = value(env, 'MAILGUN_FROM') || value(env, 'EMAIL_FROM');
      const base = httpsUrl(value(env, 'MAILGUN_API_URL'), 'https://api.mailgun.net');
      return apiKey && /^[a-z0-9.-]+$/i.test(domain) && parseMailbox(from) && base ? { apiKey, domain, from, base } : null;
    },
    request(s, m) {
      const fields = [['from', m.from], ['to', m.to], ['subject', m.subject], ['text', m.text]];
      if (m.html) fields.push(['html', m.html]);
      if (m.replyTo) fields.push(['h:Reply-To', m.replyTo]);
      for (const [name, text] of headerList(m)) fields.push([`h:${name}`, text]);
      for (const tag of tagValues(m).slice(0, 3)) fields.push(['o:tag', tag]);
      const url = new URL(`/v3/${s.domain}/messages`, s.base);
      const auth = { Authorization: basic('api', s.apiKey) };
      if (!m.attachments.length) {
        return [url, { headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }];
      }
      // Files need multipart. Mailgun gives an inline file the cid of its filename.
      const form = new FormData();
      for (const [name, text] of fields) form.append(name, text);
      for (const a of m.attachments) {
        form.append(a.contentId ? 'inline' : 'attachment',
          new Blob([Buffer.from(a.content, 'base64')], { type: a.contentType || 'application/octet-stream' }), a.contentId || a.filename);
      }
      return [url, { headers: auth, body: form }];
    },
    messageId: (status, headers, body) => (status < 300 && typeof body?.id === 'string' ? body.id : null),
  },

  smtp2go: {
    settings(env) {
      const apiKey = value(env, 'SMTP2GO_API_KEY');
      const from = value(env, 'SMTP2GO_FROM') || value(env, 'EMAIL_FROM');
      return apiKey && parseMailbox(from) ? { apiKey, from } : null;
    },
    request: (s, m) => {
      const custom = headerList(m, m.replyTo ? { 'Reply-To': m.replyTo } : {}).map(([header, text]) => ({ header, value: text }));
      // SMTP2GO gives an inline file the cid of its filename.
      const file = (a, filename) => ({ filename, fileblob: a.content, mimetype: a.contentType || 'application/octet-stream' });
      return ['https://api.smtp2go.com/v3/email/send', {
        headers: { 'X-Smtp2go-Api-Key': s.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: m.from, to: [m.to], subject: m.subject, text_body: m.text,
          ...(m.html ? { html_body: m.html } : {}),
          ...(custom.length ? { custom_headers: custom } : {}),
          ...(regular(m).length ? { attachments: regular(m).map(a => file(a, a.filename)) } : {}),
          ...(inline(m).length ? { inlines: inline(m).map(a => file(a, a.contentId)) } : {}),
        }),
      }];
    },
    messageId: (status, headers, body) => (status < 300 && body?.data?.succeeded >= 1 ? String(body.data.email_id ?? 'smtp2go-accepted') : null),
  },

  sparkpost: {
    settings(env) {
      const apiKey = value(env, 'SPARKPOST_API_KEY');
      const from = value(env, 'SPARKPOST_FROM') || value(env, 'EMAIL_FROM');
      const base = httpsUrl(value(env, 'SPARKPOST_API_URL'), 'https://api.sparkpost.com');
      return apiKey && parseMailbox(from) && base ? { apiKey, from, base } : null;
    },
    request: (s, m) => [new URL('/api/v1/transmissions', s.base), {
      headers: { Authorization: s.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipients: [{ address: { email: m.to } }],
        content: {
          from: m.from, subject: m.subject, text: m.text,
          ...(m.html ? { html: m.html } : {}),
          ...(m.replyTo ? { reply_to: m.replyTo } : {}),
          ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
          // SparkPost names an inline image by the cid it is referenced with.
          ...(regular(m).length ? { attachments: regular(m).map(a => ({ name: a.filename, type: a.contentType || 'application/octet-stream', data: a.content })) } : {}),
          ...(inline(m).length ? { inline_images: inline(m).map(a => ({ name: a.contentId, type: a.contentType || 'application/octet-stream', data: a.content })) } : {}),
        },
        ...(m.tags.length ? { metadata: Object.fromEntries(m.tags.map(t => [t.name, t.value])) } : {}),
      }),
    }],
    messageId: (status, headers, body) => (status < 300 && body?.results?.total_accepted_recipients >= 1 ? String(body.results.id) : null),
  },

  mailjet: {
    settings(env) {
      const apiKey = value(env, 'MAILJET_API_KEY');
      const secret = value(env, 'MAILJET_SECRET_KEY');
      const from = parseMailbox(value(env, 'MAILJET_FROM') || value(env, 'EMAIL_FROM'));
      return apiKey && secret && from ? { apiKey, secret, from } : null;
    },
    request: (s, m) => {
      const from = parseMailbox(m.from);
      const file = a => ({ ContentType: a.contentType || 'application/octet-stream', Filename: a.filename, Base64Content: a.content });
      return ['https://api.mailjet.com/v3.1/send', {
        headers: { Authorization: basic(s.apiKey, s.secret), 'Content-Type': 'application/json' },
        body: JSON.stringify({ Messages: [{
          From: { Email: from.email, ...(from.name ? { Name: from.name } : {}) },
          To: [{ Email: m.to }], Subject: m.subject, TextPart: m.text,
          ...(m.html ? { HTMLPart: m.html } : {}),
          ...(m.replyTo ? { ReplyTo: { Email: parseMailbox(m.replyTo).email } } : {}),
          ...(Object.keys(m.headers).length ? { Headers: m.headers } : {}),
          ...(regular(m).length ? { Attachments: regular(m).map(file) } : {}),
          ...(inline(m).length ? { InlinedAttachments: inline(m).map(a => ({ ...file(a), ContentID: a.contentId })) } : {}),
          ...(m.tags.length ? { CustomCampaign: tagValues(m).join('_').slice(0, 255) } : {}),
        }] }),
      }];
    },
    messageId: (status, headers, body) => {
      const message = body?.Messages?.[0];
      return status < 300 && message?.Status === 'success' ? String(message.To?.[0]?.MessageID ?? 'mailjet-accepted') : null;
    },
  },

  brevo: {
    settings(env) {
      const apiKey = value(env, 'BREVO_API_KEY');
      const from = parseMailbox(value(env, 'BREVO_FROM') || value(env, 'EMAIL_FROM'));
      return apiKey && from ? { apiKey, from } : null;
    },
    request: (s, m) => ['https://api.brevo.com/v3/smtp/email', {
      headers: { 'api-key': s.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: parseMailbox(m.from), to: [{ email: m.to }], subject: m.subject, textContent: m.text,
        ...(m.html ? { htmlContent: m.html } : {}),
        ...(m.replyTo ? { replyTo: parseMailbox(m.replyTo) } : {}),
        ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
        // No inline images over Brevo's API: every file is a plain attachment.
        ...(m.attachments.length ? { attachment: m.attachments.map(a => ({ name: a.filename, content: a.content })) } : {}),
        ...(m.tags.length ? { tags: tagValues(m) } : {}),
      }),
    }],
    messageId: (status, headers, body) => (status < 300 && typeof body?.messageId === 'string' ? body.messageId : null),
  },
};

export const EMAIL_PROVIDER_NAMES = Object.freeze(Object.keys(ADAPTERS));

// The providers that will be tried, in order, each with its settings. Unknown names and providers
// without their settings are left out.
export function configuredEmailProviders(env = process.env) {
  if (String(env.OUTBOUND_EMAIL_ENABLED).toLowerCase() === 'false') return [];
  const list = value(env, 'EMAIL_PROVIDERS');
  if (!list) {
    // The original single-Resend contract.
    if (env.MESSAGE_TRANSPORT !== 'bulkemailer' || env.BULKEMAILER_PROVIDER !== 'resend') return [];
    if (!value(env, 'BULKEMAILER_API_URL')) return [];
    const settings = ADAPTERS.resend.settings(env, true);
    return settings ? [{ name: 'resend', settings }] : [];
  }
  const seen = new Set();
  return list.split(',').map(name => name.trim().toLowerCase())
    .filter(name => Object.hasOwn(ADAPTERS, name) && !seen.has(name) && seen.add(name))
    .map(name => ({ name, settings: ADAPTERS[name].settings(env, false) }))
    .filter(provider => provider.settings);
}

export function emailDeliveryReady(env = process.env) {
  return configuredEmailProviders(env).length > 0;
}

function timeoutMs(env) {
  const ms = Number(value(env, 'EMAIL_TIMEOUT_MS') || value(env, 'BULKEMAILER_TIMEOUT_MS'));
  return ms > 0 ? Math.min(ms, 60000) : 15000;
}

// The optional parts of an email, checked and normalized; throws on anything malformed.
function extras({ html, from, attachments = [], headers = {}, tags = [] }) {
  const bad = () => { throw new TypeError('Invalid email envelope'); };
  if (html !== undefined && html !== null && typeof html !== 'string') bad();
  if (from !== undefined && from !== null && from !== '' && !parseMailbox(from)) bad();
  if (!Array.isArray(attachments) || !Array.isArray(tags) || typeof headers !== 'object' || headers === null) bad();
  const files = attachments.map(a => {
    if (typeof a?.filename !== 'string' || !FILENAME.test(a.filename) || typeof a.content !== 'string' || !a.content) bad();
    if (a.contentId !== undefined && (typeof a.contentId !== 'string' || !/^[A-Za-z0-9._@-]{1,100}$/.test(a.contentId))) bad();
    if (a.contentType !== undefined && (typeof a.contentType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(a.contentType))) bad();
    return { filename: a.filename, content: a.content, ...(a.contentType ? { contentType: a.contentType } : {}), ...(a.contentId ? { contentId: a.contentId } : {}) };
  });
  const cleanHeaders = {};
  for (const [name, text] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name) || typeof text !== 'string' || /[\r\n]/.test(text)) bad();
    cleanHeaders[name] = text;
  }
  const cleanTags = tags.map(t => {
    if (typeof t?.name !== 'string' || !t.name || t.value === undefined || t.value === null) bad();
    return { name: t.name.slice(0, 256), value: String(t.value).slice(0, 256) };
  });
  return { html: html || '', from: from || '', attachments: files, headers: cleanHeaders, tags: cleanTags };
}

// { accepted: true, provider, providerMessageId, from } from the first provider that accepts the
// email, else { accepted: false, reason, attempts: [{ provider, reason }] }. reason: 'unavailable'
// (no provider configured), 'provider_rejected' (at least one answered no) or 'transport_failed'.
export async function sendEmail({ to, subject, text, idempotencyKey, ...rest },
  { env = process.env, fetchImpl = fetch } = {}) {
  const providers = configuredEmailProviders(env);
  if (!providers.length) return { accepted: false, reason: 'unavailable', attempts: [] };
  if (typeof to !== 'string' || !EMAIL.test(to) ||
      typeof subject !== 'string' || !subject || /[\r\n]/.test(subject) ||
      typeof text !== 'string' || !text ||
      (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(idempotencyKey)))) {
    throw new TypeError('Invalid email envelope');
  }
  const replyTo = value(env, 'EMAIL_REPLY_TO') || value(env, 'BULKEMAILER_REPLY_TO');
  const optional = extras(rest);
  const attempts = [];
  for (const { name, settings } of providers) {
    const adapter = ADAPTERS[name];
    const mail = {
      to, subject, text, idempotencyKey, ...optional,
      replyTo: parseMailbox(replyTo) ? replyTo : '',
      from: senderFor(settings.from, optional.from),
    };
    try {
      const [url, init] = adapter.request(settings, mail);
      const response = await fetchImpl(String(url), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs(env)), ...init });
      const body = await response.json().catch(() => null);
      const id = adapter.messageId(response.status, response.headers, body);
      if (id) return { accepted: true, provider: name, providerMessageId: id, from: mail.from };
      attempts.push({ provider: name, reason: 'provider_rejected', status: response.status });
    } catch {
      // Never log credentials, provider bodies, recipient addresses or link tokens.
      attempts.push({ provider: name, reason: 'transport_failed' });
    }
  }
  return {
    accepted: false,
    reason: attempts.some(a => a.reason === 'provider_rejected') ? 'provider_rejected' : 'transport_failed',
    attempts,
  };
}
