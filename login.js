(() => {
  'use strict';

  const AUTH_ENDPOINT = '/api/auth';
  const GOOGLE_SCRIPT = 'https://accounts.google.com/gsi/client';
  const byId = id => document.getElementById(id);
  const controls = byId('sign-in-controls');
  const buttonHost = byId('google-button');
  const status = byId('login-status');
  const retry = byId('login-retry');
  const emailContinue = byId('email-continue');
  const systemAppearance = window.matchMedia('(prefers-color-scheme: dark)');
  let googleReady = false;
  let signingIn = false;
  let csrfToken = null;
  let buttonWidth = 0;

  function renderGoogleButton() {
    if (!googleReady || signingIn || buttonHost.hidden) return;
    buttonWidth = Math.max(200, Math.min(360, Math.floor(buttonHost.clientWidth)));
    buttonHost.replaceChildren();
    window.google.accounts.id.renderButton(buttonHost, {
      type: 'standard',
      theme: document.documentElement.dataset.theme === 'night' ? 'filled_black' : 'outline',
      size: 'large',
      text: 'continue_with',
      shape: 'pill',
      width: buttonWidth,
      logo_alignment: 'left',
    });
  }

  function applyTheme(choice, persist = true) {
    if (!['light', 'night', 'system'].includes(choice)) choice = 'night';
    const theme = choice === 'system' ? (systemAppearance.matches ? 'night' : 'light') : choice;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.themeChoice = choice;
    byId('theme-color').content = theme === 'night' ? '#111b2a' : '#f8f5f0';
    document.querySelectorAll('[data-theme-choice]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.themeChoice === choice));
    });
    if (persist) {
      try { window.localStorage.setItem('catmonitor.theme', choice); } catch {}
    }
    renderGoogleButton();
  }

  let savedTheme = 'night';
  try { savedTheme = window.localStorage.getItem('catmonitor.theme') || savedTheme; } catch {}
  applyTheme(savedTheme, false);
  document.querySelectorAll('[data-theme-choice]').forEach(button => {
    button.addEventListener('click', () => applyTheme(button.dataset.themeChoice));
  });
  systemAppearance.addEventListener('change', () => {
    if (document.documentElement.dataset.themeChoice === 'system') applyTheme('system', false);
  });
  window.addEventListener('resize', () => {
    const width = Math.max(200, Math.min(360, Math.floor(buttonHost.clientWidth)));
    if (width !== buttonWidth) renderGoogleButton();
  });

  function setStatus(message, { busy = false, error = false, retryLabel = '' } = {}) {
    status.textContent = message;
    status.classList.toggle('error', error);
    controls.setAttribute('aria-busy', String(busy));
    retry.hidden = !retryLabel;
    retry.textContent = retryLabel || 'Try again';
  }

  async function authRequest(options = {}) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(AUTH_ENDPOINT, {
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        ...options,
        signal: controller.signal,
      });
      const body = await response.json();
      return { response, body };
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function loadGoogle() {
    if (window.google?.accounts?.id) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GOOGLE_SCRIPT;
      script.async = true;
      const timeout = window.setTimeout(() => {
        script.remove();
        reject(new Error('Google sign-in could not load.'));
      }, 12000);
      script.onload = () => {
        window.clearTimeout(timeout);
        if (window.google?.accounts?.id) resolve();
        else reject(new Error('Google sign-in is unavailable.'));
      };
      script.onerror = () => {
        window.clearTimeout(timeout);
        script.remove();
        reject(new Error('Google sign-in could not load.'));
      };
      document.head.append(script);
    });
  }

  async function signIn(googleResponse) {
    if (signingIn || !csrfToken || typeof googleResponse?.credential !== 'string' || !googleResponse.credential) return;
    signingIn = true;
    buttonHost.setAttribute('aria-disabled', 'true');
    setStatus('Checking your household access…', { busy: true });
    try {
      const { response, body } = await authRequest({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CatMonitor-Action': 'login' },
        body: JSON.stringify({ action: 'login', credential: googleResponse.credential, csrfToken }),
      });
      // Only the server can authorize access. Never decode a Google token or
      // choose a destination from query parameters or response-provided URLs.
      if (response.ok && body.ok === true && body.authenticated === true) {
        csrfToken = null;
        setStatus('You’re home. Opening your dashboard…', { busy: true });
        window.location.replace('/');
        return;
      }
      buttonHost.hidden = true;
      csrfToken = null;
      if (response.status === 403) {
        setStatus('This account could not be approved for this private dashboard. Please try an approved household account.', {
          error: true, retryLabel: 'Try another account',
        });
      } else {
        setStatus('Your sign-in could not be completed. Please start again.', { error: true, retryLabel: 'Try again' });
      }
    } catch {
      buttonHost.hidden = true;
      csrfToken = null;
      setStatus('We couldn’t finish signing you in. Check your connection and try again.', { error: true, retryLabel: 'Try again' });
    } finally {
      signingIn = false;
      buttonHost.removeAttribute('aria-disabled');
    }
  }

  async function prepareSignIn() {
    setStatus('Preparing your private sign-in…', { busy: true });
    try {
      const { response, body } = await authRequest();
      if (response.ok && body.ok === true && body.authenticated === true) {
        setStatus('You’re signed in. Opening your dashboard…', { busy: true });
        window.location.replace('/');
        return;
      }
      if (body.provider === 'cloudflare' && body.loginUrl === '/') {
        byId('login-intro').textContent = 'Continue with your approved Gmail address. A sign-in code will be sent to your inbox.';
        byId('privacy-copy').textContent = 'A one-time code verifies your email address. CatMonitor does not access your Gmail inbox.';
        emailContinue.hidden = false;
        buttonHost.hidden = true;
        setStatus('Only approved household email addresses can continue.');
        return;
      }
      if (!response.ok || body.ok !== true || body.configured !== true ||
          typeof body.googleClientId !== 'string' || !body.googleClientId ||
          typeof body.nonce !== 'string' || !body.nonce ||
          typeof body.csrfToken !== 'string' || !body.csrfToken) {
        setStatus('Private sign-in is temporarily unavailable. Your dashboard remains protected.', {
          error: true, retryLabel: 'Try again',
        });
        return;
      }
      csrfToken = body.csrfToken;
      byId('login-intro').textContent = 'Sign in with an approved Google account to open your dashboard.';
      byId('privacy-copy').textContent = 'Google sign-in only verifies your identity. CatMonitor does not access your Gmail inbox.';
      await loadGoogle();
      window.google.accounts.id.initialize({
        client_id: body.googleClientId,
        nonce: body.nonce,
        callback: signIn,
        ux_mode: 'popup',
        auto_select: false,
        button_auto_select: false,
        context: 'signin',
      });
      googleReady = true;
      buttonHost.hidden = false;
      renderGoogleButton();
      setStatus('Only approved household accounts can continue.');
    } catch {
      csrfToken = null;
      buttonHost.hidden = true;
      setStatus('Google sign-in couldn’t load. Check your connection and allow Google sign-in, then try again.', {
        error: true, retryLabel: 'Try again',
      });
    }
  }

  // A new page creates a fresh server challenge and never reuses an ID token.
  retry.addEventListener('click', () => window.location.reload());
  emailContinue.addEventListener('click', () => window.location.replace('/'));
  prepareSignIn();
})();
