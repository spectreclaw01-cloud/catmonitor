// Route old bookmarks through the same function that owns the control sessions.
// A redirect never signs in, dispatches a device command, or accepts a POST.
export function legacyReadRedirect(provider) {
  return (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ readOnly: true, error: { code: 'METHOD_NOT_ALLOWED', message: 'This is a read-only route.' } });
    }
    const query = new URL(req.url, 'https://bridge.local').searchParams;
    query.set('provider', provider);
    if (!query.has('view')) query.set('view', 'summary');
    res.setHeader('Location', `/api/control?${query}`);
    return res.status(307).end();
  };
}
