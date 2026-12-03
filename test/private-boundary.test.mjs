import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import proxy from '../proxy.js';
import household from '../api/catmonitor.mjs';
import control from '../api/control.mjs';
import legacyFeeder from '../api/check.mjs';
import legacyLitter from '../api/airpet.mjs';

const origin = 'https://cats.example.test';
const secret = Buffer.alloc(32, 72);
const settings = {
  CATMONITOR_GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  CATMONITOR_ALLOWED_EMAILS: 'catmonitor.owner.test@gmail.com',
  CATMONITOR_SESSION_SECRET: secret.toString('base64url'),
  CATMONITOR_AUTH_ORIGIN: origin,
};
const response = () => ({ headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; } });

test('deployed handlers deny anonymous and forged callers before returning household data or device access', async () => {
  const prior = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try {
    for (const [path, handler] of [['/api/catmonitor', household], ['/api/control', control], ['/api/check', legacyFeeder], ['/api/airpet', legacyLitter]]) {
      for (const method of ['GET', 'POST']) {
        for (const cookie of ['', '__Host-catmonitor_session=forged']) {
          const out = response();
          await handler({ method, url: `${path}?view=alerts&refresh=1`, headers: { host: 'cats.example.test', origin, cookie, 'content-type': 'application/json', 'x-catmonitor-action': '1', 'x-pet-action': '1' }, body: {} }, out);
          assert.equal(out.statusCode, 401, `${method} ${path}`);
          assert.equal(out.body.error.code, 'AUTH_REQUIRED');
          assert.deepEqual(Object.keys(out.body).sort(), ['error', 'ok']);
          assert.match(out.headers['Cache-Control'], /private, no-store/);
        }
      }
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test('whole-site middleware guards static files, alternate names, all APIs and noncanonical hosts', async () => {
  const prior = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try {
    for (const path of ['/', '/index.html', '/catmonitor.js', '/session.js', '/research.html', '/dev/viewport.html']) {
      const out = await proxy(new Request(origin + path));
      assert.equal(out.status, 303, path);
      assert.equal(out.headers.get('location'), origin + '/login.html');
      assert.match(out.headers.get('cache-control'), /no-store/);
    }
    assert.equal((await proxy(new Request(origin + '/lib/access.mjs'))).status, 404);
    for (const path of ['/api/catmonitor', '/api/control', '/api/check', '/api/airpet', '/api/monitor']) {
      const out = await proxy(new Request(origin + path));
      assert.equal(out.status, 401, path);
      assert.equal((await out.json()).error.code, 'AUTH_REQUIRED');
    }
    for (const path of ['/login.html', '/login.js', '/login.css', '/api/auth', '/assets/catmonitor-icon.svg']) {
      assert.equal((await proxy(new Request(origin + path))).headers.get('x-middleware-next'), '1', path);
    }
    const loginHeaders = (await proxy(new Request(origin + '/login.html'))).headers;
    assert.match(loginHeaders.get('content-security-policy'), /script-src 'self' https:\/\/accounts.google.com\/gsi\/client/);
    assert.equal(loginHeaders.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
    assert.equal((await proxy(new Request('https://alias.example.test/'))).status, 403);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ kind: 'session', email: settings.CATMONITOR_ALLOWED_EMAILS, csrf: Buffer.alloc(32, 83).toString('base64url') })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer(origin).setAudience(origin).setSubject('test-subject').setIssuedAt(now).setExpirationTime(now + 3600).sign(secret);
    const cookie = '__Host-catmonitor_session=' + token;
    assert.equal((await proxy(new Request(origin + '/', { headers: { Cookie: cookie } }))).headers.get('x-middleware-next'), '1');
    process.env.CATMONITOR_ALLOWED_EMAILS = 'different.owner.test@gmail.com';
    assert.equal((await proxy(new Request(origin + '/api/catmonitor', { headers: { Cookie: cookie } }))).status, 401);
    delete process.env.CATMONITOR_SESSION_SECRET;
    assert.equal((await proxy(new Request(origin + '/api/catmonitor'))).status, 503);
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});
