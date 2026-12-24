// Spotify sign-in (PKCE: no client secret). The settings it uses are read in presets.js.
const REDIRECT = location.origin + '/';
const SCOPES = 'playlist-read-private playlist-read-collaborative user-library-read user-read-playback-state user-modify-playback-state playlist-modify-private playlist-modify-public user-library-modify';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';

// The genre on screen. Each tab has its own, so two tabs can differ.
let genre = null;
// Each genre has its own copy of these, under `g:<id>:<key>`. Everything else is shared by all genres.
const PER_GENRE = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps',
  'found', 'undo', 'stamps', 'ready'];
// Where a key is saved, or null when it belongs to a genre and there is none: then nothing is read or written.
// OLD (takeover.js) is the plain keys saved before there were genres.
const at = (k, g) => !PER_GENRE.includes(k) || g === OLD ? k : g ? `g:${g}:${k}` : null;

const load = (k, d, g = genre) => {
  const key = at(k, g);
  try { return (key && JSON.parse(localStorage.getItem(key))) ?? d; } catch { return d; }
};
// Only real changes count, so an untouched device never overwrites a newer one.
const save = (k, v, g = genre) => {
  const key = at(k, g);
  if (!key) return;
  const text = JSON.stringify(v);
  const old = localStorage.getItem(key);
  if (old === text || (old === null && text === '[]')) return; // an empty new device has nothing to say
  localStorage.setItem(key, text);
  if (SYNCED.includes(k)) stamp(k, g);
};
const forget = (k, g = genre) => { const key = at(k, g); if (key) localStorage.removeItem(key); };
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => b64(crypto.getRandomValues(new Uint8Array(48)));

async function login() {
  const verifier = random(), state = random();
  sessionStorage.setItem('verifier', verifier);
  sessionStorage.setItem('state', state);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES,
    state, code_challenge_method: 'S256', code_challenge: b64(hash)
  });
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST', body: new URLSearchParams({ client_id: CLIENT_ID, ...params }), signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const err = new Error('Spotify sign-in failed: ' + (data.error_description || res.status));
    err.code = data.error;
    err.status = res.status;
    throw err;
  }
  return data;
}

function keepTokens(data, old) {
  save('tokens', {
    access: data.access_token,
    refresh: data.refresh_token || old?.refresh,
    expiresAt: Date.now() + data.expires_in * 1000,
    authAt: old?.authAt || Date.now(),
    scope: data.scope || old?.scope
  });
}

async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', '/');
  if (q.has('error')) throw new Error('Sign-in cancelled.');
  if (q.get('state') !== sessionStorage.getItem('state')) throw new Error('Sign-in check failed. Try again.');
  localStorage.removeItem('me'); // may be someone else now
  keepTokens(await tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT,
    code_verifier: sessionStorage.getItem('verifier')
  }));
}

// `stale` is an access token Spotify just rejected.
function refresh(stale) {
  return navigator.locks.request('refresh', async () => {
    const t = load('tokens');
    if (!t) throw Object.assign(new Error('Signed out.'), { code: 'invalid_grant' });
    // Another tab may have refreshed while we waited.
    if (t.access !== stale && t.expiresAt - Date.now() > 60000) return t.access;
    try {
      keepTokens(await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh }), t);
    } catch (e) {
      if (e.code === 'invalid_grant') logout();
      throw e;
    }
    return load('tokens').access;
  });
}

async function getToken() {
  const t = load('tokens');
  return t && t.expiresAt - Date.now() > 60000 ? t.access : refresh();
}

function logout() { localStorage.removeItem('tokens'); localStorage.removeItem('me'); }
