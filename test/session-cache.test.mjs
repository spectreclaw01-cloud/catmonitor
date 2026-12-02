import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSessionCache, SESSION_CACHE_PROJECT_ID } from '../lib/session-cache.mjs';
import { createPetlibroClient } from '../lib/petlibro.mjs';
import { createAirpetClient } from '../lib/airpet.mjs';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const ENV = { PETLIBRO_APP_SN: 'synthetic-app-serial', AIRPET_APP_KEY: 'synthetic-signing-key', AIRPET_APP_ID: 'synthetic-app', AIRPET_PRODUCT_ID: 'synthetic-product', PETLIBRO_EMAIL: 'Synthetic@example.invalid', PETLIBRO_PASSWORD: 'synthetic-password', AIRPET_INSTALLATION_ID: '0123456789abcdef0123456789abcdef' };
const fp = text => createHash('sha256').update(text).digest('hex');
const FINGERPRINT = fp(`${ENV.PETLIBRO_EMAIL}\0${ENV.PETLIBRO_PASSWORD}`);
const DEVICE = { deviceSn: 'SYNTHETIC-SERIAL', name: 'Synthetic', productIdentifier: 'PLAF301' };
function memory() {
  const data = new Map(), writes = [];
  return { data, writes, async get(key) { return structuredClone(data.get(key)); },
    async set(key, value, options) { writes.push({ key, value, options }); data.set(key, structuredClone(value)); },
    async delete(key) { data.delete(key); } };
}
function store(provider, cache, now = () => NOW) { return createSessionCache({ provider, cache, now }); }
const response = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });

test('shared auth state is project/provider/credential scoped, TTL bounded, and strips other fields', async () => {
  const backend = memory(), a = store('petlibro', backend), b = store('petlibro', backend);
  await a.save(FINGERPRINT, { token: 'token-a', expiresAt: NOW + 20_000, issuedAt: NOW, email: ENV.PETLIBRO_EMAIL, password: ENV.PETLIBRO_PASSWORD });
  assert.equal((await b.load(FINGERPRINT)).token, 'token-a');
  assert.equal(await store('airpet', backend).load(FINGERPRINT), null);
  assert.equal(await b.load(fp('different-credentials')), null);
  assert.ok(backend.writes[0].key.includes(SESSION_CACHE_PROJECT_ID));
  assert.ok(backend.writes[0].key.includes(':petlibro:'));
  assert.ok(backend.writes[0].key.includes(FINGERPRINT));
  assert.equal(backend.writes[0].options.ttl, 20);
  assert.ok(!JSON.stringify(backend.writes).includes(ENV.PETLIBRO_EMAIL));
  assert.ok(!JSON.stringify(backend.writes).includes(ENV.PETLIBRO_PASSWORD));
});

test('invalidating failed A cannot erase newer B, and stale cache state cannot replace a newer local token', async () => {
  const backend = memory(), a = store('petlibro', backend), b = store('petlibro', backend);
  await a.save(FINGERPRINT, { token: 'A', expiresAt: NOW + 60_000, issuedAt: NOW });
  await b.save(FINGERPRINT, { token: 'B', expiresAt: NOW + 60_000, issuedAt: NOW + 1 });
  await a.invalidate(FINGERPRINT, 'A');
  assert.equal((await a.load(FINGERPRINT)).token, 'B');
  assert.equal((await store('petlibro', backend).load(FINGERPRINT)).token, 'B');
  const sessionKey = [...backend.data.keys()].find(key => key.endsWith(':session'));
  backend.data.set(sessionKey, { token: 'older', expiresAt: NOW + 60_000, issuedAt: NOW - 1 });
  assert.equal((await b.load(FINGERPRINT)).token, 'B');
});

test('cache failures and hangs fall back to local memory without exposing or retrying credentials', async () => {
  let broken = false;
  const backend = { async get() { if (broken) return new Promise(() => {}); return null; }, async set() { if (broken) throw new Error('Unavailable'); } };
  const cache = createSessionCache({ provider: 'petlibro', cache: backend, now: () => NOW, timeoutMs: 5 });
  await cache.save(FINGERPRINT, { token: 'local', expiresAt: NOW + 10_000 });
  broken = true;
  assert.equal((await cache.load(FINGERPRINT)).token, 'local');
  await cache.invalidate(FINGERPRINT, 'local');
  assert.equal(await cache.load(FINGERPRINT), null);
});

test('independent PETLIBRO clients share one login and use a newer token after a read rejection', async () => {
  const backend = memory(); let logins = 0, expected = 'A', publishNewer = false;
  const calls = [];
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname; calls.push({ path, token: options.headers.token });
    if (path.endsWith('/auth/login')) { logins++; return response(200, { code: 0, data: { token: expected } }); }
    if (publishNewer && options.headers.token === 'A') {
      publishNewer = false; expected = 'B';
      await store('petlibro', backend).save(FINGERPRINT, { token: 'B', expiresAt: NOW + 60_000, issuedAt: NOW + 1 });
      return response(200, { code: 1009, data: null });
    }
    assert.equal(options.headers.token, expected);
    return response(200, { code: 0, data: [DEVICE] });
  };
  const client = () => createPetlibroClient({ env: ENV, now: () => NOW, fetchImpl, sessionCache: store('petlibro', backend) });
  const a = client(), b = client();
  await a.getSummary(); await b.getSummary();
  assert.equal(logins, 1);
  publishNewer = true;
  await a.getControlContext(0);
  assert.equal(logins, 1);
  assert.deepEqual(calls.slice(-2).map(call => call.token), ['A', 'B']);
  await b.getControlContext(0);
  assert.equal(calls.at(-1).token, 'B');
});

