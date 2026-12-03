import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../login.js', import.meta.url), 'utf8');
const ready = { ok: true, configured: true, authenticated: false, googleClientId: 'example.apps.googleusercontent.com', nonce: 'test-challenge', csrfToken: 'test-csrf' };

function element(hidden = false) {
  const attributes = new Map(), events = new Map(), classes = new Set();
  return {
    hidden, textContent: '', content: '', clientWidth: 300, dataset: {},
    attributes, events,
    classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
    setAttribute(name, value) { attributes.set(name, value); },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener(name, listener) { events.set(name, listener); },
    replaceChildren() {},
  };
}

async function setup(replies) {
  const nodes = Object.fromEntries(['sign-in-controls', 'google-button', 'login-status', 'login-retry', 'theme-color', 'email-continue', 'login-intro', 'privacy-copy'].map(id => [id, element(id === 'google-button' || id === 'login-retry' || id === 'email-continue')]));
  const requests = [], redirects = [], storageWrites = [], initializations = [], renders = [];
  const window = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    localStorage: { getItem: () => null, setItem: (...args) => storageWrites.push(args) },
    addEventListener() {}, setTimeout, clearTimeout,
    location: { replace: value => redirects.push(value), reload() {} },
    google: { accounts: { id: {
      initialize: options => initializations.push(options),
      renderButton: (host, options) => renders.push({ host, options }),
    } } },
  };
  const context = vm.createContext({
    window, AbortController,
    document: { getElementById: id => nodes[id], documentElement: { dataset: {} }, querySelectorAll: () => [] },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const next = replies.shift();
      if (!next) throw new Error('Unexpected network request');
      if (next instanceof Error) throw next;
      const { status = 200, body } = next;
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    },
  });
  new vm.Script(source).runInContext(context);
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, requests, redirects, storageWrites, initializations, renders };
}

test('Google identity uses the server nonce and only a successful server decision opens the dashboard', async () => {
  const f = await setup([{ body: ready }, { body: { ok: true, authenticated: true, redirect: 'https://untrusted.example' } }]);
  assert.equal(f.initializations.length, 1);
  assert.equal(f.initializations[0].nonce, ready.nonce);
  assert.equal(f.initializations[0].auto_select, false);
  assert.equal(f.renders[0].options.text, 'continue_with');
  await f.initializations[0].callback({ credential: 'example-google-credential' });
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(request => request.url === '/api/auth'), 'The sign-in page never reads private APIs');
  const options = f.requests[1].options;
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers['X-CatMonitor-Action'], 'login');
  assert.deepEqual(JSON.parse(options.body), { action: 'login', credential: 'example-google-credential', csrfToken: ready.csrfToken });
  assert.deepEqual(f.redirects, ['/'], 'A response or query cannot select a different redirect');
  assert.deepEqual(f.storageWrites, [], 'Credentials are never persisted in browser storage');
});

test('denied accounts stay on the sign-in page and do not reveal server error details', async () => {
  const f = await setup([{ body: ready }, { status: 403, body: { ok: false, error: { message: 'Private internal account details' } } }]);
  await f.initializations[0].callback({ credential: 'unapproved-google-credential' });
  assert.deepEqual(f.redirects, []);
  assert.equal(f.nodes['google-button'].hidden, true);
  assert.equal(f.nodes['login-retry'].hidden, false);
  assert.equal(f.nodes['login-retry'].textContent, 'Try another account');
  assert.doesNotMatch(f.nodes['login-status'].textContent, /Private internal/);
  assert.match(f.nodes['login-status'].textContent, /approved household account/);
  await f.initializations[0].callback({ credential: 'unapproved-google-credential' });
  assert.equal(f.requests.length, 2, 'A failed challenge cannot be reused');
});

test('missing configuration and incomplete server success both fail closed', async () => {
  const unavailable = await setup([{ status: 503, body: { ok: false, configured: false } }]);
  assert.equal(unavailable.initializations.length, 0);
  assert.deepEqual(unavailable.redirects, []);
  assert.equal(unavailable.nodes['google-button'].hidden, true);
  assert.match(unavailable.nodes['login-status'].textContent, /remains protected/);
  const denied = await setup([{ body: ready }, { status: 401, body: { ok: true, authenticated: true } }]);
  await denied.initializations[0].callback({ credential: 'invalid-google-credential' });
  assert.deepEqual(denied.redirects, [], 'HTTP failure cannot be turned into authorization by a response body');
});

test('an existing server-verified session opens home without initializing Google', async () => {
  const f = await setup([{ body: { ok: true, configured: true, authenticated: true } }]);
  assert.deepEqual(f.redirects, ['/']);
  assert.equal(f.initializations.length, 0);
  assert.equal(f.requests.length, 1);
});

test('Cloudflare email-code mode offers its canonical entry without pretending to be Google OAuth', async () => {
  const f = await setup([{ status: 401, body: { ok: false, authenticated: false, provider: 'cloudflare', loginUrl: '/' } }]);
  assert.equal(f.initializations.length, 0);
  assert.equal(f.nodes['google-button'].hidden, true);
  assert.equal(f.nodes['email-continue'].hidden, false);
  assert.match(f.nodes['login-intro'].textContent, /code will be sent/);
  f.nodes['email-continue'].events.get('click')();
  assert.deepEqual(f.redirects, ['/']);
});
