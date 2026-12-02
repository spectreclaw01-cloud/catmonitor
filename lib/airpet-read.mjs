import { getSession, request, items, summarizeDevice, safeObject, configurationSummary } from './airpet.mjs';

const VIEWS = new Set(['summary', 'devices', 'cats', 'status', 'records', 'config']);
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Read-only endpoint' });
  const query = new URL(req.url, 'https://bridge.local').searchParams;
  const view = query.get('view') || 'summary';
  if (!VIEWS.has(view)) return res.status(400).json({ error: 'Unknown view' });
  if (view === 'config') return res.json({ readOnly: true, configuration: configurationSummary() });
  try {
    const session = await getSession();
    if (!session.authenticated) return res.status(session.paused ? 503 : 502).json({
      authenticated: false, configured: session.configured !== false, attempts: session.attempts,
      ...(session.paused ? { paused: true, error: session.error } : {}),
      checkedAt: new Date().toISOString()
    });
    const result = await request('/user-service-rest/v2/robot/common/device/list', { token: session.token });
    if ([401, 403].includes(result.status)) return res.status(502).json({ authenticated: false, readOnly: true,
      error: { code: 'SESSION_EXPIRED', message: 'The AIRPET session expired. Refresh to reconnect.' }, checkedAt: new Date().toISOString() });
    const devices = items(result.data);
    const base = { authenticated: true, accountType: session.accountType, attempts: session.attempts,
      deviceStatus: result.status, deviceCode: result.code, deviceCount: devices.length,
      checkedAt: new Date().toISOString(), readOnly: true };
    if (view === 'summary' || view === 'devices') return res.json({ ...base,
      devices: devices.map(summarizeDevice),
      ...(view === 'devices' ? { details: safeObject(result.data) } : {})
    });
    if (view === 'cats') {
      const cats = await request('/catbox-server/web/cat/info', { token: session.token });
      return res.json({ ...base, catStatus: cats.status, catCode: cats.code,
        cats: safeObject(cats.data), catCount: items(cats.data).length });
    }
    const index = Number(query.get('device') || 0);
    if (!Number.isInteger(index) || index < 0 || index >= devices.length) return res.status(404).json({ ...base, error: 'Device not found' });
    const device = devices[index];
    const serial = device.serialNumber;
    if (!serial) return res.status(502).json({ ...base, error: 'Device serial unavailable', device: summarizeDevice(device, index) });
    if (view === 'records') {
      const records = await request('/catbox-server/web/box/record/new', { token: session.token, method: 'POST',
        body: { serialNumber: serial, eventTime: '0', messageType: 0, size: 50 } });
      const list = items(records.data);
      const offset = Math.min(45, Math.max(0, Number(query.get('offset')) || 0));
      return res.json({ ...base, status: records.status, code: records.code, recordCount: list.length,
        offset, records: safeObject(list.slice(offset, offset + 5)),
        responseFields: records.data && !Array.isArray(records.data) ? Object.keys(records.data) : [],
        note: 'Bounded vendor history; visit events do not identify urine versus stool.' });
    }
    const sn = encodeURIComponent(serial);
    const paths = {
      online: `/v1/ubtechinc-im-manager/im/online/device/?sn=${sn}`,
      config: `/catbox-server/box/config/allConfig?serialNumber=${sn}`,
      useTimes: `/catbox-server/box/config/box-use-times/?serialNumber=${sn}`,
      deodorant: `/catbox-server/app/deodorant-block/status?serialNumber=${sn}`
    };
    const status = Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([name, path]) => {
      try { const value = await request(path, { token: session.token });
        return [name, { status: value.status, code: value.code, data: safeObject(value.data) }];
      } catch { return [name, { error: 'Upstream request failed' }]; }
    })));
    return res.json({ ...base, device: summarizeDevice(device, index), status });
  } catch {
    return res.status(502).json({ error: 'AIRPET upstream request failed', checkedAt: new Date().toISOString() });
  }
}
