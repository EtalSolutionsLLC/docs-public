// The sanctions Worker refuses visitors in sanctioned countries and in sanctioned regions (which
// Cloudflare's firewall rules can't match below the Business plan), passes everyone else to the
// origin untouched, and fails closed: no list, or an error while checking, means refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { sanctioned } from '../share/cloudflare/sanctions-worker.js';

const env = { SANCTIONED_COUNTRIES: 'CU,IR,KP,SY', SANCTIONED_REGIONS: 'UA-43,UA-40,UA-14,UA-09' };

test('sanctioned countries and regions are refused; the rest of their countries and the world are not', () => {
  for (const country of ['CU', 'IR', 'KP', 'SY']) assert.equal(sanctioned({ country }, env), true, country);
  for (const regionCode of ['43', '40', '14', '09']) assert.equal(sanctioned({ country: 'UA', regionCode }, env), true, `UA-${regionCode}`);
  assert.equal(sanctioned({ country: 'UA', regionCode: '30' }, env), false, 'Kyiv');
  assert.equal(sanctioned({ country: 'US', regionCode: 'CA' }, env), false);
  assert.equal(sanctioned({ country: 'RU', regionCode: '43' }, env), false, 'a region code means nothing in another country');
  assert.equal(sanctioned({ country: 'ir' }, { SANCTIONED_COUNTRIES: ' ir , cu ' }), true, 'codes are trimmed and case-insensitive');
});

test('with no list configured every request is refused', () => {
  assert.equal(sanctioned({ country: 'US' }, {}), true);
  assert.equal(sanctioned({ country: 'US' }, { SANCTIONED_COUNTRIES: '', SANCTIONED_REGIONS: ' , ' }), true);
});

test('a sanctioned visitor gets 451 and never reaches the origin; anyone else is passed through as sent', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async request => { sent.push(request); return new Response('origin'); };
  try {
    const refused = await worker.fetch({ cf: { country: 'UA', regionCode: '43' }, url: 'https://cowpie.bsttm.com/' }, env);
    assert.equal(refused.status, 451);
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    assert.equal(sent.length, 0, 'the origin never sees it');
    const request = { cf: { country: 'US' }, url: 'https://cowpie.bsttm.com/' };
    const passed = await worker.fetch(request, env);
    assert.equal(await passed.text(), 'origin');
    assert.equal(sent[0], request, 'the same request goes to the origin');
    const broken = await worker.fetch({ get cf() { throw new Error('no location'); } }, env);
    assert.equal(broken.status, 451, 'an error while checking refuses the request');
  } finally {
    globalThis.fetch = realFetch;
  }
});
