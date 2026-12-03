(() => {
  'use strict';
  const privateView = document.getElementById('private-dashboard');
  const status = document.getElementById('session-status');
  const statusText = document.getElementById('session-status-text');
  const retry = document.getElementById('session-retry');
  const logout = document.getElementById('session-sign-out');
  let authenticated = false;
  let leaving = false;
  let signingOut = false;
  let csrfToken = null;
  let expiresAt = 0;
  let expiryTimer = null;
  let checking = null;
  let ready;
  let lastCheck = 0;
  let provider = 'google';
  const sessionChannel = typeof window.BroadcastChannel === 'function' ? new window.BroadcastChannel('catmonitor.session') : null;

  function mask(message = 'Checking your private session…') {
    privateView.hidden = true;
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    status.hidden = false;
    statusText.textContent = message;
    retry.hidden = true;
  }

  function sessionError() {
    const error = new Error('Sign in to continue to your private dashboard.');
    error.status = 401;
    return error;
  }

  function expire(destination = null) {
    if (leaving) return;
    leaving = true;
    authenticated = false;
    csrfToken = null;
    window.clearTimeout(expiryTimer);
    mask('Opening your private sign-in…');
    window.dispatchEvent(new CustomEvent('catmonitor:signed-out'));
    const message = document.createElement('p');
    message.className = 'session-leaving';
    message.textContent = 'Opening your private sign-in…';
    document.body.replaceChildren(message);
    const target = provider === 'cloudflare' ? (destination === '/cdn-cgi/access/logout' ? destination : '/') : '/login.html';
    window.location.replace(target);
  }

  function requireAuthenticated() {
    if (expiresAt && Date.now() >= expiresAt) expire();
    if (!authenticated || leaving || signingOut) throw sessionError();
  }

  function checkResponse(response) {
    if (response.status === 401) {
      expire();
      throw sessionError();
    }
    requireAuthenticated();
  }

  async function fetchAuth(path, options = {}) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      return await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...options, signal: controller.signal });
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function checkSession() {
    if (leaving || signingOut) return Promise.resolve(false);
    if (checking) return checking;
    authenticated = false;
    mask();
    checking = (async () => {
      try {
        const response = await fetchAuth('/api/auth?action=session');
        const body = await response.json();
        if (body.provider === 'cloudflare') provider = 'cloudflare';
        if (response.status === 401) { expire(); return false; }
        if (response.ok && body.ok === true && body.authenticated === false) { expire(); return false; }
        if (!response.ok || body.ok !== true || body.authenticated !== true || typeof body.csrfToken !== 'string' || !body.csrfToken) throw new Error('Session unavailable');
        if (leaving || signingOut) return false;
        const expiry = Date.parse(body.expiresAt);
        if (!Number.isFinite(expiry) || expiry <= Date.now()) { expire(); return false; }
        csrfToken = body.csrfToken;
        expiresAt = expiry;
        authenticated = true;
        lastCheck = Date.now();
        logout.title = typeof body.user?.email === 'string' ? 'Sign out of ' + body.user.email : 'Sign out';
        logout.disabled = false;
        privateView.hidden = false;
        status.hidden = true;
        window.clearTimeout(expiryTimer);
        expiryTimer = window.setTimeout(expire, Math.min(2147483647, Math.max(0, expiresAt - Date.now())));
        return true;
      } catch {
        if (!leaving) {
          mask('Your session could not be verified. Your dashboard remains hidden until you reconnect.');
          retry.textContent = 'Retry connection';
          retry.hidden = false;
        }
        return false;
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  async function signOut() {
    if (leaving || signingOut) return;
    signingOut = true;
    authenticated = false;
    logout.disabled = true;
    window.clearTimeout(expiryTimer);
    mask('Signing you out…');
    try {
      const response = await fetchAuth('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CatMonitor-Action': 'logout' },
        body: JSON.stringify({ action: 'logout', csrfToken }),
      });
      if (response.status === 401) { sessionChannel?.postMessage({ type: 'signed-out' }); expire('/cdn-cgi/access/logout'); return; }
      const body = await response.json();
      if (!response.ok || body.ok !== true || body.authenticated !== false) throw new Error('Logout unconfirmed');
      if (provider === 'cloudflare' && body.redirectTo !== '/cdn-cgi/access/logout') throw new Error('Logout unconfirmed');
      sessionChannel?.postMessage({ type: 'signed-out' });
      expire(body.redirectTo);
    } catch {
      mask('Sign-out could not be confirmed. Your dashboard is hidden. Reconnect and try signing out again.');
      retry.textContent = 'Try signing out again';
      retry.hidden = false;
    } finally {
      signingOut = false;
    }
  }

  window.CatMonitorSession = {
    get ready() { return ready; },
    get authenticated() { return authenticated && !leaving && !signingOut; },
    requireAuthenticated,
    checkResponse,
    expire,
  };
  logout.addEventListener('click', signOut);
  retry.addEventListener('click', () => {
    if (retry.textContent === 'Try signing out again') signOut();
    else window.location.reload();
  });
  window.addEventListener('pagehide', () => {
    authenticated = false;
    mask();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !leaving) ready = checkSession();
  });
  window.addEventListener('focus', () => {
    if (!leaving && !signingOut && Date.now() - lastCheck > 60000) ready = checkSession();
  });
  sessionChannel?.addEventListener('message', event => {
    if (event.data?.type === 'signed-out') expire('/cdn-cgi/access/logout');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !leaving && !signingOut && Date.now() - lastCheck > 60000) ready = checkSession();
  });
  ready = checkSession();
})();
