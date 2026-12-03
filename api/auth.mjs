import { AccessError, access, accessError, requestHeader } from '../lib/access.mjs';

function bodyOf(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(requestHeader(req, 'content-type'))) {
    throw new AccessError('AUTH_JSON_REQUIRED', 'Use the CatMonitor sign-in controls.', 415);
  }
  let body = req.body;
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (Buffer.byteLength(body) > 20_000) throw new AccessError('AUTH_BODY_TOO_LARGE', 'The sign-in request is too large.', 413);
    try { body = JSON.parse(body); } catch { throw new AccessError('AUTH_INVALID_REQUEST', 'The sign-in request is invalid.', 400); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body)) > 20_000 ||
      Object.keys(body).some(key => !['action', 'credential', 'csrfToken'].includes(key))) {
    throw new AccessError('AUTH_INVALID_REQUEST', 'The sign-in request is invalid.', 400);
  }
  return body;
}

export function createHandler({ access: guard = access } = {}) {
  return async function authHandler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (req.method === 'GET') {
        const action = new URL(req.url, 'https://auth.local').searchParams.get('action');
        if (action && action !== 'session') throw new AccessError('AUTH_INVALID_REQUEST', 'The sign-in request is invalid.', 400);
        const current = await guard.session(req);
        if (current) return res.status(200).json({ ok: true, configured: true, authenticated: true, ...current });
        if (guard.config().provider === 'cloudflare') await guard.requireSession(req);
        if (action === 'session') return res.status(200).json({ ok: true, configured: true, authenticated: false });
        const challenge = await guard.challenge(req);
        res.setHeader('Set-Cookie', challenge.cookie);
        return res.status(200).json({ ok: true, configured: true, authenticated: false, googleClientId: challenge.googleClientId, nonce: challenge.nonce, csrfToken: challenge.csrfToken });
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use the CatMonitor sign-in controls.' } });
      }
      const body = bodyOf(req);
      if (body.action === 'login') {
        const signedIn = await guard.login(req, body);
        res.setHeader('Set-Cookie', signedIn.cookies);
        return res.status(200).json({ ok: true, authenticated: true, user: signedIn.user, csrfToken: signedIn.csrfToken });
      }
      if (body.action === 'logout') {
        const signedOut = await guard.logout(req, body);
        res.setHeader('Set-Cookie', signedOut.cookies);
        return res.status(200).json({ ok: true, authenticated: false, ...(signedOut.redirectTo ? { redirectTo: signedOut.redirectTo } : {}) });
      }
      throw new AccessError('AUTH_INVALID_REQUEST', 'The sign-in request is invalid.', 400);
    } catch (error) {
      const result = accessError(error);
      if (error?.code === 'AUTH_NOT_CONFIGURED') result.body.configured = false;
      return res.status(result.status).json(result.body);
    }
  };
}

export default createHandler();
