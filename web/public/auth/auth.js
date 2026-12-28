// Passkey sign-in for the public hostname. Two modes:
//   /auth/?pair=<code>  add this device (the code comes from the QR shown on the computer)
//   /auth/              sign in with a passkey this device already has
(() => {
  const { startRegistration, startAuthentication, browserSupportsWebAuthn } = window.SimpleWebAuthnBrowser;
  const $ = (id) => document.getElementById(id);
  // The pairing code comes in the query (?pair=); older links carried it after '#'.
  const readCode = () => new URLSearchParams(location.search).get('pair') || new URLSearchParams(location.hash.slice(1)).get('pair');
  let code = readCode();
  const nextParam = new URLSearchParams(location.search).get('next') || '/';
  // Only same-site paths: never an open redirect.
  const next = /^\/(?!\/)[^\s\\]*$/.test(nextParam) && !nextParam.startsWith('/auth') ? nextParam : '/';

  const say = (text, error = false) => { $('msg').textContent = text; $('msg').className = error ? 'error' : ''; };

  async function post(path, body) {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    return j;
  }

  async function deviceName() {
    try {
      const v = await navigator.userAgentData?.getHighEntropyValues?.(['model', 'platform']);
      const model = v?.model || v?.platform;
      if (model) return `${model}${/Edg\//.test(navigator.userAgent) ? ' Edge' : /Chrome\//.test(navigator.userAgent) ? ' Chrome' : ''}`;
    } catch { /* not offered */ }
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android phone';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows PC';
    if (/Linux/.test(ua)) return 'Linux PC';
    return 'Device';
  }

  async function signIn() {
    const { ceremony, options } = await post('/auth/api/login/options', {});
    const response = await startAuthentication({ optionsJSON: options });
    say('Checking…');
    await post('/auth/api/login/verify', { ceremony, response });
    // A link opened while signed out keeps where it pointed inside the app (#/s/..., #/new?context=...).
    location.replace(next + (location.hash.startsWith('#/') ? location.hash : ''));
  }

  async function addDevice() {
    const { ceremony, options } = await post('/auth/api/pair/options', { code });
    const response = await startRegistration({ optionsJSON: options });
    say('Saving…');
    await post('/auth/api/pair/verify', { ceremony, response, name: await deviceName() });
    // The code is single use; keep it out of history either way.
    history.replaceState(null, '', '/auth/');
    location.replace('/');
    return;
  }

  function render() {
    $('first').hidden = !!code;
    $('title').textContent = code ? 'Add this device' : 'Switchboard';
    $('lead').textContent = code
      ? 'Create a passkey on this device. After this, signing in is a fingerprint or screen lock.'
      : "Sign in with this device's passkey (fingerprint or screen lock).";
    $('go').textContent = code ? 'Create passkey' : 'Sign in with passkey';
  }
  render();
  // A link opened from another app (Discord, mail) arrives without the session cookie, which is
  // SameSite=Strict, so the server sends a signed-in device here too. From this page the cookie
  // does go: ask once and, when signed in, go straight on to the link. The stamp in sessionStorage
  // stops a loop if the cookie still does not travel on that navigation (2026-11-08).
  async function alreadySignedIn() {
    if (code) return false;
    try {
      if (Date.now() - Number(sessionStorage.getItem('sb-pass') || 0) < 15000) return false;
      const r = await fetch('/', { redirect: 'manual', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      // A pairing link may have arrived (hashchange) while this was out: that flow wins.
      if (code || r.type === 'opaqueredirect' || !r.ok) return false;
      sessionStorage.setItem('sb-pass', String(Date.now()));
      location.replace(next + (location.hash.startsWith('#/') ? location.hash : ''));
      return true;
    } catch {
      return false;
    }
  }
  // A link opened into a tab that already shows this page only changes the '#' part.
  window.addEventListener('hashchange', () => { code = readCode(); render(); say(''); });
  $('go').disabled = true;
  alreadySignedIn().then((passed) => {
    if (passed) return;
    if (!browserSupportsWebAuthn()) say('This browser does not support passkeys.', true);
    else $('go').disabled = false;
  });
  $('go').addEventListener('click', async () => {
    $('go').disabled = true;
    say(code ? 'Follow the prompt on this device…' : 'Use your fingerprint or screen lock…');
    try {
      await (code ? addDevice() : signIn());
    } catch (e) {
      const m = String(e?.message || e);
      // A device with no passkey for this site reports the same "not allowed" as a cancel.
      say(/NotAllowed|cancel|timed out/i.test(m)
        ? (code ? 'Cancelled. Try again.' : 'No passkey for Switchboard on this device yet, or it was cancelled. If this device is new, pair it first (see below).')
        : m, true);
      $('go').disabled = false;
    }
  });
})();
