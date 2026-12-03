import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT } from 'jose';
import { CHALLENGE_SECONDS, SESSION_SECONDS, SESSION_COOKIE, createAccess, withSession } from '../lib/access.mjs';
import proxy from '../proxy.js';

const keys = await generateKeyPair('RS256');
const origin = 'https://cats.example.test';
const clientId = 'test-client.apps.googleusercontent.com';
const email = 'owner@example.test';
// The deployment accepts only Gmail identities; these are fictional test data.
const permittedEmail = 'catmonitor.owner.test@gmail.com';
const nowMs = Date.parse('2026-10-01T12:00:00Z');
const envOf = () => ({
  CATMONITOR_GOOGLE_CLIENT_ID: clientId,
  CATMONITOR_ALLOWED_EMAILS: permittedEmail,
  CATMONITOR_SESSION_SECRET: Buffer.alloc(32, 91).toString('base64url'),
  CATMONITOR_AUTH_ORIGIN: origin,
});
const req = (cookie = '', extra = {}) => ({ method: 'GET', url: '/api/catmonitor', headers: { host: 'cats.example.test', cookie }, ...extra });
const post = (cookie = '', action = 'login', extra = {}) => req(cookie, {
  method: 'POST', url: '/api/auth', headers: { host: 'cats.example.test', cookie, origin, 'x-catmonitor-action': action, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...extra },
});
const cookiePair = value => value.split(';')[0];
function response() { return { headers: {}, statusCode: 200, setHeader(key, value) { this.headers[key] = value; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; }

async function credential(nonce, changes = {}, signingKey = keys.privateKey) {
  const payload = { email: permittedEmail, email_verified: true, nonce, name: 'Test Owner', ...changes };
  return new SignJWT(payload).setProtectedHeader({ alg: 'RS256' }).setSubject('test-google-subject')
    .setIssuer(changes.iss || 'https://accounts.google.com').setAudience(changes.aud || clientId)
    .setIssuedAt(Math.floor(nowMs / 1000)).setExpirationTime(Math.floor(nowMs / 1000) + 3600).sign(signingKey);
}

async function signedIn({ env = envOf(), now = () => nowMs } = {}) {
  const guard = createAccess({ env, now, googleKeySet: keys.publicKey });
  const challenge = await guard.challenge(req());
  const token = await credential(challenge.nonce);
  const result = await guard.login(post(cookiePair(challenge.cookie)), { credential: token, csrfToken: challenge.csrfToken });
  return { guard, challenge, token, result, cookie: cookiePair(result.cookies[0]) };
}

test('a verified allowlisted Google identity receives a browser-bound private session', async () => {
  const { guard, result, cookie } = await signedIn();
  assert.deepEqual(result.user, { email: permittedEmail, name: 'Test Owner' });
  assert.match(result.cookies[0], /^__Host-catmonitor_session=/);
  assert.match(result.cookies[0], /Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/);
  assert.match(result.cookies[1], /__Host-catmonitor_challenge=;.*Max-Age=0$/);
  assert.deepEqual(await guard.requireSession(req(cookie)), result.user);
  const webRequest = new Request(`${origin}/api/catmonitor`, { headers: { Cookie: cookie } });
  assert.deepEqual(await guard.requireSession(webRequest), result.user);
});

test('Google issuer, audience, authorized party, signature, verified email and allowlist are all enforced', async () => {
  const guard = createAccess({ env: envOf(), now: () => nowMs, googleKeySet: keys.publicKey });
  const challenge = await guard.challenge(req());
  const foreign = await generateKeyPair('RS256');
  const cases = [
    { iss: 'https://attacker.example.test' },
    { aud: 'another-client.apps.googleusercontent.com' },
    { azp: 'another-client.apps.googleusercontent.com' },
    { email_verified: false },
    { email_verified: 'true' },
    { email: 'not-permitted.test@gmail.com' },
    { email },
    { nonce: 'wrong-nonce' },
  ];
  for (const changes of cases) {
    const token = await credential(challenge.nonce, changes);
    await assert.rejects(guard.login(post(cookiePair(challenge.cookie)), { credential: token, csrfToken: challenge.csrfToken }), error => error.code === 'AUTH_DENIED');
  }
  const forged = await credential(challenge.nonce, {}, foreign.privateKey);
  await assert.rejects(guard.login(post(cookiePair(challenge.cookie)), { credential: forged, csrfToken: challenge.csrfToken }), error => error.code === 'AUTH_DENIED');
});

test('a Google token from a different browser challenge cannot establish a session', async () => {
  const guard = createAccess({ env: envOf(), now: () => nowMs, googleKeySet: keys.publicKey });
  const first = await guard.challenge(req()), second = await guard.challenge(req());
  const token = await credential(first.nonce);
  await assert.rejects(guard.login(post(cookiePair(second.cookie)), { credential: token, csrfToken: second.csrfToken }), error => error.code === 'AUTH_DENIED');
  await assert.rejects(guard.login(post(), { credential: token, csrfToken: first.csrfToken }), error => error.code === 'AUTH_LOGIN_INVALID');
  await assert.rejects(guard.login(post(cookiePair(first.cookie)), { credential: token, csrfToken: second.csrfToken }), error => error.code === 'AUTH_LOGIN_INVALID');
});

test('expired challenge and expired session are rejected at their boundaries', async () => {
  let time = nowMs;
  const { guard, challenge, token, cookie } = await signedIn({ now: () => time });
  time += CHALLENGE_SECONDS * 1000;
  await assert.rejects(guard.login(post(cookiePair(challenge.cookie)), { credential: token, csrfToken: challenge.csrfToken }), error => error.code === 'AUTH_LOGIN_INVALID');
  time = nowMs + SESSION_SECONDS * 1000;
  assert.equal(await guard.session(req(cookie)), null);
  await assert.rejects(guard.requireSession(req(cookie)), error => error.code === 'AUTH_REQUIRED');
});

test('tampered or unsigned sessions and spoofed identity headers cannot open the household data', async () => {
  const { guard, cookie } = await signedIn();
  const token = cookie.slice(SESSION_COOKIE.length + 1), parts = token.split('.');
  const changed = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  changed.email = 'intruder.test@gmail.com';
  const tampered = `${parts[0]}.${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${parts[2]}`;
  const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${parts[1]}.`;
  for (const invalid of [tampered, unsigned, 'broken']) assert.equal(await guard.session(req(`${SESSION_COOKIE}=${invalid}`)), null);
  assert.equal(await guard.session(req('', { headers: { host: 'cats.example.test', 'cf-access-authenticated-user-email': permittedEmail, 'x-user-email': permittedEmail } })), null);
  assert.equal(await guard.session(req(`${cookie}; ${cookie}`)), null, 'duplicate session cookies are not accepted');
});

test('removing an account from the current allowlist revokes its existing session', async () => {
  const env = envOf(); const { guard, cookie } = await signedIn({ env });
  env.CATMONITOR_ALLOWED_EMAILS = 'different.owner.test@gmail.com';
  assert.equal(await guard.session(req(cookie)), null);
});

test('session and login requests are bound to the configured origin', async () => {
  const { guard, cookie, challenge, token } = await signedIn();
  await assert.rejects(guard.requireSession(req(cookie, { headers: { host: 'alias.example.test', cookie } })), error => error.code === 'AUTH_ORIGIN_MISMATCH');
  await assert.rejects(guard.requireSession(new Request('https://alias.example.test/api/catmonitor', { headers: { Cookie: cookie } })), error => error.code === 'AUTH_ORIGIN_MISMATCH');
  for (const extra of [{ origin: 'https://other.example.test' }, { 'sec-fetch-site': 'cross-site' }, { 'x-catmonitor-action': '' }]) {
    await assert.rejects(guard.login(post(cookiePair(challenge.cookie), 'login', extra), { credential: token, csrfToken: challenge.csrfToken }), error => error.code === 'AUTH_ORIGIN_MISMATCH');
  }
});

test('logout needs the active session CSRF value and clears both HttpOnly cookies', async () => {
  const { guard, cookie, result, challenge } = await signedIn();
  await assert.rejects(guard.logout(post(cookie, 'logout'), { csrfToken: challenge.csrfToken }), error => error.code === 'AUTH_LOGIN_INVALID');
  const signedOut = await guard.logout(post(cookie, 'logout'), { csrfToken: result.csrfToken });
  assert.equal(signedOut.cookies.length, 2);
  for (const value of signedOut.cookies) assert.match(value, /HttpOnly; Secure;.*Max-Age=0$/);
});

test('missing or invalid configuration keeps access closed', async () => {
  for (const variable of ['CATMONITOR_GOOGLE_CLIENT_ID', 'CATMONITOR_ALLOWED_EMAILS', 'CATMONITOR_SESSION_SECRET', 'CATMONITOR_AUTH_ORIGIN']) {
    const env = envOf(); delete env[variable];
    const guard = createAccess({ env, now: () => nowMs, googleKeySet: keys.publicKey });
    await assert.rejects(guard.requireSession(req()), error => error.code === 'AUTH_NOT_CONFIGURED');
  }
  for (const patch of [{ CATMONITOR_SESSION_SECRET: 'weak' }, { CATMONITOR_AUTH_ORIGIN: 'http://cats.example.test' }, { CATMONITOR_ALLOWED_EMAILS: '*' }]) {
    const guard = createAccess({ env: { ...envOf(), ...patch }, googleKeySet: keys.publicKey });
    await assert.rejects(guard.challenge(req()), error => error.code === 'AUTH_NOT_CONFIGURED');
  }
});

test('API wrapper denies before invoking a protected service and exposes no personal data', async () => {
  let called = 0;
  const guard = createAccess({ env: envOf(), now: () => nowMs, googleKeySet: keys.publicKey });
  const protectedHandler = withSession(async (_req, res) => { called++; return res.json({ private: 'household data' }); }, { access: guard });
  const deniedResponse = response();
  await protectedHandler(req(), deniedResponse);
  assert.equal(deniedResponse.statusCode, 401); assert.equal(called, 0);
  assert.equal(deniedResponse.body.private, undefined);
  assert.match(deniedResponse.headers['Cache-Control'], /private, no-store/);
  const signed = await signedIn(); const allowedResponse = response();
  await protectedHandler(req(signed.cookie), allowedResponse);
  assert.equal(allowedResponse.statusCode, 200); assert.equal(called, 1);
});

test('site proxy never serves server source modules or deployment metadata', async () => {
  for (const path of ['/lib/access.mjs', '/api/auth.mjs', '/lib%2Faccess.mjs', '/test/access.test.mjs', '/node_modules/jose/package.json', '/package.json', '/package-lock.json', '/vercel.json', '/proxy.js', '/.env.local']) {
    const result = await proxy(new Request(`${origin}${path}`));
    assert.equal(result.status, 404, path);
    assert.equal(await result.text(), 'Not found.');
    assert.match(result.headers.get('cache-control'), /private, no-store/);
  }
});
