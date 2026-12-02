import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticate, safeObject, getSession, request, configurationSummary, signature } from '../lib/airpet.mjs';

// This file contains synthetic protocol values only; the test runner isolates files.
process.env.AIRPET_APP_KEY = 'synthetic-signing-key';
process.env.AIRPET_APP_ID = 'synthetic-app';
process.env.AIRPET_PRODUCT_ID = 'synthetic-product';

const loginHeaders = ['content-type', 'user-agent', 'x-ubt-appid', 'x-ubt-deviceid', 'x-ubt-sign', 'accept-encoding'];

test('AIR PET numeric email login accepts bare token response and matches observed signature format', async () => {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    return { status: 200, json: async () => ({ token: { token: 'test-token' }, user: { countryCode: 'US' } }) };
  };
  const result = await authenticate({ email: 'test@example.invalid', password: 'not-real', fetcher });
  assert.equal(result.authenticated, true);
  assert.deepEqual(requests.map(r => JSON.parse(r.options.body).accountType), [1]);
  assert.ok(requests.every(r => r.url === 'https://apis.airrobo-home.com/user-service-rest/v2/user/login'));
  assert.ok(requests.every(r => r.options.redirect === 'error'));
  assert.ok(requests.every(r => !r.options.headers.authorization));
  assert.deepEqual(Object.keys(requests[0].options.headers).sort(), [...loginHeaders].sort());
  assert.equal(requests[0].options.headers['content-type'], 'application/json; charset=UTF-8');
  assert.equal(requests[0].options.headers['accept-encoding'], 'gzip');
  assert.match(requests[0].options.headers['x-ubt-sign'], /^[a-f0-9]{32} \d{13} [a-f0-9]{10} v2$/);
  assert.match(JSON.parse(requests[0].options.body).password, /^[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(result.attempts).includes('not-real'));
  assert.ok(!JSON.stringify(result.attempts).includes('test-token'));
});

test('configured installation ID is reused in headers and signing without being exposed in configuration', async () => {
  const oldId = process.env.AIRPET_INSTALLATION_ID;
  const configuredId = '0123456789abcdef0123456789abcdef';
  process.env.AIRPET_INSTALLATION_ID = configuredId;
  try {
    for (let i = 0; i < 2; i++) {
      await authenticate({ email: 'test@example.invalid', password: 'not-real', fetcher: async (_url, options) => {
        const headers = options.headers;
        assert.equal(headers['x-ubt-deviceid'], configuredId);
        const [, stamp, nonce] = headers['x-ubt-sign'].split(' ');
        assert.equal(headers['x-ubt-sign'], signature(stamp, nonce, configuredId));
        return { status: 400, json: async () => ({ code: 2004 }) };
      } });
    }
    const summary = configurationSummary();
    assert.equal(summary.installationIdPersisted, true);
    assert.equal(Object.hasOwn(summary, 'installationId'), false);
    process.env.AIRPET_INSTALLATION_ID = 'invalid-id';
    let called = false;
    await assert.rejects(authenticate({ email: 'test@example.invalid', password: 'not-real', fetcher: async () => { called = true; } }),
      /AIRPET_INSTALLATION_ID must contain exactly 32 hexadecimal characters/);
    assert.equal(called, false);
  } finally {
    if (oldId === undefined) delete process.env.AIRPET_INSTALLATION_ID;
    else process.env.AIRPET_INSTALLATION_ID = oldId;
  }
});

test('authenticated requests add the reference authorization, product, and language headers', async () => {
  const token = 'synthetic%2Btoken%2Fvalue';
  await request('/catbox-server/web/cat/info', { token, fetcher: async (_url, options) => {
    assert.deepEqual(Object.keys(options.headers).sort(), [...loginHeaders, 'authorization', 'product', 'x-ubt-language'].sort());
    assert.equal(options.headers.authorization, token);
    assert.equal(options.headers.product, 'synthetic-product');
    assert.equal(options.headers['x-ubt-language'], 'en');
    return { status: 200, json: async () => ({ code: 0, data: [] }) };
  } });
});

test('each explicit login makes only one attempt, including account and credential failures', async () => {
  for (const [status, code] of [[400, 2004], [400, 1009], [400, 2002], [400, 2006], [400, 2014], [400, 2342], [401, 2004], [403, 2004], [429, 429]]) {
    let count = 0;
    const result = await authenticate({ email: 'test@example.invalid', password: 'not-real',
      fetcher: async () => { count++; return { status, json: async () => ({ code }) }; } });
    assert.equal(result.authenticated, false);
    assert.equal(count, 1);
  }
});

test('diagnostic sanitizer removes credentials and masks identifiers recursively', () => {
  assert.deepEqual(safeObject({ token: 'secret', email: 'private', devices: [{ serialNumber: '123456789', name: 'box' }] }),
    { devices: [{ serialNumber: '…56789', name: 'box' }] });
});

test('persistent authentication pause prevents any vendor call, even after a cold start', async () => {
  const oldPause = process.env.AIRPET_AUTH_PAUSED;
  const oldFetch = globalThis.fetch;
  let called = false;
  process.env.AIRPET_AUTH_PAUSED = 'true';
  globalThis.fetch = async () => { called = true; throw new Error('Must not call vendor'); };
  try {
    const result = await getSession();
    assert.equal(result.paused, true);
    assert.equal(result.authenticated, false);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldPause === undefined) delete process.env.AIRPET_AUTH_PAUSED;
    else process.env.AIRPET_AUTH_PAUSED = oldPause;
  }
});
