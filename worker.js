// Files in public/ are served first; only other paths reach this code.
const SYNCED = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps'];

// The one built-in genre, made in the browser from config.js. It is where the data from before genres goes.
const PRESET_IDS = ['first'];
const ID = /^[a-z0-9-]{1,40}$/;

// Rows: <OWNER> is everything saved before there were genres. It is never deleted, the move to genres only
// reads it, and the one thing that still writes it is a sync in the old shape, until `first` is opened.
// <OWNER>/genres is the list of genres, <OWNER>/g/<id> one genre's data, <OWNER>/backup/<id> what was copied over.
const listRow = env => `${env.OWNER}/genres`;
const genreRow = (env, id) => `${env.OWNER}/g/${id}`;
const backupRow = (env, id) => `${env.OWNER}/backup/${id}`;

const readText = async (env, user) => (await env.DB.prepare('SELECT data FROM state WHERE user = ?').bind(user).first())?.data ?? null;
const read = async (env, user) => JSON.parse(await readText(env, user) ?? '{}');
const write = (env, user, data) => env.DB.prepare('INSERT INTO state (user, data) VALUES (?1, ?2) ON CONFLICT(user) DO UPDATE SET data = ?2')
  .bind(user, JSON.stringify(data)).run();

// Changes a row only if nobody else changed it in between, so two devices at once cannot drop each other's work.
// `edit` changes the object in place and says whether it did.
async function change(env, user, edit) {
  for (let tries = 0; tries < 5; tries++) {
    const old = await readText(env, user);
    const data = JSON.parse(old ?? '{}');
    if (!edit(data)) return data;
    const text = JSON.stringify(data);
    const done = await (old === null
      ? env.DB.prepare('INSERT INTO state (user, data) VALUES (?1, ?2) ON CONFLICT(user) DO NOTHING').bind(user, text)
      : env.DB.prepare('UPDATE state SET data = ?2 WHERE user = ?1 AND data = ?3').bind(user, text, old)).run();
    if (done.meta.changes) return data;
  }
  throw new Error('Too many changes at once');
}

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

// The row from before genres, as exact text, or null. Read with one SELECT.
const oldRow = env => readText(env, env.OWNER);

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const short = (v, max) => typeof v === 'string' && v.length <= max;
const strings = (v, count, max) => Array.isArray(v) && v.length <= count && v.every(x => short(x, max));
const validGenre = g => isObject(g) && short(g.name, 40) && !!g.name.trim() && short(g.main, 200)
  && Array.isArray(g.groups) && g.groups.length === 2
  && g.groups.every(x => isObject(x) && short(x.label, 40) && strings(x.artists, 200, 60))
  && strings(g.words, 40, 30);
// Only the known fields are stored.
const cleanGenre = g => ({ name: g.name, main: g.main, groups: g.groups.map(x => ({ label: x.label, artists: x.artists })), words: g.words });

const bad = () => new Response('Bad request', { status: 400 });

// Joins what a device sent into a genre's saved data.
function merge(stored, mine) {
  let changed = false;
  for (const k of SYNCED) {
    if (typeof mine[k]?.t !== 'number') continue;
    // A device still showing older finds must not put them back over newer ones ('batch' comes before 'batchAt').
    if (k === 'batch' && (mine.batchAt?.v || 0) < (stored.batchAt?.v || 0)) continue;
    const was = stored[k], sent = mine[k], newer = !was || sent.t > was.t;
    if (!newer && !JOINED[k]) continue;
    const v = was && JOINED[k] ? (newer ? join(k, was.v, sent.v) : join(k, sent.v, was.v)) : sent.v;
    if (!newer && JSON.stringify(v) === JSON.stringify(was.v)) continue;
    stored[k] = { v, t: newer ? sent.t : was.t };
    changed = true;
  }
  return changed;
}

// Whether `first` is opened, as part of a statement, so that no write can slip in around the opening.
const NOT_OPENED = 'NOT EXISTS (SELECT 1 FROM state WHERE user = ?3 AND json_type(data, \'$.first\') IS NOT NULL)';

