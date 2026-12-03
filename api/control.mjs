import { createHash } from 'node:crypto';
import { withSession } from '../lib/access.mjs';

const providers = {
  airpet: () => import('../lib/airpet-control.mjs'),
  petlibro: () => import('../lib/petlibro-control.mjs'),
};
const readProviders = {
  airpet: () => import('../lib/airpet-read.mjs'),
  petlibro: () => import('../lib/petlibro-read.mjs'),
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stable = value => Array.isArray(value) ? value.map(stable)
  : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

class RequestError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'RequestError'; this.code = code; this.status = status; this.expose = true; }
}

function writeHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Cookie, Origin');
}

function sameOrigin(req) {
  if (req.headers?.['x-pet-action'] !== '1') throw new RequestError('ACTION_HEADER_REQUIRED', 'Use the dashboard to confirm device actions.', 403);
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] || '')) throw new RequestError('JSON_REQUIRED', 'Device actions require a JSON request.', 415);
  let origin;
  try { origin = new URL(req.headers?.origin); } catch { throw new RequestError('ORIGIN_REQUIRED', 'Device actions require the dashboard origin.', 403); }
  const host = String(req.headers?.host || '').toLowerCase();
  if (origin.host.toLowerCase() !== host || !['https:', 'http:'].includes(origin.protocol)
    || (origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) {
    throw new RequestError('ORIGIN_MISMATCH', 'Device actions must come from this dashboard.', 403);
  }
  const site = req.headers?.['sec-fetch-site'];
  if (site && site !== 'same-origin') throw new RequestError('ORIGIN_MISMATCH', 'Device actions must come from this dashboard.', 403);
}

function selection(provider, device) {
  if (!Object.hasOwn(providers, provider)) throw new RequestError('INVALID_PROVIDER', 'Select AIRPET or PETLIBRO.');
  if (!Number.isInteger(device) || device < 0 || device > 50) throw new RequestError('INVALID_DEVICE', 'Select a valid device.');
}

function actionBody(req) {
  let body = req.body;
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (Buffer.byteLength(body) > 16384) throw new RequestError('BODY_TOO_LARGE', 'Device action request is too large.', 413);
    try { body = JSON.parse(body); } catch { throw new RequestError('INVALID_JSON', 'Device action request is not valid JSON.'); }
  }
  if (!object(body) || Buffer.byteLength(JSON.stringify(body)) > 16384) throw new RequestError('INVALID_BODY', 'Provide a valid device action.');
  const keys = ['provider', 'device', 'deviceRef', 'action', 'params', 'requestId', 'confirmed'];
  if (Object.keys(body).some(key => !keys.includes(key))) throw new RequestError('UNKNOWN_FIELD', 'The device action contains an unsupported field.');
  selection(body.provider, body.device);
  if (body.confirmed !== true) throw new RequestError('CONFIRMATION_REQUIRED', 'Confirm the action in the dashboard before sending it.', 409);
  if (!/^[a-f0-9]{24}$/.test(body.deviceRef || '')) throw new RequestError('DEVICE_REFERENCE_REQUIRED', 'Reload the device controls before sending an action.', 409);
  if (!/^[a-z][a-z0-9_]{0,47}$/.test(body.action || '')) throw new RequestError('INVALID_ACTION', 'Select a supported device action.');
  if (!UUID.test(body.requestId || '')) throw new RequestError('REQUEST_ID_REQUIRED', 'Create a new confirmed action from the dashboard.');
  if (!object(body.params) || Object.keys(body.params).some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) throw new RequestError('INVALID_PARAMS', 'Provide valid action settings.');
  return body;
}

function publicError(error) {
  const known = error?.expose === true || ['PetlibroError', 'AirpetControlError'].includes(error?.name);
  const status = known && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
  return { status, body: { ok: false, error: {
    code: known && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code || '') ? error.code : 'CONTROL_UNAVAILABLE',
    message: known ? error.message : 'The device request could not be confirmed. Check its status before trying again.',
  }, checkedAt: new Date().toISOString() } };
}

// Application sessions and deployment authentication protect this route. The browser must additionally
// send an explicit same-origin JSON action; GET never calls performAction.
// These maps coalesce duplicate requests within a warm process only. They are
// not a distributed exactly-once guarantee. No action is automatically retried.
export function createHandler({ loadProvider = name => providers[name](), loadReadProvider = name => readProviders[name](), now = Date.now } = {}) {
  const requests = new Map();
  const busy = new Set();
  return async function handler(req, res) {
    writeHeaders(res);
    if (!['GET', 'POST'].includes(req.method)) {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET for controls and POST for confirmed actions.' } });
    }
    try {
      if (req.method === 'GET') {
        const query = new URL(req.url, 'https://bridge.local').searchParams;
        const provider = query.get('provider');
        const raw = query.get('device') || '0';
        if (!/^\d+$/.test(raw)) throw new RequestError('INVALID_DEVICE', 'Select a valid device.');
        const device = Number(raw);
        selection(provider, device);
        // One server function shares the same vendor session modules for both
        // overview/detail reads and controls. Separate function caches caused
        // one login to invalidate another function's cached vendor token.
        if (query.has('view')) {
          const reader = await loadReadProvider(provider);
          return reader.default(req, res);
        }
        if (query.get('live') && query.get('live') !== '1') throw new RequestError('INVALID_LIVE', 'Live state must be requested with live=1.');
        const client = await loadProvider(provider);
        const result = await client.getCapabilities(device, { live: query.get('live') === '1' });
        return res.status(200).json({ ok: true, ...result });
      }
      sameOrigin(req);
      const body = actionBody(req);
      for (const [key, entry] of requests) if (entry.expires < now() && entry.done) requests.delete(key);
      const signature = createHash('sha256').update(JSON.stringify(stable({ ...body, requestId: undefined }))).digest('hex');
      let entry = requests.get(body.requestId);
      if (entry && entry.signature !== signature) throw new RequestError('REQUEST_ID_REUSED', 'This request ID was already used for a different action.', 409);
      if (!entry) {
        if (requests.size >= 200) throw new RequestError('TOO_MANY_ACTIONS', 'Too many recent actions. Wait before sending another.', 429);
        const key = `${body.provider}:${body.deviceRef}`;
        if (busy.has(key)) throw new RequestError('ACTION_IN_PROGRESS', 'An action for this device is already being checked. Wait for its result.', 409);
        busy.add(key);
        entry = { signature, done: false, expires: now() + 5 * 60 * 1000 };
        entry.promise = (async () => {
          try {
            const client = await loadProvider(body.provider);
            const result = await client.performAction(body.device, body.action, body.params, { deviceRef: body.deviceRef, requestId: body.requestId });
            const outcome = result.outcome || (result.confirmed ? 'confirmed' : result.accepted ? 'accepted' : result.ok === false ? 'uncertain' : 'accepted');
            return { status: outcome === 'uncertain' ? 202 : 200, body: { ...result, outcome, requestId: body.requestId, checkedAt: result.checkedAt || new Date(now()).toISOString() } };
          } catch (error) { return publicError(error); }
          finally { entry.done = true; busy.delete(key); }
        })();
        requests.set(body.requestId, entry);
      }
      const response = await entry.promise;
      return res.status(response.status).json(response.body);
    } catch (error) {
      const response = publicError(error);
      return res.status(response.status).json(response.body);
    }
  };
}

export default withSession(createHandler());
