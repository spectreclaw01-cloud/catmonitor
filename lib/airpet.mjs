import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createSessionCache } from './session-cache.mjs';

const ORIGIN = 'https://apis.airrobo-home.com';
const md5 = value => createHash('md5').update(value).digest('hex');
const fallbackInstallationId = randomUUID().replaceAll('-', '');
const validInstallationId = value => /^[a-f0-9]{32}$/i.test(value);
const READ_REQUESTS = new Set([
  'GET /user-service-rest/v2/robot/common/device/list',
  'GET /catbox-server/web/cat/info',
  'POST /catbox-server/web/box/record/new',
  'GET /catbox-server/box/config/allConfig',
  'GET /v1/ubtechinc-im-manager/im/online/device/',
  'GET /catbox-server/app/deodorant-block/status',
  'GET /catbox-server/box/config/box-use-times/',
]);

function getInstallationId(env = process.env) {
  const configured = env.AIRPET_INSTALLATION_ID;
  if (!configured) return fallbackInstallationId;
  if (!validInstallationId(configured)) throw new Error('AIRPET_INSTALLATION_ID must contain exactly 32 hexadecimal characters');
  return configured.toLowerCase();
}

export function signature(timestamp, nonce, deviceId, appKey = process.env.AIRPET_APP_KEY) {
  if (!appKey) throw new Error('AIRPET protocol signing configuration is missing');
  return `${md5(timestamp + appKey + nonce + deviceId)} ${timestamp} ${nonce} v2`;
}

async function rawRequest(path, { method = 'GET', body, token, fetcher = fetch, env = process.env, now = Date.now } = {}) {
  if (!path.startsWith('/') || path.startsWith('//')) throw new Error('Invalid API path');
  const installationId = getInstallationId(env);
  if (!env.AIRPET_APP_KEY || !env.AIRPET_APP_ID || !env.AIRPET_PRODUCT_ID) throw new Error('AIRPET protocol configuration is missing');
  const stamp = String(now());
  const nonce = randomBytes(5).toString('hex');
  const response = await fetcher(ORIGIN + path, {
    method,
    redirect: 'error',
    headers: {
      // Match the reference client's explicit headers; fetch may add transport defaults.
      'content-type': 'application/json; charset=UTF-8',
      'user-agent': 'okhttp/4.10.0',
      'x-ubt-appid': env.AIRPET_APP_ID,
      'x-ubt-deviceid': installationId,
      'x-ubt-sign': signature(stamp, nonce, installationId, env.AIRPET_APP_KEY),
      ...(token ? { authorization: token, product: env.AIRPET_PRODUCT_ID, 'x-ubt-language': 'en' } : {}),
      'accept-encoding': 'gzip'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000)
  });
  let payload;
  try { payload = await response.json(); }
  catch { return { status: response.status, code: null, data: null }; }
  return { status: response.status, code: payload.code ?? null,
    data: payload.data ?? (payload.token ? payload : null) };
}

export async function authenticate({ email, password, country = 'US', fetcher = fetch, env = process.env, now = Date.now }) {
  const attempts = [];
  const accountType = email.includes('@') ? 1 : 0;
  const result = await rawRequest('/user-service-rest/v2/user/login', {
    method: 'PUT', fetcher, env, now,
    body: { account: email.trim(), accountType, areaCode: country.trim().toUpperCase(), password: md5(password) }
  });
  attempts.push({ accountType, status: result.status, code: result.code });
  const token = result.data?.token?.token;
  if (token && result.status >= 200 && result.status < 300 && (result.code == null || Number(result.code) === 0)) {
    return { authenticated: true, token, accountType, attempts, userId: result.data?.user?.userId ?? null,
      country: result.data?.user?.countryCode ?? null };
  }
  return { authenticated: false, attempts };
}