// A sync from before genres: a device sending what only it has, or a page of the old version still open.
// It joins into the old row exactly as before, but only while `first` is not opened. Afterwards the data
// lives in the genre, so it answers 409 and changes nothing; the device joins it into the genre itself.
async function oldSync(mine, env) {
  for (let tries = 0; tries < 5; tries++) {
    if (await isOpened(env, 'first')) return alreadyOpened();
    const old = await oldRow(env);
    const stored = JSON.parse(old ?? '{}');
    if (!merge(stored, mine)) return Response.json(stored);
    const text = JSON.stringify(stored);
    const done = await (old === null
      ? env.DB.prepare(`INSERT INTO state (user, data) SELECT ?1, ?2 WHERE ${NOT_OPENED} ON CONFLICT(user) DO NOTHING`)
        .bind(env.OWNER, text, listRow(env))
      : env.DB.prepare(`UPDATE state SET data = ?2 WHERE user = ?1 AND data = ?4 AND ${NOT_OPENED}`)
        .bind(env.OWNER, text, listRow(env), old)).run();
    if (done.meta.changes) return Response.json(stored);
  }
  throw new Error('Too many changes at once');
}

// Shared memory, one genre per request.
async function sync(body, env) {
  // The new app always sends these; a request with none of them is from before genres.
  if (!['genre', 'data', 'genres'].some(k => Object.hasOwn(body, k))) return oldSync(body, env);
  const { genre = null, data = {}, genres = {} } = body;
  if (genre !== null && !(typeof genre === 'string' && ID.test(genre))) return bad();
  if (!isObject(data) || !isObject(genres)) return bad();
  for (const [id, entry] of Object.entries(genres)) {
    if (!ID.test(id) || !Number.isFinite(entry?.t) || !validGenre(entry.v)) return bad();
  }
  const stored = await read(env, listRow(env));
  const sent = [];
  for (const [id, entry] of Object.entries(genres)) {
    // `first` is only added by /move/open. Added from here, the old data could never be copied over.
    if (!Object.hasOwn(stored, id) && PRESET_IDS.includes(id)) continue;
    sent.push([id, entry]);
  }
  if (genre !== null && !Object.hasOwn(stored, genre) && !sent.some(([id]) => id === genre)) {
    return new Response('Unknown genre', { status: 409 });
  }
  // Entry by entry, newest wins, none is ever dropped.
  const list = await change(env, listRow(env), all => {
    let changed = false;
    for (const [id, entry] of sent) {
      if (Object.hasOwn(all, id) && !(entry.t > all[id].t)) continue;
      all[id] = { v: cleanGenre(entry.v), t: entry.t };
      changed = true;
    }
    return changed;
  });
  const saved = genre === null ? {} : await change(env, genreRow(env, genre), row => merge(row, data));
  return Response.json({ data: saved, genres: list });
}

// What a saved row holds, to compare the old site's with the copy.
function counts(text, now) {
  const data = JSON.parse(text);
  const list = k => Array.isArray(data?.[k]?.v) ? data[k].v : [];
  const yes = k => Object.values(data?.[k]?.v || {}).filter(Boolean).length;
  return {
    playlists: list('picks').length, resting: list('picks').filter(p => p?.restUntil > now).length,
    artists: list('seeds').length, keeps: yes('keeps'), filed: yes('filed'),
    judged: list('judged').length, batch: list('batch').length
  };
}

const isOpened = async (env, id) => Object.hasOwn(await read(env, listRow(env)), id);
const alreadyOpened = () => Response.json({ opened: true }, { status: 409 });

async function moveLook(body, env) {
  const list = await read(env, listRow(env));
  const now = Date.now();
  const found = [];
  for (const id of PRESET_IDS) {
    const old = await oldRow(env);
    found.push({ id, opened: Object.hasOwn(list, id), counts: old === null ? null : counts(old, now) });
  }
  return Response.json(found);
}

