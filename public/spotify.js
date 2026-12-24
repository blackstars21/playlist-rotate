// Spotify Web API calls.
const API = 'https://api.spotify.com/v1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// When Spotify names a long wait, remember it and send nothing of that kind until it is over.
const MAX_WAIT = 30; // seconds; longer than this is not worth holding the screen for
const kind = url => new URL(url).pathname.split('/').slice(2, url.includes('/v1/me/') ? 4 : 3).join('/');
const slowDown = until => Object.assign(
  new Error(`Spotify asked to slow down. Try again in ${Math.ceil((until - Date.now()) / 60000)} min.`), { status: 429 });

async function api(method, path, body) {
  const url = path.startsWith('https://') ? path : API + path;
  const blocked = load('blocked', {})[kind(url)];
  if (blocked > Date.now()) throw slowDown(blocked);
  let token = await getToken(), refreshed = false, waits = 0;
  for (;;) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: 'Bearer ' + token },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000) // a stuck call must not freeze the app
    });
    if (res.ok) return res.json().catch(() => null); // player calls often return no JSON
    const error = (await res.json().catch(() => null))?.error;
    if (res.status === 401 && !refreshed) { refreshed = true; token = await refresh(token); continue; }
    if (res.status === 429) {
      const wait = Number(res.headers.get('Retry-After')) || 0; // the browser may not be shown it
      if (wait > MAX_WAIT) {
        const until = Date.now() + wait * 1000;
        save('blocked', { ...load('blocked', {}), [kind(url)]: until });
        throw slowDown(until);
      }
      if (error?.reason !== 'QUOTA_EXCEEDED' && waits++ < 3) {
        await sleep((wait || 2) * 1000);
        continue;
      }
    }
    const message = res.status === 429 ? 'Spotify limit reached. Try again later.' : `Spotify error ${res.status}: ${error?.message || 'unknown'}`;
    throw Object.assign(new Error(message), { status: res.status });
  }
}

async function getAll(path, onProgress) {
  const items = [];
  while (path) {
    const page = await api('GET', path);
    items.push(...page.items);
    onProgress?.(items.length, page.total);
    path = page.next;
  }
  return items;
}

// The Spotify app to play on: the active one, else any that accepts.
async function pickDevice() {
  const { devices } = await api('GET', '/me/player/devices');
  return devices.find(d => d.is_active && !d.is_restricted) || devices.find(d => !d.is_restricted);
}

// Returns false when no Spotify app is open to play on.
// `resume` is the context to continue instead of restarting.
async function play(body, shuffle, resume) {
  const device = await pickDevice();
  if (!device) return false;
  const on = '?device_id=' + encodeURIComponent(device.id);
  if (resume) {
    const now = await api('GET', '/me/player');
    if (now?.context?.uri === resume) {
      if (!now.is_playing) await api('PUT', '/me/player/play' + on);
      return true;
    }
  }
  await api('PUT', '/me/player/play' + on, body);
  try { await api('PUT', `/me/player/shuffle?state=${shuffle}&device_id=${encodeURIComponent(device.id)}`); } catch { /* music already plays */ }
  return true;
}