test('PETLIBRO performs one recovery login for an expired read, and never replays a rejected write', async () => {
  let logins = 0, reads = 0, writes = 0;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/auth/login')) return response(200, { code: 0, data: { token: `token-${++logins}` } });
    if (path.endsWith('/device/list')) return response(200, ++reads === 1 ? { code: 1009, data: null } : { code: 0, data: [DEVICE] });
    writes++; return response(200, { code: 1009, data: null });
  };
  const client = createPetlibroClient({ env: ENV, now: () => NOW, fetchImpl });
  await client.getSummary(); assert.equal(logins, 2); assert.equal(reads, 2);
  const context = await client.getControlContext(0);
  await assert.rejects(context.write('/device/device/manualFeeding', { deviceSn: DEVICE.deviceSn, grainNum: 1 }), error => error.code === 'AUTH_FAILED');
  assert.equal(writes, 1); assert.equal(logins, 2);
});

test('PETLIBRO refuses a physical dispatch after slow preflight', async () => {
  let clock = NOW, writes = 0;
  const client = createPetlibroClient({ env: ENV, now: () => clock, fetchImpl: async url => {
    if (url.endsWith('/auth/login')) return response(200, { code: 0, data: { token: 'A' } });
    if (url.endsWith('/device/list')) return response(200, { code: 0, data: [DEVICE] });
    writes++; return response(200, { code: 0 });
  } });
  const context = await client.getControlContext(0);
  clock += 35_001;
  await assert.rejects(context.write('/device/device/manualFeeding', {}), error => error.code === 'CONTROL_PREFLIGHT_TIMEOUT');
  assert.equal(writes, 0);
});

test('AIRPET clients share sessions; a read refresh propagates to the first settings and IM attempts', async () => {
  const backend = memory(); let logins = 0, expireRead = false;
  const calls = [];
  const fetcher = async (url, options) => {
    const path = new URL(url).pathname, token = options.headers.authorization;
    calls.push({ path, token, method: options.method });
    if (path.endsWith('/user/login')) return response(200, { token: { token: `A${++logins}` }, user: { userId: 'synthetic-user' } });
    if (expireRead && token === 'A1') { expireRead = false; return response(401, { code: 401 }); }
    return response(200, { code: 0, data: [] });
  };
  const client = () => createAirpetClient({ env: ENV, now: () => NOW, fetcher, sessionCache: store('airpet', backend) });
  const a = client(), b = client(); const old = await a.getSession();
  assert.equal((await b.getSession()).token, old.token); assert.equal(logins, 1);
  expireRead = true;
  assert.equal((await a.request('/catbox-server/web/box/record/new', { token: old.token, method: 'POST', body: {} })).status, 200);
  assert.equal(logins, 2);
  await a.request('/catbox-server/box/config/switch/update', { token: old.token, method: 'PUT', body: {} });
  await b.request('/v1/ubtechinc-im-manager/im/login', { token: old.token, method: 'POST', body: {} });
  assert.ok(calls.slice(-2).every(call => call.token === 'A2'));
  assert.equal(calls.filter(call => call.path.endsWith('/switch/update')).length, 1);
  assert.equal(calls.filter(call => call.path.endsWith('/im/login')).length, 1);
});

test('AIRPET never refreshes/replays writes, IM setup, unknown paths, or 403 reads', async () => {
  for (const [path, method, status] of [
    ['/catbox-server/box/config/switch/update', 'PUT', 401],
    ['/v1/ubtechinc-im-manager/im/login', 'POST', 401],
    ['/unknown/read', 'GET', 401],
    ['/catbox-server/web/cat/info', 'GET', 403],
  ]) {
    let logins = 0, calls = 0;
    const client = createAirpetClient({ env: ENV, now: () => NOW, fetcher: async url => {
      if (url.endsWith('/user/login')) { logins++; return response(200, { token: { token: 'A' } }); }
      calls++; return response(status, { code: status });
    } });
    const auth = await client.getSession();
    assert.equal((await client.request(path, { token: auth.token, method })).status, status);
    assert.equal(logins, 1); assert.equal(calls, 1);
  }
});

test('AIRPET bounded recovery stops after one retry and shares login-failure cooldown across clients', async () => {
  let logins = 0, reads = 0;
  const client = createAirpetClient({ env: ENV, now: () => NOW, fetcher: async url => {
    if (url.endsWith('/user/login')) return response(200, { token: { token: `A${++logins}` } });
    reads++; return response(401, { code: 401 });
  } });
  const auth = await client.getSession();
  assert.equal((await client.request('/catbox-server/web/cat/info', { token: auth.token })).status, 401);
  assert.equal(logins, 2); assert.equal(reads, 2);
  const backend = memory(); let failures = 0;
  const failed = () => createAirpetClient({ env: ENV, now: () => NOW, sessionCache: store('airpet', backend), fetcher: async () => {
    failures++; return response(400, { code: 2342 });
  } });
  assert.equal((await failed().getSession()).authenticated, false);
  assert.equal((await failed().getSession()).authenticated, false);
  assert.equal(failures, 1);
  const paused = createAirpetClient({ env: { ...ENV, AIRPET_AUTH_PAUSED: 'true' }, now: () => NOW, sessionCache: store('airpet', backend), fetcher: async () => { throw new Error('Forbidden'); } });
  assert.equal((await paused.getSession()).paused, true);
});