/** Injectable clients keep the production and synthetic-test sessions separate. */
export function createAirpetClient({ env = process.env, now = Date.now,
  fetcher = (...args) => globalThis.fetch(...args), tokenTtlMs = 10 * 60 * 1000,
  sessionCache = createSessionCache({ provider: 'airpet', env, now }) } = {}) {
  let loginFlight;
  const aliases = new Map();
  function settings() {
    const email = env.AIRPET_EMAIL || env.PETLIBRO_EMAIL;
    const password = env.AIRPET_PASSWORD || env.PETLIBRO_PASSWORD;
    if (!email || !password) return null;
    const country = (env.AIRPET_COUNTRY || 'US').trim().toUpperCase();
    const fingerprint = createHash('sha256').update(`${email.trim()}\0${password}\0${country}`).digest('hex');
    return { email, password, country, fingerprint };
  }
  function remember(value, fingerprint) {
    aliases.set(value.token, fingerprint);
    if (aliases.size > 64) aliases.delete(aliases.keys().next().value);
    return { ...value, authenticated: true, expires: value.expiresAt, attempts: value.attempts ?? [] };
  }
  async function getSession({ excludeToken, fetcher: requestFetcher = fetcher } = {}) {
    if (env.AIRPET_AUTH_PAUSED === 'true') return {
      authenticated: false, paused: true, attempts: [],
      error: { code: 'AUTH_PAUSED', message: 'Login checks are paused after AIRPET returned a temporary lockout. No vendor login was attempted.' },
    };
    const config = settings();
    if (!config) return { authenticated: false, configured: false, attempts: [] };
    const cached = await sessionCache.load(config.fingerprint, { excludeToken });
    if (cached) return remember(cached, config.fingerprint);
    const cooldown = await sessionCache.loadCooldown(config.fingerprint);
    if (cooldown) return cooldown;
    if (loginFlight?.fingerprint === config.fingerprint) return loginFlight.promise;
    const promise = (async () => {
      // An unsuccessful login is never automatically attempted a second time.
      const result = await authenticate({ ...config, fetcher: requestFetcher, env, now });
      if (result.authenticated) {
        const current = { ...result, issuedAt: now(), expiresAt: now() + tokenTtlMs };
        await sessionCache.save(config.fingerprint, current);
        return remember(current, config.fingerprint);
      }
      const failure = { ...result, expiresAt: now() + 5 * 60 * 1000 };
      await sessionCache.saveCooldown(config.fingerprint, failure);
      return failure;
    })();
    loginFlight = { fingerprint: config.fingerprint, promise };
    try { return await promise; }
    finally { if (loginFlight?.promise === promise) loginFlight = null; }
  }
  async function request(path, options = {}) {
    const { method = 'GET', token, fetcher: requestFetcher = fetcher } = options;
    const config = settings();
    const managed = typeof token === 'string' && config && aliases.get(token) === config.fingerprint;
    if (managed && env.AIRPET_AUTH_PAUSED === 'true') return { status: 503, code: null, data: null };
    let activeToken = token;
    if (managed) {
      // Upgrade a captured context token before its first attempt. This also
      // covers IM/setup/settings, without logging in or replaying those calls.
      const cached = await sessionCache.load(config.fingerprint);
      if (cached) activeToken = remember(cached, config.fingerprint).token;
    }
    const call = selectedToken => rawRequest(path, { ...options, method, token: selectedToken, fetcher: requestFetcher, env, now });
    const result = await call(activeToken);
    // HTTP 401 is the source-verified expiration response. A 403 may be a
    // permission rejection, and numeric login errors are never retried.
    if (!managed || result.status !== 401) return result;
    await sessionCache.invalidate(config.fingerprint, activeToken);
    const pathname = new URL(path, ORIGIN).pathname;
    if (!READ_REQUESTS.has(`${method} ${pathname}`)) return result;
    const recovered = await getSession({ excludeToken: activeToken, fetcher: requestFetcher });
    if (!recovered.authenticated) return result;
    const retry = await call(recovered.token);
    if (retry.status === 401) await sessionCache.invalidate(config.fingerprint, recovered.token);
    return retry;
  }
  return { getSession, request };
}

const airpet = createAirpetClient();
export const getSession = (...args) => airpet.getSession(...args);
export const request = (...args) => airpet.request(...args);

export function configurationSummary() {
  const email = process.env.AIRPET_EMAIL || process.env.PETLIBRO_EMAIL || '';
  const password = process.env.AIRPET_PASSWORD || process.env.PETLIBRO_PASSWORD || '';
  const [local, domain] = email.trim().split('@');
  return {
    configured: Boolean(email && password),
    emailHint: domain ? `${local.slice(0, 3)}…${local.slice(-2)}@${domain}` : '[not an email]',
    emailTrimmed: email !== email.trim(),
    emailContainsUppercase: /[A-Z]/.test(email),
    passwordHasEdgeWhitespace: password !== password.trim(),
    emailSource: process.env.AIRPET_EMAIL ? 'AIRPET_EMAIL' : 'PETLIBRO_EMAIL',
    passwordSource: process.env.AIRPET_PASSWORD ? 'AIRPET_PASSWORD' : 'PETLIBRO_PASSWORD',
    country: (process.env.AIRPET_COUNTRY || 'US').trim().toUpperCase(),
    authenticationPaused: process.env.AIRPET_AUTH_PAUSED === 'true',
    installationIdPersisted: Boolean(process.env.AIRPET_INSTALLATION_ID && validInstallationId(process.env.AIRPET_INSTALLATION_ID)),
    protocol: 'AIR PET Android; numeric accountType; millisecond signature; bare/enveloped token'
  };
}

export function items(data) {
  if (Array.isArray(data)) return data;
  for (const key of ['list', 'records', 'rows', 'devices', 'cats']) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [];
}

export const maskId = value => value == null ? null : `…${String(value).slice(-5)}`;

export function summarizeDevice(device, index) {
  return {
    index,
    name: device.deviceName ?? device.name ?? device.nickName ?? null,
    model: device.model ?? device.productModel ?? device.productName ?? null,
    serial: maskId(device.serialNumber),
    online: device.online ?? device.isOnline ?? device.onlineStatus ?? null,
    fields: Object.keys(device)
  };
}

export function safeObject(value, depth = 0) {
  if (depth > 8) return '[nested]';
  if (Array.isArray(value)) return value.map(item => safeObject(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/token|password|email|phone|secret|authorization|account|avatar|image|photo|url|wifi|ssid|macaddress|^ip$|^icon$|videoPath/i.test(key))
      .map(([key, item]) => /^(serialNumber|deviceSn|sn|userId|ownerId)$/i.test(key)
        ? [key, maskId(item)] : [key, safeObject(item, depth + 1)]));
  }
  return value;
}
