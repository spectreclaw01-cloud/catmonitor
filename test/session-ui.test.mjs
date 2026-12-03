import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../session.js', import.meta.url), 'utf8');
const signedIn = () => ({ ok: true, configured: true, authenticated: true, csrfToken: 'example-session-csrf', expiresAt: new Date(Date.now() + 3600000).toISOString(), user: { email: 'owner@example.test' } });
function element() { return { hidden: true, disabled: true, textContent: '', title: '', events: new Map(), addEventListener(type, listener) { this.events.set(type, listener); } }; }
function setup(replies) {
  const nodes = Object.fromEntries(['private-dashboard', 'session-status', 'session-status-text', 'session-retry', 'session-sign-out'].map(id => [id, element()]));
  const requests = [], redirects = [], events = new Map(), timers = new Map();
  let bodyCleared = false, nextTimer = 0;
  const window = {
    location: { replace: url => redirects.push(url), reload() {} },
    setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener: (type, listener) => events.set(type, listener),
    dispatchEvent: event => events.get(event.type)?.(event),
  };
  const context = vm.createContext({
    window, AbortController, CustomEvent: class { constructor(type) { this.type = type; } },
    document: { getElementById: id => nodes[id], querySelectorAll: () => [], addEventListener() {}, createElement: element, body: { replaceChildren() { bodyCleared = true; } }, visibilityState: 'visible' },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const next = await replies.shift();
      if (!next) throw new Error('Unexpected network request');
      if (next instanceof Error) throw next;
      const { status = 200, body } = next;
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    },
  });
  new vm.Script(source).runInContext(context);
  return { nodes, requests, redirects, events, timers, session: window.CatMonitorSession, bodyCleared: () => bodyCleared };
}

test('dashboard remains hidden until its session is verified; logout uses CSRF and removes private content', async () => {
  let release;
  const f = setup([new Promise(resolve => { release = resolve; }), { body: { ok: true, authenticated: false } }]);
  assert.equal(f.nodes['private-dashboard'].hidden, true);
  assert.throws(() => f.session.requireAuthenticated());
  release({ body: signedIn() });
  assert.equal(await f.session.ready, true);
  assert.equal(f.nodes['private-dashboard'].hidden, false);
  assert.equal(f.requests[0].url, '/api/auth?action=session');
  await f.nodes['session-sign-out'].events.get('click')();
  assert.equal(f.requests[1].url, '/api/auth');
  assert.equal(f.requests[1].options.credentials, 'same-origin');
  assert.equal(f.requests[1].options.headers['X-CatMonitor-Action'], 'logout');
  assert.deepEqual(JSON.parse(f.requests[1].options.body), { action: 'logout', csrfToken: 'example-session-csrf' });
  assert.equal(f.bodyCleared(), true);
  assert.deepEqual(f.redirects, ['/login.html']);
  assert.throws(() => f.session.requireAuthenticated());
});

test('back navigation cannot reveal a cached dashboard before rechecking authentication', async () => {
  let release;
  const f = setup([{ body: signedIn() }, new Promise(resolve => { release = resolve; })]);
  await f.session.ready;
  f.events.get('pagehide')({ persisted: true });
  assert.equal(f.nodes['private-dashboard'].hidden, true);
  f.events.get('pageshow')({ persisted: true });
  assert.equal(f.nodes['private-dashboard'].hidden, true);
  release({ body: { ok: true, configured: true, authenticated: false } });
  assert.equal(await f.session.ready, false);
  assert.equal(f.bodyCleared(), true);
  assert.deepEqual(f.redirects, ['/login.html']);
});

test('API authorization failure immediately hides data and stops further actions', async () => {
  const f = setup([{ body: signedIn() }]);
  await f.session.ready;
  assert.throws(() => f.session.checkResponse({ status: 401 }), error => error.status === 401);
  assert.equal(f.bodyCleared(), true);
  assert.equal(f.session.authenticated, false);
  assert.deepEqual(f.redirects, ['/login.html']);
  assert.throws(() => f.session.requireAuthenticated());
});

test('a failed logout remains masked and does not pretend the cookie was cleared', async () => {
  const f = setup([{ body: signedIn() }, new Error('Offline')]);
  await f.session.ready;
  await f.nodes['session-sign-out'].events.get('click')();
  assert.equal(f.nodes['private-dashboard'].hidden, true);
  assert.equal(f.nodes['session-retry'].textContent, 'Try signing out again');
  assert.equal(f.nodes['session-retry'].hidden, false);
  assert.equal(f.session.authenticated, false);
  assert.deepEqual(f.redirects, []);
});

test('both dashboard request helpers stop at HTTP 401 before reading a response body', async () => {
  const cases = [
    { file: '../index.html', prefix: 'async function api(', args: ['/api/control'] },
    { file: '../catmonitor.js', prefix: 'async function request(', args: ['/api/catmonitor', { operation: 'example' }] },
  ];
  for (const entry of cases) {
    const f = setup([{ body: signedIn() }]);
    await f.session.ready;
    let bodyReads = 0;
    const helperSource = readFileSync(new URL(entry.file, import.meta.url), 'utf8').split('\n').map(line => line.trim()).find(line => line.startsWith(entry.prefix));
    assert.ok(helperSource, 'Locate the actual dashboard request helper');
    const context = vm.createContext({
      window: { CatMonitorSession: f.session }, AbortController, setTimeout, clearTimeout,
      sharedReadPath: path => path,
      fetch: async () => ({ status: 401, ok: false, json: async () => { bodyReads++; throw new Error('Must not parse an unauthorized body'); } }),
    });
    const helper = new vm.Script('(' + helperSource + ')').runInContext(context);
    await assert.rejects(() => helper(...entry.args), error => error.status === 401);
    assert.equal(bodyReads, 0);
    assert.deepEqual(f.redirects, ['/login.html']);
  }
});

test('Cloudflare logout uses only the same-origin Access logout path', async () => {
  const f = setup([{ body: { ...signedIn(), provider: 'cloudflare' } }, { body: { ok: true, authenticated: false, redirectTo: '/cdn-cgi/access/logout' } }]);
  await f.session.ready;
  await f.nodes['session-sign-out'].events.get('click')();
  assert.deepEqual(f.redirects, ['/cdn-cgi/access/logout']);
  assert.equal(f.bodyCleared(), true);
});

test('Cloudflare session loss returns to the Access-protected root and rejects external logout redirects', async () => {
  const expired = setup([{ status: 401, body: { ok: false, authenticated: false, provider: 'cloudflare', loginUrl: '/' } }]);
  await expired.session.ready;
  assert.deepEqual(expired.redirects, ['/']);
  const invalid = setup([{ body: { ...signedIn(), provider: 'cloudflare' } }, { body: { ok: true, authenticated: false, redirectTo: 'https://untrusted.example' } }]);
  await invalid.session.ready;
  await invalid.nodes['session-sign-out'].events.get('click')();
  assert.deepEqual(invalid.redirects, []);
  assert.equal(invalid.nodes['private-dashboard'].hidden, true);
});
