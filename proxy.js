import { next } from '@vercel/functions';
import { access, accessError } from './lib/access.mjs';

// Every other path, including alternate static filenames and all APIs, requires
// a verified household session. The private schedule has no HTTP route.
const PUBLIC_PATHS = new Set(['/login.html', '/login.js', '/login.css', '/assets/catmonitor-icon.svg', '/api/auth']);
const privateHeaders = {
  'Cache-Control': 'private, no-store', Vary: 'Cookie, Cf-Access-Jwt-Assertion', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin', 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
};
const loginHeaders = {
  ...privateHeaders,
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; img-src 'self' data: https://*.googleusercontent.com; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'self'",
};

export default async function proxy(request) {
  const url = new URL(request.url);
  let path;
  try { path = decodeURIComponent(url.pathname); }
  catch { return new Response('Not found.', { status: 404, headers: privateHeaders }); }
  // Server modules and build metadata are not application pages, including for
  // signed-in visitors. API routes use their canonical extensionless paths.
  if (/^\/(?:lib|test|node_modules)(?:\/|$)/.test(path) || /\.mjs$/.test(path) ||
      /^\/(?:package(?:-lock)?\.json|vercel\.json|proxy\.js|README\.md|\.env(?:\.[^/]*)?)$/.test(path)) {
    return new Response('Not found.', { status: 404, headers: privateHeaders });
  }
  if (PUBLIC_PATHS.has(url.pathname)) return next({ headers: url.pathname === '/login.html' ? loginHeaders : privateHeaders });
  try {
    await access.requireSession(request);
    return next({ headers: privateHeaders });
  } catch (error) {
    const result = accessError(error);
    if (url.pathname.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method)) {
      return Response.json(result.body, { status: result.status, headers: privateHeaders });
    }
    if (result.status === 401) {
      return new Response(null, { status: 303, headers: { ...privateHeaders, Location: new URL('/login.html', url.origin).href } });
    }
    return new Response('CatMonitor is private. Sign-in is unavailable or this address is not authorized.', { status: result.status, headers: { ...privateHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}
