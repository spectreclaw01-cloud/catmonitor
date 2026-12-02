import { createHash } from 'node:crypto';

// Runtime Cache can be team-scoped. Deployment identifiers are supplied at
// runtime; no account or project identifier belongs in the distributable source.
export const SESSION_CACHE_PROJECT_ID = process.env.VERCEL_PROJECT_ID || process.env.CATMONITOR_NAMESPACE || 'catmonitor';
const hash = value => createHash('sha256').update(value).digest('hex');

function sessionValue(value, now) {
  if (!value || typeof value.token !== 'string' || !value.token || !Number.isFinite(value.expiresAt) || value.expiresAt <= now) return null;
  const result = { token: value.token, expiresAt: value.expiresAt };
  for (const key of ['issuedAt', 'accountType', 'userId', 'country']) {
    if (typeof value[key] === 'string' || typeof value[key] === 'number' || value[key] === null) result[key] = value[key];
  }
  return result;
}

/** Server-only auth cache. No credentials, response bodies, or device data. */
export function createSessionCache({ provider, env = process.env, now = Date.now, cache, timeoutMs = 600 } = {}) {
  if (!['petlibro', 'airpet'].includes(provider)) throw new Error('Invalid session-cache provider');
  const namespace = env.VERCEL_PROJECT_ID || env.CATMONITOR_NAMESPACE || SESSION_CACHE_PROJECT_ID;
  const prefix = `catmonitor:auth:v1:${namespace}:${provider}`;
  const local = new Map(), invalid = new Map(), cooldowns = new Map();
  let backendPromise;
  const key = fingerprint => {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid credential fingerprint');
    return `${prefix}:${fingerprint}`;
  };
  function backend() {
    if (cache !== undefined) return Promise.resolve(cache);
    if (!env.VERCEL) return Promise.resolve(null);
    backendPromise ??= import('@vercel/functions').then(module => module.getCache()).catch(() => null);
    return backendPromise;
  }
  async function operation(method, ...args) {
    let timer;
    try {
      return await Promise.race([
        (async () => { const store = await backend(); return store ? await store[method](...args) : undefined; })(),
        new Promise(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
      ]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }
  function invalidKey(fingerprint, token) { return `${key(fingerprint)}:invalid:${hash(token)}`; }
  async function load(fingerprint, { excludeToken } = {}) {
    const cacheKey = key(fingerprint);
    // Shared state wins over this process's older token. A cache failure/miss
    // falls back to memory, but never to a token known to have failed.
    const remote = sessionValue(await operation('get', `${cacheKey}:session`), now());
    const remembered = sessionValue(local.get(fingerprint), now());
    const candidates = [remote, remembered].filter(Boolean).sort((a, b) =>
      (b.issuedAt ?? b.expiresAt) - (a.issuedAt ?? a.expiresAt));
    for (const candidate of candidates) {
      if (!candidate || candidate.token === excludeToken) continue;
      const marker = invalidKey(fingerprint, candidate.token);
      if ((invalid.get(marker) ?? 0) > now() || await operation('get', marker)) continue;
      local.set(fingerprint, candidate);
      return { ...candidate };
    }
    return null;
  }
  async function save(fingerprint, value) {
    const clean = sessionValue(value, now());
    if (!clean) return;
    local.set(fingerprint, clean);
    await operation('set', `${key(fingerprint)}:session`, clean, {
      ttl: Math.max(1, Math.ceil((clean.expiresAt - now()) / 1000)), name: 'vendor-auth-session',
    });
  }
  async function invalidate(fingerprint, token) {
    if (typeof token !== 'string' || !token) return;
    const marker = invalidKey(fingerprint, token);
    invalid.set(marker, now() + 60 * 60 * 1000);
    if (local.get(fingerprint)?.token === token) local.delete(fingerprint);
    // A token-specific marker cannot delete a newer token written between a
    // get and delete. Runtime Cache does not provide compare-and-delete.
    await operation('set', marker, true, { ttl: 3600, name: 'vendor-expired-session' });
    for (const [entry, expiry] of invalid) if (expiry <= now()) invalid.delete(entry);
  }
  async function loadCooldown(fingerprint) {
    const remote = await operation('get', `${key(fingerprint)}:cooldown`);
    const value = remote?.expiresAt > now() ? remote : cooldowns.get(fingerprint);
    if (!value || value.expiresAt <= now() || !Array.isArray(value.attempts)) return null;
    return { authenticated: false, attempts: value.attempts, expiresAt: value.expiresAt };
  }
  async function saveCooldown(fingerprint, value) {
    const attempts = (value.attempts ?? []).map(attempt => Object.fromEntries(
      ['accountType', 'status', 'code'].filter(name => Number.isFinite(attempt[name]) || attempt[name] === null).map(name => [name, attempt[name]])));
    const clean = { attempts, expiresAt: value.expiresAt };
    cooldowns.set(fingerprint, clean);
    await operation('set', `${key(fingerprint)}:cooldown`, clean, {
      ttl: Math.max(1, Math.ceil((clean.expiresAt - now()) / 1000)), name: 'vendor-auth-cooldown',
    });
  }
  return { load, save, invalidate, loadCooldown, saveCooldown };
}
