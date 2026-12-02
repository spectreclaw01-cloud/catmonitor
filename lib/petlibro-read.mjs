import { petlibro, PetlibroError } from './petlibro.mjs';

// Access is gated by Vercel deployment authentication, configured by the owner.
// This route never accepts device credentials, API paths, or mutation payloads.
export function createHandler(client = petlibro) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ readOnly: true, error: { code: 'METHOD_NOT_ALLOWED', message: 'Only read-only GET requests are supported.' } });
    }
    const query = new URL(req.url, 'https://bridge.local').searchParams;
    const view = query.get('view') || 'summary';
    if (!['summary', 'plans', 'history'].includes(view)) return res.status(400).json({ readOnly: true, error: { code: 'UNKNOWN_VIEW', message: 'View must be summary, plans, or history.' } });
    const deviceText = query.get('device') || '0';
    const offsetText = query.get('offset') || '0';
    if (!/^\d+$/.test(deviceText) || !/^\d+$/.test(offsetText)) return res.status(400).json({ readOnly: true, error: { code: 'INVALID_QUERY', message: 'Device and offset must be non-negative integers.' } });
    try {
      const result = view === 'summary' ? await client.getSummary()
        : view === 'plans' ? await client.getPlans(Number(deviceText))
          : await client.getHistory(Number(deviceText), Number(offsetText));
      return res.status(200).json(result);
    } catch (error) {
      const known = error instanceof PetlibroError;
      return res.status(known ? error.status : 502).json({
        readOnly: true, checkedAt: new Date().toISOString(),
        ...(['AUTH_FAILED', 'NOT_CONFIGURED'].includes(error?.code) ? { authenticated: false } : {}),
        error: { code: known ? error.code : 'UPSTREAM_ERROR', message: known ? error.message : 'PETLIBRO data could not be read.',
          ...(known && error.upstreamCode !== null ? { upstreamCode: error.upstreamCode } : {}) },
      });
    }
  };
}

export default createHandler();
