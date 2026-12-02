import { randomUUID } from 'node:crypto';

export class StateError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'StateError'; this.code = code; this.status = status; this.expose = true; }
}

export function emptyState(now = Date.now()) {
  return { schemaVersion: 1, revision: 0, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    profiles: [], measurements: [], weightHistory: [], bodyMeasurements: [], maintenanceEvents: [],
    settings: { timezone: 'America/Los_Angeles', notifications: { inAppEnabled: true, emailEnabled: false, leadHours: 24, deliveryMode: 'chatgpt-gmail' }, maintenance: { byDeviceRef: {} } },
    telemetry: { version: 1, collectedAt: null, devices: [], events: [], observations: [], feedingPlans: [], cats: [], coverage: [], errors: [] },
    monitor: { lastRefreshAt: null, lastSuccessfulRefreshAt: null }, recentRequests: [] };
}

export function createStateStore({ env = process.env, blob, now = Date.now } = {}) {
  const pathname = 'catmonitor/state-v1.json';
  const configured = Boolean(blob || env.BLOB_READ_WRITE_TOKEN || (env.BLOB_STORE_ID && env.VERCEL_OIDC_TOKEN));
  const sdk = async () => blob || await import('@vercel/blob');
  const strongEtag = value => typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
  function requireConfigured() { if (!configured) throw new StateError('STORAGE_NOT_CONFIGURED', 'Private storage is not connected. Profiles and history cannot be saved yet.', 503); }
  async function read() {
    requireConfigured();
    try {
      const client = await sdk();
      async function metadata() {
        try {
          const result = await client.head(pathname);
          if (!strongEtag(result?.etag)) throw new Error('Missing strong storage ETag');
          return result;
        } catch (error) {
          if ((typeof client.BlobNotFoundError === 'function' && error instanceof client.BlobNotFoundError) || error?.name === 'BlobNotFoundError') return null;
          throw error;
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        // Content delivery may return a weak ETag. Use the unchanged metadata
        // ETag only after proving that it brackets the same uncached body read.
        const before = await metadata();
        if (!before) {
          if (attempt === 0) return { state: emptyState(now()), etag: null };
          continue;
        }
        const item = await client.get(pathname, { access: 'private', useCache: false, headers: { 'accept-encoding': 'identity' } });
        if (item && (item.statusCode !== 200 || !item.stream)) throw new Error('Invalid storage response');
        const raw = item ? await new Response(item.stream).text() : null;
        if (raw !== null && Buffer.byteLength(raw) > 6_000_000) throw new Error('State too large');
        const after = await metadata();
        if (!item || !after || before.etag !== after.etag) continue;
        const state = JSON.parse(raw);
        if (state.schemaVersion !== 1 || !Number.isInteger(state.revision) || !Array.isArray(state.profiles) || !Array.isArray(state.measurements)) throw new Error('Invalid state');
        return { state, etag: before.etag };
      }
      throw new StateError('REVISION_CONFLICT', 'Saved data changed while it was being read. Reload before saving your changes.', 409);
    } catch (error) {
      if (error instanceof StateError) throw error;
      throw new StateError('STORAGE_UNAVAILABLE', 'Saved data could not be read. Retry after the connection recovers; existing data has been preserved.', 503);
    }
  }
  async function write(state, etag) {
    requireConfigured();
    if (etag !== null && !strongEtag(etag)) throw new StateError('STORAGE_UNAVAILABLE', 'The saved version could not be verified. Reload before saving your changes.', 503);
    const data = { ...state, revision: state.revision + 1, updatedAt: new Date(now()).toISOString() };
    const serialized = JSON.stringify(data);
    if (Buffer.byteLength(serialized) > 6_000_000) throw new StateError('STATE_TOO_LARGE', 'The saved history has reached its size limit.', 413);
    try {
      const result = await (await sdk()).put(pathname, serialized, { access: 'private', addRandomSuffix: false, contentType: 'application/json', cacheControlMaxAge: 60,
        ...(etag !== null ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false }) });
      return { state: data, etag: result.etag };
    } catch (error) {
      if (error?.name === 'BlobPreconditionFailedError' || /already exists|precondition/i.test(error?.message || '')) throw new StateError('REVISION_CONFLICT', 'Another session saved newer data. Reload before saving your changes.', 409);
      throw new StateError('SAVE_FAILED', 'The change could not be confirmed as saved. Reload before trying again.', 503);
    }
  }
  return { configured, durable: configured, read, write };
}

export const newId = () => randomUUID();