async function moveCopy({ id }, env) {
  if (!PRESET_IDS.includes(id)) return bad();
  if (await isOpened(env, id)) return alreadyOpened(); // a second copy must never overwrite newer data
  const old = await oldRow(env);
  if (old === null) return Response.json({ empty: true });
  // Overwrites an earlier copy, which is fine while the genre is not opened. The condition is inside the
  // statement too, so opening it on another device just now cannot be overtaken.
  const put = user => env.DB.prepare(`INSERT INTO state (user, data) SELECT ?1, ?2
    WHERE NOT EXISTS (SELECT 1 FROM state WHERE user = ?3 AND json_type(data, ?4) IS NOT NULL)
    ON CONFLICT(user) DO UPDATE SET data = ?2`).bind(user, old, listRow(env), '$.' + id);
  await env.DB.batch([put(genreRow(env, id)), put(backupRow(env, id))]);
  const copy = await readText(env, genreRow(env, id));
  const backup = await readText(env, backupRow(env, id));
  if (await isOpened(env, id)) return alreadyOpened();
  const now = Date.now();
  return Response.json({ same: copy === old && backup === old, old: counts(old, now), copy: counts(copy ?? '{}', now) });
}

async function moveOpen({ id, genre }, env) {
  if (!PRESET_IDS.includes(id) || !validGenre(genre)) return bad();
  for (let tries = 0; tries < 5; tries++) {
    const list = await readText(env, listRow(env));
    const all = JSON.parse(list ?? '{}');
    if (Object.hasOwn(all, id)) return Response.json({ genres: all });
    const old = await oldRow(env);
    if (old !== null) {
      // The old row may have changed since the copy, or the copy may never have arrived.
      const copy = await readText(env, genreRow(env, id));
      const backup = await readText(env, backupRow(env, id));
      if (copy !== old || backup === null) return Response.json({ changed: true }, { status: 409 });
    }
    all[id] = { v: cleanGenre(genre), t: Date.now() };
    const text = JSON.stringify(all);
    // Checked again inside the statement that opens it: the old row is still what was compared, and so is
    // the copy. A sync or a copy arriving just now cannot be left behind.
    const same = (n, c) => `(SELECT data FROM state WHERE user = ?${n}) IS ?${n + 1}`
      + ` AND (?${n + 1} IS NULL OR (SELECT data FROM state WHERE user = ?${c}) IS ?${n + 1})`;
    const done = await (list === null
      ? env.DB.prepare(`INSERT INTO state (user, data) SELECT ?1, ?2 WHERE ${same(3, 5)} ON CONFLICT(user) DO NOTHING`)
        .bind(listRow(env), text, env.OWNER, old, genreRow(env, id))
      : env.DB.prepare(`UPDATE state SET data = ?2 WHERE user = ?1 AND data = ?3 AND ${same(4, 6)}`)
        .bind(listRow(env), text, list, env.OWNER, old, genreRow(env, id))).run();
    if (done.meta.changes) return Response.json({ genres: all });
  }
  return Response.json({ changed: true }, { status: 409 });
}

// Everything saved for the owner. The 'proof' row has no slash, so it is never part of this.
async function exportAll(body, env) {
  const prefix = `${env.OWNER}/`;
  const { results } = await env.DB.prepare('SELECT user, data FROM state WHERE instr(user, ?) = 1 ORDER BY user').bind(prefix).all();
  const rows = Object.fromEntries(results.map(r => [r.user.slice(prefix.length), JSON.parse(r.data)]));
  const old = await oldRow(env); // until the move, this is where your data is
  if (old !== null) rows.before = JSON.parse(old);
  return Response.json({ rows });
}

const ROUTES = { '/sync': sync, '/move/look': moveLook, '/move/copy': moveCopy, '/move/open': moveOpen, '/export': exportAll };

// You prove who you are with your Spotify sign-in; only the owner gets in.
async function ownerOnly(request, env, route) {
  if (!ownerSet(env.OWNER)) return new Response('Not set up', { status: 403 });
  const status = await isOwner(request.headers.get('Authorization') || '', env);
  if (status !== 200) return new Response(status === 429 ? 'Busy' : 'Not allowed', { status });
  const text = await request.text();
  if (text.length > 500000) return new Response('Too big', { status: 413 });
  let body;
  try { body = JSON.parse(text); } catch { return bad(); }
  if (!isObject(body)) return bad();
  try {
    return await route(body, env);
  } catch (e) {
    console.error(e.message);
    return new Response('Server error', { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (Object.hasOwn(ROUTES, url.pathname) && request.method === 'POST') return ownerOnly(request, env, ROUTES[url.pathname]);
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
