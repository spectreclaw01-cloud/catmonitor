import { SignJWT, createRemoteJWKSet, jwtVerify } from 'jose';

export const SESSION_COOKIE = '__Host-catmonitor_session';
export const CHALLENGE_COOKIE = '__Host-catmonitor_challenge';
export const SESSION_SECONDS = 12 * 60 * 60;
export const CHALLENGE_SECONDS = 10 * 60;
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5000, cooldownDuration: 30_000,
});
const cloudflareKeySets = new Map();
const TOKEN_VALUE = /^[A-Za-z0-9_-]{43}$/;
const emailOf = value => typeof value === 'string' ? value.trim().toLowerCase() : '';

export class AccessError extends Error {
  constructor(code, message, status = 401) {
    super(message); this.name = 'AccessError'; this.code = code; this.status = status;
  }
}

const notConfigured = () => new AccessError('AUTH_NOT_CONFIGURED', 'Private sign-in is not configured yet. Access remains locked.', 503);
const required = provider => {
  const error = new AccessError('AUTH_REQUIRED', 'Sign in to CatMonitor to continue.', 401);
  if (provider === 'cloudflare') error.provider = 'cloudflare';
  return error;
};
const denied = () => new AccessError('AUTH_DENIED', 'This Google account is not permitted to open CatMonitor.', 403);
const invalidLogin = () => new AccessError('AUTH_LOGIN_INVALID', 'This sign-in attempt expired or could not be verified. Reload the sign-in page and try again.', 403);

export function requestHeader(req, name) {
  const headers = req?.headers;
  if (typeof headers?.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers || {}).find(item => item.toLowerCase() === name.toLowerCase());
  const value = key ? headers[key] : undefined;
  return typeof value === 'string' ? value : '';
}

function cookieValue(req, name) {
  const header = requestHeader(req, 'cookie');
  if (header.length > 24_000) return null;
  const matches = header.split(';').map(item => item.trim()).filter(item => item.startsWith(`${name}=`));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length + 1);
  return value && value.length <= 16_000 ? value : null;
}

function randomToken() {
  const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function secretBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43,256}$/.test(value)) throw notConfigured();
  try {
    const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
    const bytes = Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')), character => character.charCodeAt(0));
    if (bytes.length < 32) throw notConfigured();
    return bytes;
  } catch { throw notConfigured(); }
}

