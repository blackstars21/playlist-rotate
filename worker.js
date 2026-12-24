// Files in public/ are served first; only other paths reach this code.
const SYNCED = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps'];

const read = async (env, user) => {
  const row = await env.DB.prepare('SELECT data FROM state WHERE user = ?').bind(user).first();
  return row ? JSON.parse(row.data) : {};
};
const write = (env, user, data) => env.DB.prepare('INSERT INTO state (user, data) VALUES (?1, ?2) ON CONFLICT(user) DO UPDATE SET data = ?2')
  .bind(user, JSON.stringify(data)).run();

// These grow on both devices, so they are joined entry by entry: an old copy never erases the other device's.
// A removed entry is saved as `false`, not left out. The number is how many of the newest are kept.
const JOINED = { keeps: 2000, filed: 300, judged: Infinity };
function join(key, older, newer) {
  if (Array.isArray(older) && Array.isArray(newer)) return [...new Set([...older, ...newer])];
  if (!older || !newer || typeof older !== 'object' || typeof newer !== 'object') return newer;
  const missing = Object.entries(older).filter(([k]) => !Object.hasOwn(newer, k));
  return Object.fromEntries([...missing, ...Object.entries(newer)].slice(-JOINED[key]));
}

// Asking Spotify who you are uses its limit, so a token proven to be the owner's is trusted for an hour
// (the longest it lives). Only a hash of it is kept, and refusals are never remembered.
// The 'proof' row cannot clash with the owner's row.
async function isOwner(auth, env) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth));
  const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const proven = await read(env, 'proof');
  if (proven[hash] > Date.now()) return 200;
  const me = await fetch('https://api.spotify.com/v1/me', { headers: { Authorization: auth } });
  if (me.status === 429) return 429;
  if (!me.ok || (await me.json()).id !== env.OWNER) return 403;
  const live = Object.entries(proven).filter(([, until]) => until > Date.now());
  await write(env, 'proof', Object.fromEntries([...live, [hash, Date.now() + 3600000]]));
  return 200;
}

// No owner set, or still the example text: nobody gets in.
const ownerSet = id => typeof id === 'string' && /^[^\s<>]+$/.test(id) && !/^YOUR_/i.test(id);

// Shared memory. You prove who you are with your Spotify sign-in; only the owner gets in.
async function sync(request, env) {
  if (!ownerSet(env.OWNER)) return new Response('Not set up', { status: 403 });
  const status = await isOwner(request.headers.get('Authorization') || '', env);
  if (status !== 200) return new Response(status === 429 ? 'Busy' : 'Not allowed', { status });
  const text = await request.text();
  if (text.length > 500000) return new Response('Too big', { status: 413 });
  let mine;
  try { mine = JSON.parse(text); } catch { return new Response('Bad request', { status: 400 }); }
  const stored = await read(env, env.OWNER);
  let changed = false;
  for (const k of SYNCED) {
    if (typeof mine?.[k]?.t !== 'number') continue;
    // A device still showing older finds must not put them back over newer ones ('batch' comes before 'batchAt').
    if (k === 'batch' && (mine.batchAt?.v || 0) < (stored.batchAt?.v || 0)) continue;
    const was = stored[k], sent = mine[k], newer = !was || sent.t > was.t;
    if (!newer && !JOINED[k]) continue;
    const v = was && JOINED[k] ? (newer ? join(k, was.v, sent.v) : join(k, sent.v, was.v)) : sent.v;
    if (!newer && JSON.stringify(v) === JSON.stringify(was.v)) continue;
    stored[k] = { v, t: newer ? sent.t : was.t };
    changed = true;
  }
  if (changed) await write(env, env.OWNER, stored);
  return Response.json(stored);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/sync' && request.method === 'POST') return sync(request, env);
    // Deezer does not allow browser calls, so three read-only lookups pass through here.
    const [, root, kind, arg] = url.pathname.split('/');
    let target = null;
    if (request.method === 'GET' && root === 'deezer') {
      const q = url.searchParams.get('q');
      if (kind === 'search' && q && q.length <= 60) target = 'search/artist?limit=5&q=' + encodeURIComponent(q);
      if (kind === 'related' && /^\d{1,12}$/.test(arg)) target = `artist/${arg}/related?limit=15`;
      if (kind === 'top' && /^\d{1,12}$/.test(arg)) target = `artist/${arg}/top?limit=30`;
    }
    if (!target) return new Response('Not found', { status: 404 });
    // Deezer reports "too busy" as 200 with an error inside, so only good answers are cached.
    const res = await fetch('https://api.deezer.com/' + target);
    const body = await res.text();
    let good = false;
    try { good = res.ok && !JSON.parse(body).error; } catch { /* not JSON */ }
    return new Response(body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': good ? 'private, max-age=86400' : 'no-store' }
    });
  }
};
