import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT } from 'jose';
import { createAccess, SESSION_COOKIE, withSession } from '../lib/access.mjs';
import { createHandler } from '../api/auth.mjs';

const keys = await generateKeyPair('RS256');
const origin = 'https://cats.example.test';
const issuer = 'https://catmonitor-test.cloudflareaccess.com';
const audience = 'fixture_application_audience_123456';
const email = 'catmonitor.owner.test@gmail.com';
const now = Date.parse('2026-10-01T12:00:00Z');
const seconds = now / 1000;
const envOf = () => ({
  CATMONITOR_AUTH_PROVIDER: 'cloudflare', CATMONITOR_AUTH_ORIGIN: origin,
  CATMONITOR_CF_TEAM_DOMAIN: 'catmonitor-test.cloudflareaccess.com', CATMONITOR_CF_AUDIENCE: audience,
  CATMONITOR_ALLOWED_EMAILS: email, CATMONITOR_SESSION_SECRET: Buffer.alloc(32, 87).toString('base64url'),
});
const request = (token, extra = {}) => ({ method: 'GET', url: '/api/auth?action=session', headers: { host: 'cats.example.test', ...(token ? { 'cf-access-jwt-assertion': token } : {}), ...extra } });
const response = () => ({ statusCode: 200, headers: {}, setHeader(key, value) { this.headers[key] = value; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const sign = (changes = {}, key = keys.privateKey) => new SignJWT({ iss: issuer, aud: [audience], sub: 'fixture-access-user', type: 'app', email, iat: seconds, nbf: seconds - 1, exp: seconds + 3600, ...changes }).setProtectedHeader({ alg: 'RS256' }).sign(key);
const guardFor = (env = envOf()) => createAccess({ env, now: () => now, cloudflareKeySet: keys.publicKey });

test('Cloudflare session verifies identity without a Google client or application cookie', async () => {
  const guard = guardFor(); const token = await sign(); const req = request(token);
  const first = await guard.session(req), second = await guard.session(req);
  assert.equal(first.provider, 'cloudflare'); assert.deepEqual(first.user, { email });
  assert.equal(first.expiresAt, new Date(now + 3600_000).toISOString());
  assert.match(first.csrfToken, /^[A-Za-z0-9_-]{43}$/); assert.equal(first.csrfToken, second.csrfToken);
  const out = response(); await createHandler({ access: guard })(req, out);
  assert.equal(out.statusCode, 200); assert.equal(out.body.authenticated, true); assert.equal(out.headers['Set-Cookie'], undefined);
  const web = new Request(`${origin}/api/catmonitor`, { headers: { 'Cf-Access-Jwt-Assertion': token } });
  assert.deepEqual(await guard.requireSession(web), { email });
});

test('Cloudflare rejects invalid assertions, forged email headers, stale accounts and app-cookie fallback', async () => {
  const env = envOf(), guard = guardFor(env), foreign = await generateKeyPair('RS256');
  const cases = [{ iss: 'https://foreign.cloudflareaccess.com' }, { aud: ['different_application_12345'] }, { aud: [audience, 'extra'] }, { exp: seconds - 1 }, { nbf: seconds + 60 }, { nbf: undefined }, { email: 'intruder.test@gmail.com' }, { sub: '' }, { exp: seconds + 13 * 3600 }];
  for (const changes of cases) assert.equal(await guard.session(request(await sign(changes))), null);
  assert.equal(await guard.session(request(await sign({}, foreign.privateKey))), null);
  assert.equal(await guard.session(request(null, { 'cf-access-authenticated-user-email': email, cookie: `${SESSION_COOKIE}=previous.application.session` })), null);
  let invoked = 0; const protectedHandler = withSession(async () => { invoked++; }, { access: guard });
  const out = response(); await protectedHandler(request(null), out);
  assert.equal(out.statusCode, 401); assert.equal(out.body.provider, 'cloudflare'); assert.equal(out.body.loginUrl, '/'); assert.equal(invoked, 0);
  const valid = await sign(); env.CATMONITOR_ALLOWED_EMAILS = 'different.owner.test@gmail.com';
  assert.equal(await guard.session(request(valid)), null);
  const misconfigured = envOf(); delete misconfigured.CATMONITOR_CF_AUDIENCE;
  await assert.rejects(guardFor(misconfigured).session(request(valid)), error => error.code === 'AUTH_NOT_CONFIGURED');
});

test('Cloudflare auth route supplies login hint and logout requires same-origin session CSRF', async () => {
  const guard = guardFor(), handler = createHandler({ access: guard });
  const unauthenticated = response(); await handler(request(null), unauthenticated);
  assert.equal(unauthenticated.statusCode, 401); assert.equal(unauthenticated.body.provider, 'cloudflare');
  assert.equal(unauthenticated.body.loginUrl, '/'); assert.equal(unauthenticated.body.user, undefined);
  const token = await sign(), session = await guard.session(request(token));
  const req = { ...request(token, { origin, 'x-catmonitor-action': 'logout', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }), method: 'POST', body: { action: 'logout', csrfToken: session.csrfToken } };
  const out = response(); await handler(req, out);
  assert.equal(out.statusCode, 200); assert.equal(out.body.redirectTo, '/cdn-cgi/access/logout');
  const badCsrf = response(); await handler({ ...req, body: { ...req.body, csrfToken: 'A'.repeat(43) } }, badCsrf);
  assert.equal(badCsrf.statusCode, 403);
  const crossOrigin = response(); await handler({ ...req, headers: { ...req.headers, origin: 'https://other.example.test' } }, crossOrigin);
  assert.equal(crossOrigin.statusCode, 403);
  const login = response(); await handler({ ...req, headers: { ...req.headers, 'x-catmonitor-action': 'login' }, body: { action: 'login', credential: 'not-used', csrfToken: session.csrfToken } }, login);
  assert.equal(login.statusCode, 403); assert.equal(login.body.error.code, 'AUTH_PROVIDER_DISABLED');
});