function readConfig(env) {
  const provider = env.CATMONITOR_AUTH_PROVIDER || 'google';
  if (!['google', 'cloudflare'].includes(provider)) throw notConfigured();
  let origin;
  try {
    const url = new URL(env.CATMONITOR_AUTH_ORIGIN);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw notConfigured();
    origin = url.origin;
  } catch { throw notConfigured(); }
  const rawEmails = typeof env.CATMONITOR_ALLOWED_EMAILS === 'string' ? env.CATMONITOR_ALLOWED_EMAILS.split(/[,\s]+/).filter(Boolean) : [];
  const emails = new Set(rawEmails.map(emailOf));
  if (!emails.size || emails.size > 20 || [...emails].some(email => !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@gmail\.com$/.test(email))) throw notConfigured();
  const common = { provider, origin, emails, secret: secretBytes(env.CATMONITOR_SESSION_SECRET) };
  if (provider === 'cloudflare') {
    const domain = env.CATMONITOR_CF_TEAM_DOMAIN, audience = env.CATMONITOR_CF_AUDIENCE;
    if (typeof domain !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/.test(domain) ||
        typeof audience !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(audience)) throw notConfigured();
    return { ...common, cloudflareIssuer: `https://${domain}`, cloudflareAudience: audience };
  }
  const clientId = env.CATMONITOR_GOOGLE_CLIENT_ID;
  if (typeof clientId !== 'string' || clientId.length > 256 || !/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw notConfigured();
  return { ...common, clientId };
}

function assertHost(req, config) {
  const host = requestHeader(req, 'host');
  let requestUrl;
  try {
    requestUrl = /^[a-z]+:\/\//i.test(req.url || '') ? new URL(req.url) : new URL(req.url || '/', `https://${host}`);
  } catch { throw new AccessError('AUTH_ORIGIN_MISMATCH', 'Open CatMonitor at its configured private address.', 403); }
  if (requestUrl.origin !== config.origin || (host && host.toLowerCase() !== new URL(config.origin).host.toLowerCase())) {
    throw new AccessError('AUTH_ORIGIN_MISMATCH', 'Open CatMonitor at its configured private address.', 403);
  }
}

function assertPostOrigin(req, config, action) {
  assertHost(req, config);
  if (req.method !== 'POST' || requestHeader(req, 'origin') !== config.origin ||
      requestHeader(req, 'x-catmonitor-action') !== action ||
      (requestHeader(req, 'sec-fetch-site') && requestHeader(req, 'sec-fetch-site') !== 'same-origin')) {
    throw new AccessError('AUTH_ORIGIN_MISMATCH', 'Use the CatMonitor sign-in controls.', 403);
  }
}

function cookie(name, value, seconds, sameSite) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${seconds}`;
}
export const clearAccessCookies = () => [cookie(SESSION_COOKIE, '', 0, 'Lax'), cookie(CHALLENGE_COOKIE, '', 0, 'Strict')];

export function createAccess({ env = process.env, now = Date.now, googleKeySet = googleKeys, cloudflareKeySet } = {}) {
  const config = () => readConfig(env);
  const currentDate = () => new Date(now());
  const seconds = () => Math.floor(now() / 1000);

  async function sign(claims, subject, lifetime, settings) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(settings.origin).setAudience(settings.origin).setSubject(subject)
      .setIssuedAt(seconds()).setExpirationTime(seconds() + lifetime)
      .sign(settings.secret);
  }

  async function verifyOwn(token, kind, lifetime, settings) {
    const { payload } = await jwtVerify(token, settings.secret, {
      algorithms: ['HS256'], issuer: settings.origin, audience: settings.origin,
      requiredClaims: ['iat', 'exp', 'sub'], maxTokenAge: lifetime, currentDate: currentDate(),
    });
    if (payload.kind !== kind || payload.aud !== settings.origin || typeof payload.sub !== 'string' ||
        !payload.sub || payload.sub.length > 255 || payload.exp - payload.iat > lifetime ||
        payload.exp <= payload.iat || !TOKEN_VALUE.test(payload.csrf || '')) throw required();
    return payload;
  }

  async function cloudflareSession(req, settings) {
    // The origin always verifies Access's signed assertion. An application
    // cookie or a plain forwarded email never substitutes for this assertion.
    const token = requestHeader(req, 'cf-access-jwt-assertion');
    if (!token || token.length > 16_000) return null;
    try {
      let keySet = cloudflareKeySet;
      if (!keySet) {
        if (!cloudflareKeySets.has(settings.cloudflareIssuer)) {
          cloudflareKeySets.set(settings.cloudflareIssuer, createRemoteJWKSet(new URL(`${settings.cloudflareIssuer}/cdn-cgi/access/certs`), { timeoutDuration: 5000, cooldownDuration: 30_000 }));
        }
        keySet = cloudflareKeySets.get(settings.cloudflareIssuer);
      }
      const { payload } = await jwtVerify(token, keySet, {
        algorithms: ['RS256'], issuer: settings.cloudflareIssuer, audience: settings.cloudflareAudience,
        requiredClaims: ['iat', 'exp', 'nbf', 'sub', 'email'], maxTokenAge: SESSION_SECONDS, currentDate: currentDate(),
      });
      const audienceMatches = payload.aud === settings.cloudflareAudience ||
        (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === settings.cloudflareAudience);
      const email = emailOf(payload.email);
      if (!audienceMatches || !settings.emails.has(email) || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255 ||
          payload.exp - payload.iat > SESSION_SECONDS || payload.exp <= payload.iat) return null;
      const key = await crypto.subtle.importKey('raw', settings.secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`catmonitor-cloudflare-csrf-v1\n${settings.origin}\n${token}`)));
      const csrfToken = btoa(String.fromCharCode(...signature)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      const user = { email, ...(typeof payload.name === 'string' && payload.name ? { name: payload.name.slice(0, 80) } : {}) };
      return { provider: 'cloudflare', user, csrfToken, expiresAt: new Date(payload.exp * 1000).toISOString() };
    } catch { return null; }
  }

  async function session(req) {
    const settings = config(); assertHost(req, settings);
    if (settings.provider === 'cloudflare') return cloudflareSession(req, settings);
    const token = cookieValue(req, SESSION_COOKIE);
    if (!token) return null;
    try {
      const claims = await verifyOwn(token, 'session', SESSION_SECONDS, settings);
      const email = emailOf(claims.email);
      if (!settings.emails.has(email)) return null;
      const user = { email, ...(typeof claims.name === 'string' && claims.name ? { name: claims.name.slice(0, 80) } : {}) };
      return { user, csrfToken: claims.csrf, expiresAt: new Date(claims.exp * 1000).toISOString() };
    } catch { return null; }
  }

  async function requireSession(req) {
    const active = await session(req);
    if (!active) throw required(config().provider);
    return active.user;
  }

  async function challenge(req) {
    const settings = config(); assertHost(req, settings);
    if (settings.provider !== 'google') throw required(settings.provider);
    const nonce = randomToken(), csrfToken = randomToken();
    const token = await sign({ kind: 'challenge', nonce, csrf: csrfToken }, crypto.randomUUID(), CHALLENGE_SECONDS, settings);
    return { googleClientId: settings.clientId, nonce, csrfToken, cookie: cookie(CHALLENGE_COOKIE, token, CHALLENGE_SECONDS, 'Strict') };
  }

  async function login(req, { credential, csrfToken } = {}) {
    const settings = config(); assertPostOrigin(req, settings, 'login');
    if (settings.provider !== 'google') throw new AccessError('AUTH_PROVIDER_DISABLED', 'Use the private email sign-in page.', 403);
    if (typeof credential !== 'string' || credential.length > 16_000 || !TOKEN_VALUE.test(csrfToken || '')) throw invalidLogin();
    const challengeToken = cookieValue(req, CHALLENGE_COOKIE);
    if (!challengeToken) throw invalidLogin();
    let proof;
    try {
      proof = await verifyOwn(challengeToken, 'challenge', CHALLENGE_SECONDS, settings);
      if (proof.csrf !== csrfToken || !TOKEN_VALUE.test(proof.nonce || '')) throw invalidLogin();
    } catch { throw invalidLogin(); }

    let identity;
    try {
      const { payload } = await jwtVerify(credential, googleKeySet, {
        algorithms: ['RS256'], issuer: GOOGLE_ISSUERS, audience: settings.clientId,
        requiredClaims: ['iat', 'exp', 'sub', 'email', 'email_verified', 'nonce'],
        maxTokenAge: 3600, currentDate: currentDate(),
      });
      if (payload.aud !== settings.clientId || (payload.azp && payload.azp !== settings.clientId) ||
          payload.email_verified !== true || payload.nonce !== proof.nonce ||
          typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) throw denied();
      const email = emailOf(payload.email);
      if (!settings.emails.has(email)) throw denied();
      identity = { subject: payload.sub, email, ...(typeof payload.name === 'string' && payload.name ? { name: payload.name.slice(0, 80) } : {}) };
    } catch { throw denied(); }

    const sessionCsrf = randomToken();
    const token = await sign({ kind: 'session', email: identity.email, ...(identity.name ? { name: identity.name } : {}), csrf: sessionCsrf }, identity.subject, SESSION_SECONDS, settings);
    return {
      user: { email: identity.email, ...(identity.name ? { name: identity.name } : {}) }, csrfToken: sessionCsrf,
      cookies: [cookie(SESSION_COOKIE, token, SESSION_SECONDS, 'Lax'), cookie(CHALLENGE_COOKIE, '', 0, 'Strict')],
    };
  }

  async function logout(req, { csrfToken } = {}) {
    const settings = config(); assertPostOrigin(req, settings, 'logout');
    const active = await session(req);
    if (!active) throw required(settings.provider);
    if (!TOKEN_VALUE.test(csrfToken || '') || active.csrfToken !== csrfToken) throw invalidLogin();
    return { cookies: clearAccessCookies(), ...(settings.provider === 'cloudflare' ? { redirectTo: '/cdn-cgi/access/logout' } : {}) };
  }

  return { config, session, requireSession, challenge, login, logout };
}

export const access = createAccess();
export const requireSession = req => access.requireSession(req);

export function accessError(error) {
  const known = error instanceof AccessError;
  return {
    status: known ? error.status : 503,
    body: { ok: false, ...(known && error.provider === 'cloudflare' ? { authenticated: false, provider: 'cloudflare', loginUrl: '/' } : {}), error: { code: known ? error.code : 'AUTH_UNAVAILABLE', message: known ? error.message : 'Private sign-in is temporarily unavailable. Access remains locked.' } },
  };
}

export function withSession(handler, { access: guard = access } = {}) {
  return async function protectedHandler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try { req.catmonitorUser = Object.freeze(await guard.requireSession(req)); }
    catch (error) {
      const result = accessError(error);
      return res.status(result.status).json(result.body);
    }
    return handler(req, res);
  };
}
