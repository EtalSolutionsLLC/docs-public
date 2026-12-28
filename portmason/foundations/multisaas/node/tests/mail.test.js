import { describe, expect, it } from 'vitest';
import { configuredEmailProviders, emailDeliveryReady, EMAIL_PROVIDER_NAMES, parseMailbox, sendEmail } from '../src/mail.js';

const MAIL = { to: 'member@example.com', subject: 'Reset your password', text: 'Choose a new password: https://app/x', idempotencyKey: 'account-reset_password-abc' };

// A fetch that records each request and answers from a queue of [status, body, headers].
function fakeFetch(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: init.body });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    const [status, body = null, headers = {}] = answer ?? [500];
    return {
      status, ok: status < 300,
      headers: { get: name => headers[name.toLowerCase()] ?? null },
      json: async () => { if (body === null) throw new SyntaxError('empty'); return body; },
    };
  };
  return { fetchImpl, calls };
}

const LEGACY = {
  MESSAGE_TRANSPORT: 'bulkemailer', BULKEMAILER_PROVIDER: 'resend', BULKEMAILER_API_KEY: 're_legacy',
  BULKEMAILER_FROM: 'App <no-reply@send.example.com>', BULKEMAILER_API_URL: 'https://api.resend.com/emails',
};

const ALL = {
  EMAIL_PROVIDERS: EMAIL_PROVIDER_NAMES.join(','),
  RESEND_API_KEY: 're_1', RESEND_FROM: 'App <no-reply@send.example.com>',
  SENDGRID_API_KEY: 'SG.1', SENDGRID_FROM: 'App <no-reply@sg.example.com>',
  MAILGUN_API_KEY: 'mg-1', MAILGUN_DOMAIN: 'mg.example.com', MAILGUN_FROM: 'App <no-reply@mg.example.com>',
  SMTP2GO_API_KEY: 'api-1', SMTP2GO_FROM: 'no-reply@example.com',
  SPARKPOST_API_KEY: 'sp-1', SPARKPOST_FROM: 'no-reply@sp.example.com',
  MAILJET_API_KEY: 'mj-1', MAILJET_SECRET_KEY: 'mj-secret', MAILJET_FROM: 'App <no-reply@mj.example.com>',
  BREVO_API_KEY: 'xkeysib-1', BREVO_FROM: 'App <no-reply@brevo.example.com>',
};

