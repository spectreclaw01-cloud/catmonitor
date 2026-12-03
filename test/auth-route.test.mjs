import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT } from 'jose';
import { createAccess } from '../lib/access.mjs';
import { createHandler } from '../api/auth.mjs';

const keys = await generateKeyPair('RS256');
const origin = 'https://cats.example.test';
const clientId = 'test-client.apps.googleusercontent.com';
const now = Date.parse('2026-10-01T12:00:00Z');
const envOf = () => ({ CATMONITOR_GOOGLE_CLIENT_ID: clientId, CATMONITOR_ALLOWED_EMAILS: 'catmonitor.owner.test@gmail.com', CATMONITOR_SESSION_SECRET: Buffer.alloc(32, 86).toString('base64url'), CATMONITOR_AUTH_ORIGIN: origin });
const response = () => ({ statusCode: 200, headers: {}, setHeader(key, value) { this.headers[key] = value; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const request = (changes = {}) => ({ method: 'GET', url: '/api/auth', headers: { host: 'cats.example.test' }, ...changes });
const setup = (env = envOf()) => createHandler({ access: createAccess({ env, now: () => now, googleKeySet: keys.publicKey }) });

test('auth route completes Google login, minimal session read and same-origin logout', async () => {
  const handler = setup(); const init = response(); await handler(request(), init);
  assert.equal(init.statusCode, 200); assert.equal(init.body.authenticated, false);
  assert.equal(init.body.googleClientId, clientId); assert.equal(init.body.user, undefined);
  assert.match(init.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict/);
  const credential = await new SignJWT({ email: 'catmonitor.owner.test@gmail.com', email_verified: true, nonce: init.body.nonce, name: 'Test Owner' })
    .setProtectedHeader({ alg: 'RS256' }).setSubject('test-google-subject').setIssuer('https://accounts.google.com')
    .setAudience(clientId).setIssuedAt(now / 1000).setExpirationTime(now / 1000 + 3600).sign(keys.privateKey);
  const headers = { host: 'cats.example.test', origin, 'content-type': 'application/json', 'x-catmonitor-action': 'login', cookie: init.headers['Set-Cookie'].split(';')[0] };
  const login = response(); await handler(request({ method: 'POST', headers, body: { action: 'login', credential, csrfToken: init.body.csrfToken } }), login);
  assert.equal(login.statusCode, 200); assert.equal(login.body.authenticated, true);
  const sessionCookie = login.headers['Set-Cookie'][0].split(';')[0];
  const session = response(); await handler(request({ headers: { host: 'cats.example.test', cookie: sessionCookie } }), session);
  assert.equal(session.body.authenticated, true);
  assert.equal(session.body.expiresAt, new Date(now + 12 * 60 * 60 * 1000).toISOString());
  assert.deepEqual(Object.keys(session.body.user).sort(), ['email', 'name']);
  assert.equal(session.body.credential, undefined); assert.equal(session.body.googleClientId, undefined); assert.equal(session.body.nonce, undefined);
  assert.match(session.headers['Cache-Control'], /private, no-store/);
  const logout = response(); await handler(request({ method: 'POST', headers: { ...headers, cookie: sessionCookie, 'x-catmonitor-action': 'logout' }, body: { action: 'logout', csrfToken: session.body.csrfToken } }), logout);
  assert.equal(logout.statusCode, 200); assert.equal(logout.body.authenticated, false);
  assert.equal(logout.headers['Set-Cookie'].length, 2);
  for (const value of logout.headers['Set-Cookie']) assert.match(value, /Max-Age=0/);
});

test('auth errors and malformed requests never expose configured identities or credentials', async () => {
  const handler = setup();
  const sessionOnly = response(); await handler(request({ url: '/api/auth?action=session' }), sessionOnly);
  assert.deepEqual(sessionOnly.body, { ok: true, configured: true, authenticated: false });
  assert.equal(sessionOnly.headers['Set-Cookie'], undefined);
  for (const body of [null, [], { action: 'login', returnTo: 'https://evil.example.test' }, '{broken', { action: 'unknown' }]) {
    const out = response(); await handler(request({ method: 'POST', headers: { host: 'cats.example.test', origin, 'content-type': 'application/json', 'x-catmonitor-action': 'login' }, body }), out);
    assert.equal(out.statusCode, 400); assert.equal(out.body.user, undefined);
    assert.ok(!JSON.stringify(out.body).includes('catmonitor.owner.test@gmail.com'));
  }
  const badType = response(); await handler(request({ method: 'POST', headers: { host: 'cats.example.test', 'content-type': 'text/plain' }, body: '{}' }), badType);
  assert.equal(badType.statusCode, 415);
  const badMethod = response(); await handler(request({ method: 'DELETE' }), badMethod);
  assert.equal(badMethod.statusCode, 405); assert.equal(badMethod.headers.Allow, 'GET, POST');
  const absentConfig = response(); await setup({})(request(), absentConfig);
  assert.equal(absentConfig.statusCode, 503); assert.equal(absentConfig.body.configured, false);
});