describe('mail providers', () => {
  it('reads "Name <address>" and bare addresses, and refuses anything else', () => {
    expect(parseMailbox('NFT Studio <no-reply@bsttm.com>')).toEqual({ email: 'no-reply@bsttm.com', name: 'NFT Studio' });
    expect(parseMailbox('"Et al" <a@b.co>')).toEqual({ email: 'a@b.co', name: 'Et al' });
    expect(parseMailbox('a@b.co')).toEqual({ email: 'a@b.co' });
    expect(parseMailbox('not an address')).toBeNull();
  });

  it('keeps the original single-Resend contract working unchanged', async () => {
    expect(configuredEmailProviders(LEGACY).map(p => p.name)).toEqual(['resend']);
    const { fetchImpl, calls } = fakeFetch([200, { id: 'msg_1' }]);
    expect(await sendEmail(MAIL, { env: LEGACY, fetchImpl })).toEqual({ accepted: true, provider: 'resend', providerMessageId: 'msg_1', from: LEGACY.BULKEMAILER_FROM });
    expect(calls[0].url).toBe('https://api.resend.com/emails');
    expect(calls[0].init.headers.Authorization).toBe('Bearer re_legacy');
    expect(calls[0].init.headers['Idempotency-Key']).toBe(MAIL.idempotencyKey);
    expect(JSON.parse(calls[0].body)).toEqual({ from: LEGACY.BULKEMAILER_FROM, to: [MAIL.to], subject: MAIL.subject, text: MAIL.text });
    // Incomplete or not opted in: nothing is ready.
    expect(emailDeliveryReady({ ...LEGACY, BULKEMAILER_PROVIDER: 'other' })).toBe(false);
    expect(emailDeliveryReady({ ...LEGACY, BULKEMAILER_API_URL: 'http://api.resend.com/emails' })).toBe(false);
    expect(emailDeliveryReady({ ...LEGACY, BULKEMAILER_FROM: '' })).toBe(false);
  });

  it('turns all sending off with OUTBOUND_EMAIL_ENABLED=false, and says so without calling anyone', async () => {
    const { fetchImpl, calls } = fakeFetch();
    expect(emailDeliveryReady({ ...ALL, OUTBOUND_EMAIL_ENABLED: 'false' })).toBe(false);
    expect(await sendEmail(MAIL, { env: { ...LEGACY, OUTBOUND_EMAIL_ENABLED: 'FALSE' }, fetchImpl })).toMatchObject({ accepted: false, reason: 'unavailable' });
    expect(calls).toHaveLength(0);
  });

  it('lists providers in EMAIL_PROVIDERS order, skipping unknown, repeated and unconfigured ones', () => {
    const env = { ...ALL, EMAIL_PROVIDERS: 'mailgun, nope, RESEND, mailgun, sendgrid', SENDGRID_API_KEY: '' };
    expect(configuredEmailProviders(env).map(p => p.name)).toEqual(['mailgun', 'resend']);
    expect(configuredEmailProviders({ ...ALL, EMAIL_PROVIDERS: 'constructor,__proto__' })).toEqual([]);
    // EMAIL_FROM is every provider's fallback From.
    expect(configuredEmailProviders({ EMAIL_PROVIDERS: 'smtp2go', SMTP2GO_API_KEY: 'k', EMAIL_FROM: 'no-reply@example.com' })[0].settings.from).toBe('no-reply@example.com');
  });

  it('hands an email the first provider refuses to the next, and stops at the first that accepts', async () => {
    const env = { ...ALL, EMAIL_PROVIDERS: 'resend,mailgun,smtp2go' };
    const { fetchImpl, calls } = fakeFetch([401, { message: 'API key is invalid' }], [200, { id: '<x@mg>', message: 'Queued' }]);
    expect(await sendEmail(MAIL, { env, fetchImpl })).toEqual({ accepted: true, provider: 'mailgun', providerMessageId: '<x@mg>', from: ALL.MAILGUN_FROM });
    expect(calls.map(c => new URL(c.url).hostname)).toEqual(['api.resend.com', 'api.mailgun.net']);
  });

  it('moves on when a provider can\'t be reached, and reports every attempt when all fail', async () => {
    const env = { ...ALL, EMAIL_PROVIDERS: 'resend,smtp2go' };
    const transport = fakeFetch(new TypeError('fetch failed'), new TypeError('fetch failed'));
    expect(await sendEmail(MAIL, { env, fetchImpl: transport.fetchImpl })).toEqual({
      accepted: false, reason: 'transport_failed',
      attempts: [{ provider: 'resend', reason: 'transport_failed' }, { provider: 'smtp2go', reason: 'transport_failed' }],
    });
    const mixed = fakeFetch(new TypeError('fetch failed'), [200, { data: { succeeded: 0, failed: 1 } }]);
    expect(await sendEmail(MAIL, { env, fetchImpl: mixed.fetchImpl })).toMatchObject({ accepted: false, reason: 'provider_rejected' });
  });

  it('refuses a malformed envelope before calling any provider', async () => {
    const { fetchImpl, calls } = fakeFetch();
    await expect(sendEmail({ ...MAIL, subject: 'a\r\nBcc: x@y.z' }, { env: ALL, fetchImpl })).rejects.toThrow('Invalid email envelope');
    await expect(sendEmail({ ...MAIL, to: 'nobody' }, { env: ALL, fetchImpl })).rejects.toThrow('Invalid email envelope');
    expect(calls).toHaveLength(0);
  });

  it('sends each provider the request its API expects, with the reply-to address', async () => {
    const env = { ...ALL, EMAIL_REPLY_TO: 'Support <help@example.com>' };
    const answers = {
      resend: [200, { id: 'r1' }],
      sendgrid: [202, null, { 'x-message-id': 'sg1' }],
      mailgun: [200, { id: 'mg1' }],
      smtp2go: [200, { data: { succeeded: 1, email_id: 's2g1' } }],
      sparkpost: [200, { results: { id: 'sp1', total_accepted_recipients: 1 } }],
      mailjet: [200, { Messages: [{ Status: 'success', To: [{ MessageID: 123 }] }] }],
      brevo: [201, { messageId: '<b1@brevo>' }],
    };
    const seen = {};
    for (const name of EMAIL_PROVIDER_NAMES) {
      const { fetchImpl, calls } = fakeFetch(answers[name]);
      const result = await sendEmail(MAIL, { env: { ...env, EMAIL_PROVIDERS: name }, fetchImpl });
      expect(result).toMatchObject({ accepted: true, provider: name });
      seen[name] = calls[0];
    }
    const json = name => JSON.parse(seen[name].body);

    expect(seen.sendgrid.url).toBe('https://api.sendgrid.com/v3/mail/send');
    expect(seen.sendgrid.init.headers.Authorization).toBe('Bearer SG.1');
    expect(json('sendgrid')).toMatchObject({
      personalizations: [{ to: [{ email: MAIL.to }] }], from: { email: 'no-reply@sg.example.com', name: 'App' },
      content: [{ type: 'text/plain', value: MAIL.text }], reply_to: { email: 'help@example.com', name: 'Support' },
    });

    expect(seen.mailgun.url).toBe('https://api.mailgun.net/v3/mg.example.com/messages');
    expect(seen.mailgun.init.headers.Authorization).toBe(`Basic ${Buffer.from('api:mg-1').toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(seen.mailgun.body))).toEqual({
      from: 'App <no-reply@mg.example.com>', to: MAIL.to, subject: MAIL.subject, text: MAIL.text, 'h:Reply-To': env.EMAIL_REPLY_TO,
    });

    expect(seen.smtp2go.url).toBe('https://api.smtp2go.com/v3/email/send');
    expect(seen.smtp2go.init.headers['X-Smtp2go-Api-Key']).toBe('api-1');
    expect(json('smtp2go')).toMatchObject({ sender: 'no-reply@example.com', to: [MAIL.to], text_body: MAIL.text });

    expect(seen.sparkpost.url).toBe('https://api.sparkpost.com/api/v1/transmissions');
    expect(seen.sparkpost.init.headers.Authorization).toBe('sp-1');
    expect(json('sparkpost')).toMatchObject({ recipients: [{ address: { email: MAIL.to } }], content: { from: 'no-reply@sp.example.com', text: MAIL.text } });

    expect(seen.mailjet.url).toBe('https://api.mailjet.com/v3.1/send');
    expect(seen.mailjet.init.headers.Authorization).toBe(`Basic ${Buffer.from('mj-1:mj-secret').toString('base64')}`);
    expect(json('mailjet').Messages[0]).toMatchObject({ From: { Email: 'no-reply@mj.example.com', Name: 'App' }, To: [{ Email: MAIL.to }], TextPart: MAIL.text, ReplyTo: { Email: 'help@example.com' } });

    expect(seen.brevo.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(seen.brevo.init.headers['api-key']).toBe('xkeysib-1');
    expect(json('brevo')).toMatchObject({ sender: { email: 'no-reply@brevo.example.com', name: 'App' }, to: [{ email: MAIL.to }], textContent: MAIL.text });

    // Every request: POST, no redirects, a timeout.
    for (const call of Object.values(seen)) {
      expect(call.init.method).toBe('POST');
      expect(call.init.redirect).toBe('error');
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('takes a regional API base for Mailgun and SparkPost, but only over HTTPS', () => {
    const eu = configuredEmailProviders({ ...ALL, EMAIL_PROVIDERS: 'mailgun,sparkpost', MAILGUN_API_URL: 'https://api.eu.mailgun.net', SPARKPOST_API_URL: 'http://api.eu.sparkpost.com' });
    expect(eu.map(p => p.name)).toEqual(['mailgun']);
    expect(String(eu[0].settings.base)).toBe('https://api.eu.mailgun.net/');
  });

  const RICH = {
    ...MAIL, idempotencyKey: undefined,
    html: '<p>Hi <img src="cid:logo"></p>',
    attachments: [
      { filename: 'logo.png', content: Buffer.from('png').toString('base64'), contentType: 'image/png', contentId: 'logo' },
      { filename: 'terms.pdf', content: Buffer.from('pdf').toString('base64'), contentType: 'application/pdf' },
    ],
    headers: { Importance: 'high' },
    tags: [{ name: 'product', value: 'reviewnudge' }, { name: 'tenant', value: 'acme co' }],
  };

  it('works without an idempotency key, and refuses malformed extras', async () => {
    const { fetchImpl, calls } = fakeFetch([200, { id: 'r1' }]);
    expect(await sendEmail({ ...MAIL, idempotencyKey: undefined }, { env: LEGACY, fetchImpl })).toMatchObject({ accepted: true });
    expect(calls[0].init.headers['Idempotency-Key']).toBeUndefined();
    for (const bad of [
      { headers: { 'Bad Header': 'x' } }, { headers: { X: 'a\r\nBcc: y@z.co' } },
      { attachments: [{ filename: '../x', content: 'eA==' }] }, { attachments: [{ filename: 'x', content: '' }] },
      { attachments: [{ filename: 'x', content: 'eA==', contentId: 'bad id' }] },
      { tags: [{ value: 'x' }] }, { html: 42 }, { from: 'not an address' },
    ]) await expect(sendEmail({ ...MAIL, ...bad }, { env: LEGACY, fetchImpl })).rejects.toThrow('Invalid email envelope');
  });

  it('uses a per-email From only with providers on its domain, so a backup still sends', async () => {
    const env = { ...ALL, EMAIL_PROVIDERS: 'resend,mailgun' };
    const { fetchImpl, calls } = fakeFetch([500, { message: 'down' }], [200, { id: 'mg1' }]);
    const result = await sendEmail({ ...MAIL, from: 'Alerts <alerts@send.example.com>' }, { env, fetchImpl });
    expect(JSON.parse(calls[0].body).from).toBe('Alerts <alerts@send.example.com>');
    expect(new URLSearchParams(calls[1].body).get('from')).toBe(ALL.MAILGUN_FROM);
    expect(result).toMatchObject({ accepted: true, provider: 'mailgun', from: ALL.MAILGUN_FROM });
  });

  it('carries html, attachments, inline images, headers and tags to every provider', async () => {
    const answers = {
      resend: [200, { id: 'r1' }], sendgrid: [202, null, { 'x-message-id': 'sg1' }], mailgun: [200, { id: 'mg1' }],
      smtp2go: [200, { data: { succeeded: 1, email_id: 's1' } }], sparkpost: [200, { results: { id: 'sp1', total_accepted_recipients: 1 } }],
      mailjet: [200, { Messages: [{ Status: 'success', To: [{ MessageID: 1 }] }] }], brevo: [201, { messageId: 'b1' }],
    };
    const seen = {};
    for (const name of EMAIL_PROVIDER_NAMES) {
      const { fetchImpl, calls } = fakeFetch(answers[name]);
      expect(await sendEmail(RICH, { env: { ...ALL, EMAIL_PROVIDERS: name }, fetchImpl })).toMatchObject({ accepted: true, provider: name });
      seen[name] = calls[0];
    }
    const json = name => JSON.parse(seen[name].body);
    expect(json('resend')).toMatchObject({
      html: RICH.html, headers: { Importance: 'high' },
      attachments: [{ filename: 'logo.png', content_type: 'image/png', content_id: 'logo' }, { filename: 'terms.pdf' }],
      tags: [{ name: 'product', value: 'reviewnudge' }, { name: 'tenant', value: 'acme_co' }],
    });
    expect(json('sendgrid').content).toEqual([{ type: 'text/plain', value: MAIL.text }, { type: 'text/html', value: RICH.html }]);
    expect(json('sendgrid').attachments[0]).toMatchObject({ disposition: 'inline', content_id: 'logo', type: 'image/png' });
    expect(json('sendgrid').attachments[1]).toMatchObject({ disposition: 'attachment' });
    expect(json('sendgrid').categories).toEqual(['reviewnudge', 'acme co']);
    // Mailgun: multipart, with the inline image named by its cid.
    const form = seen.mailgun.body;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('html')).toBe(RICH.html);
    expect(form.get('h:Importance')).toBe('high');
    expect(form.getAll('o:tag')).toEqual(['reviewnudge', 'acme co']);
    expect(form.get('inline').name).toBe('logo');
    expect(form.get('attachment').name).toBe('terms.pdf');
    expect(seen.mailgun.init.headers['Content-Type']).toBeUndefined();
    expect(json('smtp2go')).toMatchObject({ html_body: RICH.html, inlines: [{ filename: 'logo', mimetype: 'image/png' }], attachments: [{ filename: 'terms.pdf' }], custom_headers: [{ header: 'Importance', value: 'high' }] });
    expect(json('sparkpost').content).toMatchObject({ html: RICH.html, headers: { Importance: 'high' }, inline_images: [{ name: 'logo' }], attachments: [{ name: 'terms.pdf' }] });
    expect(json('mailjet').Messages[0]).toMatchObject({ HTMLPart: RICH.html, Headers: { Importance: 'high' }, InlinedAttachments: [{ ContentID: 'logo' }], Attachments: [{ Filename: 'terms.pdf' }] });
    expect(json('brevo')).toMatchObject({ htmlContent: RICH.html, attachment: [{ name: 'logo.png' }, { name: 'terms.pdf' }], tags: ['reviewnudge', 'acme co'] });
  });
});

