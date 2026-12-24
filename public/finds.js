// New finds (option A): starts from artists you tap or type, learns only from Keep / Skip.
// Only artist names go to Deezer. Your Spotify data does not.
// Each genre suggests two artist groups. The first counts double, and so do typed names.
const artistGroups = () => [0, 1].map(i => ({ label: info()?.groups?.[i]?.label || '', artists: info()?.groups?.[i]?.artists || [] }));
const MIN_SEEDS = 10;
const BATCH = 10;
// Other versions of a song.
const VERSIONS = 'inst|instrumental|karaoke|remix|live|sped up|slowed|cover|acapella|ver|version';
// Without words of its own, a language counts only when it labels a version, such as "(Japanese)" or "- English".
const LANGUAGES = 'arabic|cantonese|chinese|english|french|german|hindi|indonesian|italian|japanese|korean|mandarin|portuguese|russian|spanish|tagalog|thai|turkish|vietnamese';

// A genre's own words to avoid. Latin ones count as whole words, others anywhere in the title.
function badTitle(words = []) {
  if (!words.length) return new RegExp(String.raw`\b(${VERSIONS})\b|[([]\s*(${LANGUAGES})\s*[)\]]|\s-\s*(${LANGUAGES})\s*$`, 'i');
  const escape = w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const latin = words.filter(w => !/(?!\p{Script=Latin})\p{L}/u.test(w));
  const plain = latin.filter(w => /^\w(.*\w)?$/.test(w)).map(escape);
  // `\b` only knows plain letters, so "édition" or "8-bit!" need their own rule.
  const edged = latin.filter(w => !/^\w(.*\w)?$/.test(w)).map(escape);
  const anywhere = words.filter(w => !latin.includes(w)).map(escape);
  const main = new RegExp([String.raw`\b(${[VERSIONS, ...plain].join('|')})\b`, ...anywhere].join('|'), 'i');
  const rest = edged.length && new RegExp(String.raw`(?<![\p{L}\p{N}])(${edged.join('|')})(?![\p{L}\p{N}])`, 'iu');
  return { test: title => main.test(title) || !!rest && rest.test(title) };
}

const norm = s => s.toLowerCase().normalize('NFKC').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
const songKey = (artist, title) => norm(artist) + '|' + norm(title);
const seeds = () => load('seeds', []);
const batch = (g = genre) => load('batch', [], g);
const shuffled = list => list.map(x => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);

async function deezer(path) {
  const res = await fetch('/deezer/' + path, { signal: AbortSignal.timeout(15000) });
  const body = res.ok ? await res.json().catch(() => null) : null;
  if (!body || body.error) throw new Error('Song lookup is busy. Try again in a minute.');
  return body.data || [];
}

// Exact name only: "Queen" must not become "Queens of the Stone Age".
async function artistId(name) {
  const cache = load('artistIds', {});
  if (cache[name]) return cache[name];
  const hit = (await deezer('search?q=' + encodeURIComponent(name))).find(a => norm(a.name) === norm(name));
  if (hit) save('artistIds', { ...cache, [name]: hit.id });
  return hit?.id;
}

// Artists close to your seeds, best first. The second group counts once, all other seeds double.
async function rankArtists() {
  const scores = new Map();
  const add = (id, name, points) => {
    const a = scores.get(id) || { id, name, points: 0 };
    a.points += points;
    scores.set(id, a);
  };
  const missing = [];
  for (const [i, name] of seeds().entries()) {
    say(`Looking around ${name} (${i + 1} of ${seeds().length})`);
    const id = await artistId(name);
    if (!id) { missing.push(name); continue; }
    const weight = artistGroups()[1].artists.includes(name) ? 1 : 2;
    add(id, name, weight * 0.6); // your own artists too, for songs you missed
    (await deezer('related/' + id)).forEach((r, pos) => add(r.id, r.name, weight * (1 - pos / 20)));
  }
  const stats = load('artistStats', {});
  return { missing, artists: [...scores.values()]
    .map(a => ({ ...a, rank: a.points * ((stats[a.name]?.keep || 0) + 1) / ((stats[a.name]?.seen || 0) + 2) * (0.7 + Math.random() * 0.6) }))
    .sort((a, b) => b.rank - a.rank) };
}

async function onSpotify(artist, title) {
  const clean = title.replace(/\(.*?\)|\[.*?\]/g, '').trim();
  const q = new URLSearchParams({ q: `${clean} ${artist}`, type: 'track', limit: '5' });
  const found = (await api('GET', '/search?' + q)).tracks.items;
  return found.find(t => t && norm(t.name) === norm(title) && t.artists.some(a => norm(a.name) === norm(artist)));
}

const trackKeys = t => (t?.name ? t.artists.map(a => songKey(a.name, t.name)) : []);

// Every song in your playlists and likes, so finds never repeats them.
// Stays in this browser. A playlist is only re-read after it changes, and likes only back to the last one seen.
async function knownSongs() {
  const finds = findsIds(); // no genre's finds count as songs you have
  const lists = (await getAll('/me/playlists?limit=50')).filter(p => p && !finds.has(p.id))
    .map(p => ({ id: p.id, stamp: p.snapshot_id, path: `/playlists/${p.id}/items?limit=100` }));
  const old = load('known', {});
  const cache = old.liked ? { liked: old.liked } : {};
  for (const list of lists) if (old[list.id]?.stamp === list.stamp) cache[list.id] = old[list.id];
  const todo = lists.filter(l => !cache[l.id]);
  for (const [i, list] of todo.entries()) {
    say(`Learning what you already have: ${i + 1} of ${todo.length}`);
    let items = [];
    try {
      items = await getAll(list.path);
    } catch (e) {
      if (![403, 404].includes(e.status)) throw e; // some followed playlists can't be read
    }
    cache[list.id] = { stamp: list.stamp, keys: items.flatMap(x => trackKeys(x.item || x.track)) };
    save('known', cache); // saved as we go, so an interrupted read carries on next time
  }
  say('Learning what you already have: liked songs');
  cache.liked = await likedSongs(old.liked);
  save('known', cache);
  return new Set(Object.values(cache).flatMap(c => c.keys));
}

// Likes come newest first, so reading stops at the newest one seen last time. A song you unlike
// stays in this list: you have had it, so finds should not suggest it again.
async function likedSongs(old) {
  const since = old?.newest;
  const keys = new Set(since ? old.keys : []);
  let newest = since || '', path = '/me/tracks?limit=50';
  while (path) {
    const page = await api('GET', path);
    const fresh = page.items.filter(i => !since || i.added_at >= since);
    for (const i of fresh) {
      for (const key of trackKeys(i.track)) keys.add(key);
      if (i.added_at > newest) newest = i.added_at;
    }
    path = fresh.length === page.items.length ? page.next : null;
  }
  return { newest, keys: [...keys] };
}

async function findSongs() {
  if (seeds().length < MIN_SEEDS) return say(`Pick ${MIN_SEEDS} or more artists first.`);
  resumePending();
  await settled(); // queued likes must be in before likes are read
  const known = await knownSongs();
  const { artists, missing } = await rankArtists();
  const done = new Set(load('judged', []));
  batch().forEach(s => done.add(s.key)); // a new batch never repeats the last one
  // Each song is saved as it is found, so a search that Spotify cuts off carries on from there.
  const picked = load('found', []).filter(s => !done.has(s.key) && !known.has(s.key));
  try {
    await searchSongs(artists, picked, done, known);
    if (!picked.length) return say('Nothing new found. Add more artists.');
    const open = batch().filter(s => !s.mark); // not checked yet: they stay, in front
    await fillPlaylist([...open, ...picked].map(s => s.uri));
    save('batch', [...batch().filter(s => !s.mark), ...picked]); // read again: you may have checked some meanwhile
  } catch (e) {
    if (!picked.length) throw e;
    throw Object.assign(new Error(`${picked.length} found so far, saved for the next try. ${problem(e)}`), { code: e.code, status: e.status });
  }
  forget('found');
  save('batchAt', Date.now());
  renderFinds();
  say(`${picked.length} new songs ready.` + (missing.length ? ` Not found: ${missing.join(', ')}.` : ''));
}

// Adds songs to `picked` until there are enough.
async function searchSongs(artists, picked, done, known) {
  let tried = 0;
  const bad = badTitle(info()?.words);
  for (const artist of artists) {
    if (picked.length >= BATCH || tried >= 30) break;
    if (picked.some(s => s.artist === artist.name)) continue; // one song per artist
    tried++;
    say(`Finding songs: ${picked.length} of ${BATCH}`);
    const tracks = (await deezer('top/' + artist.id))
      .filter(t => t.artist.id === artist.id && !bad.test(t.title) && !done.has(songKey(artist.name, t.title)) && !known.has(songKey(artist.name, t.title)));
    // Skip the 3 biggest hits when there is enough to choose from: more B-sides.
    for (const t of shuffled(tracks.length > 6 ? tracks.slice(3) : tracks).slice(0, 3)) {
      const match = await onSpotify(artist.name, t.title);
      if (!match || trackKeys(match).some(k => known.has(k))) continue;
      picked.push({
        uri: match.uri, name: match.name, artist: artist.name, key: songKey(artist.name, t.title), mark: null,
        image: match.album?.images?.[0]?.url, url: match.external_urls?.spotify
      });
      save('found', picked);
      break;
    }
  }
}

async function fillPlaylist(uris) {
  const make = async () => {
    const made = await api('POST', '/me/playlists', { name: `${info()?.name} finds (${APP_NAME})`, public: false, description: `Refilled by ${APP_NAME}.` });
    save('findsPlaylist', { id: made.id, uri: made.uri });
    return made.id;
  };
  const id = load('findsPlaylist', null)?.id || await make();
  try {
    await api('PUT', `/playlists/${id}/items`, { uris });
  } catch (e) {
    if (![403, 404].includes(e.status)) throw e;
    await api('PUT', `/playlists/${await make()}/items`, { uris });
  }
}

// Keep and Skip change the screen at once. Spotify hears about it from a queue that never blocks a tap.
// Waiting likes are saved on this device, so closing the app does not lose them.
// Each carries its genre, so it is always finished there, whatever is on screen by then.
// A Keep queued before there were genres names none. It belongs to `first`, and is still sent once.
const pending = () => load('pending', []).map(j => j.genre ? j : { ...j, genre: FIRST, old: true });
// Where such a job's marks are kept: the plain keys until this device's old data is in `first`, so that
// nothing half-filled is saved there. The change then travels with the rest of the old data.
const jobHome = job => job.old && (!load('ready', false, FIRST) || oldUnsent()) ? OLD : job.genre;
const dropJobs = test => save('pending', pending().filter(j => !test(j)));
let queue = null;       // the run in progress
let wantPlay = null;    // the newest Keep or Skip whose next song has not been started
const tapped = new Set(); // songs judged during this run
let leaving = false;    // the page is closing: a cut-off request is not a failure

window.addEventListener('pagehide', () => { leaving = true; });
window.addEventListener('pageshow', () => { leaving = false; });

const settled = () => queue || Promise.resolve();
const drain = () => queue ||= work();

function resumePending() {
  if (!pending().length) return;
  holdSync(true);
  drain();
}

// Everything this device remembers about one mark changing.
function setMark(song, from, to, g = genre) {
  const songs = batch(g);
  const found = songs.find(s => s.uri === song.uri);
  if (found) { found.mark = to; save('batch', songs, g); }
  const stats = load('artistStats', {}, g);
  const a = stats[song.artist] || { seen: 0, keep: 0 };
  a.seen += (to ? 1 : 0) - (from ? 1 : 0);
  a.keep = Math.max(0, a.keep + (to === 'keep' ? 1 : 0) - (from === 'keep' ? 1 : 0));
  save('artistStats', { ...stats, [song.artist]: a }, g);
  const judged = new Set(load('judged', [], g));
  to ? judged.add(song.key) : judged.delete(song.key);
  save('judged', [...judged], g);
  const keeps = load('keeps', null, g); // not there yet: Sort fills it in on first open
  if (keeps) {
    const { [song.uri]: was, ...others } = keeps;
    if (to === 'keep') save('keeps', { ...others, [song.uri]: about(song) }, g);
    else if (was) save('keeps', { ...others, [song.uri]: false }, g); // `false`, so another device's copy does not bring it back
  }
}

// What Sort needs to show a song without asking Spotify.
const about = ({ name, artist, image, url }) => ({ name, artist, ...(image && { image }), ...(url && { url }) });

const pastTense = mark => mark === 'keep' ? 'Kept' : 'Skipped';

// mark: 'keep', 'skip' or null (undo). Kept songs were not liked before, so undo may unlike.
// The returned promise ends when Spotify has caught up.
function judge(uri, mark) {
  const song = batch().find(s => s.uri === uri);
  if (!song || song.mark === mark) return settled();
  // Another device's copy can bring back a kept song without its mark. It is still liked, so Skip must unlike it.
  const from = song.mark || (load('keeps', null)?.[uri] ? 'keep' : null);
  holdSync(true);
  setMark(song, from, mark);
  if (mark === 'keep' || from === 'keep') {
    const jobs = pending();
    const like = mark === 'keep';
    const last = jobs.filter(j => j.uri === uri && j.genre === genre).pop();
    // Opposite changes that have not been sent cancel out.
    if (last && !last.started && last.like !== like) jobs.splice(jobs.indexOf(last), 1);
    else jobs.push({ id: Date.now() + Math.random(), genre, uri, like, from, to: mark, song: { uri, key: song.key, ...about(song) } });
    save('pending', jobs);
  }
  wantPlay = mark ? { uri, genre } : null;
  if (mark) tapped.add(uri);
  renderFinds();
  say(mark ? `${pastTense(mark)} ${song.name}.` : '', false, mark && (() => judge(uri, null)));
  return drain();
}

let stalled = false; // Spotify could not be reached, so the queue waits

// Sends one waiting like or unlike. False means stop and keep it for later: coming back to the app,
// getting a connection or the next tap tries again.
async function send(job, lost) {
  const g = job.genre, home = jobHome(job);
  save('pending', pending().map(j => j.id === job.id ? { ...j, started: true } : j));
  const uris = '/me/library?uris=' + encodeURIComponent(job.uri);
  try {
    if (job.like) await api('PUT', uris);
    else {
      await unfile(job.uri, false, home); // undoing a Keep also takes it back out of the playlist you filed it in
      await api('DELETE', uris);
    }
    dropJobs(j => j.id === job.id);
  } catch (e) {
    if (leaving) return false;
    if (e.code === 'invalid_grant' || !load('tokens')) {
      show('login');
      say(problem(e));
      return false;
    }
    if (passing(e)) { stalled = true; return false; }
    // A like that never happened needs no unlike.
    const same = j => j.uri === job.uri && j.genre === g;
    dropJobs(j => j.id === job.id || (job.like && same(j) && !j.like));
    const now = batch(home).find(s => s.uri === job.uri);
    // Put it back, unless you have changed it again since.
    if (!pending().some(same) && (!now || now.mark === job.to)) {
      setMark(job.song, job.to, job.from, home);
      renderFinds();
    }
    lost.push({ name: job.song.name, genre: g, like: job.like, why: problem(e) });
  }
  return true;
}

async function work() {
  await null; // let the tap finish first
  const lost = [];
  let trouble, troubleIn, last;
  stalled = false;
  for (;;) {
    const job = pending()[0];
    if (job) {
      if (await send(job, lost)) continue;
      last = wantPlay;
      wantPlay = null;
      break;
    }
    if (!wantPlay) break;
    const { uri, genre: g } = wantPlay;
    wantPlay = null;
    try { await playAfter(uri, g); } catch (e) { trouble = e; troubleIn = g; }
  }
  tapped.clear();
  queue = null; // before syncing, so a tap during it starts a new run
  holdSync(false);
  if (lost.length) {
    const what = lost.every(l => l.like) ? 'keep' : 'save';
    // A song from a genre you have since left is named with it.
    const names = lost.map(l => l.genre === genre ? l.name : `${l.name} (${(info(l.genre) || PRESETS[l.genre])?.name})`);
    say(`Could not ${what} ${names.join(', ')}. ${lost[lost.length - 1].why}`, false, undefined, true);
  } else if (stalled && last) {
    const n = pending().length;
    say(`Saved here. ${n === 1 ? '1 change goes' : `${n} changes go`} to Spotify when it answers again.`, false,
      last.genre === genre ? () => judge(last.uri, null) : undefined);
  } else if (trouble && troubleIn === genre) say(problem(trouble));
  await syncAll();
}

// After Keep or Skip, play the next find that has no Keep or Skip yet.
// After a switch of genre it neither plays nor says anything about the one you left.
async function playAfter(uri, g) {
  const here = () => g === genre;
  const judged = here() && batch().find(s => s.uri === uri);
  if (!judged?.mark) return;
  const note = text => say(`${pastTense(judged.mark)} ${judged.name}. ${text}`.trim(), false, () => judge(uri, null));
  const upNext = () => {
    const songs = batch();
    const at = songs.findIndex(s => s.uri === uri);
    return at < 0 ? null : [...songs.slice(at + 1), ...songs.slice(0, at)].find(s => !s.mark);
  };
  const list = load('findsPlaylist', null);
  if (!list || !upNext()) return note('That was the last one.');
  const now = await api('GET', '/me/player');
  if (!here()) return;
  const next = upNext();
  // A newer tap, or an Undo, while asking: that one decides instead.
  if (wantPlay || !next || !batch().find(s => s.uri === uri)?.mark) return;
  // Already listening to a different find: leave it alone, unless you just judged that one too.
  const playing = now?.item?.linked_from?.uri || now?.item?.uri;
  if (now?.is_playing && now.context?.uri === list.uri && playing !== uri && !tapped.has(playing)) return note('');
  const device = await play({ context_uri: list.uri, offset: { uri: next.uri } }, false, null, now?.device, here);
  if (!here()) return;
  if (!device) return note('Open Spotify to hear the next one.');
  heard(next, list.uri);
  readSoon();
  if (!wantPlay) note(`Playing ${next.name}${where(device)}`);
}

function renderSeedCount() {
  const n = seeds().length;
  const short = n < MIN_SEEDS;
  $('seedcount').textContent = `${n} picked` + (short ? `, pick ${MIN_SEEDS - n} more` : '');
  $('firsthint').textContent = short ? `Pick ${MIN_SEEDS - n} more artists to start.` : `${n} artists picked. Ready when you are.`;
  $('find').disabled = $('findmore').disabled = short;
}

function renderSeeds() {
  const chosen = new Set(seeds());
  const chips = names => names.map(name => {
    const b = button(name, () => {
      chosen.has(name) ? chosen.delete(name) : chosen.add(name);
      save('seeds', [...chosen]);
      // Changed in place: rebuilding the chips would make them jump.
      b.setAttribute('aria-pressed', chosen.has(name));
      renderSeedCount();
    }, 'chip');
    b.setAttribute('aria-pressed', chosen.has(name));
    return b;
  });
  const [a, b] = artistGroups();
  const typed = [...chosen].filter(n => !a.artists.includes(n) && !b.artists.includes(n));
  $('grouplabel-a').textContent = `${a.label || 'Artists'} (counts double)`;
  $('grouplabel-b').textContent = `${b.label || 'More artists'} (counts once)`;
  $('grouplabel-b').hidden = !b.artists.length;
  $('group-a').replaceChildren(...chips([...a.artists, ...typed]));
  $('group-b').replaceChildren(...chips(b.artists));
  renderSeedCount();
}

function addSeed() {
  const name = $('seedname').value.trim().slice(0, 60);
  if (name && !seeds().some(s => norm(s) === norm(name))) save('seeds', [...seeds(), name]);
  $('seedname').value = '';
  renderSeeds();
}

let shownFind, doneAt = 0;

// One song at a time: the first without a Keep or Skip. The buttons stay put, so taps and focus do not move.
function renderFinds() {
  const allowed = (load('tokens', null)?.scope || '').includes('playlist-modify-private');
  $('findsauth').hidden = allowed;
  $('findsbody').hidden = !allowed;
  $('artistsbtn').hidden = !allowed;
  const songs = batch();
  const at = songs.findIndex(s => !s.mark);
  const song = songs[at];
  const done = songs.length > 0 && !song;
  const kept = songs.filter(s => s.mark === 'keep');
  const focused = document.activeElement;
  const onChoice = focused && (focused === $('skip') || focused === $('keep'));
  const onList = focused && $('songs').contains?.(focused) && focused.dataset.uri;

  $('score').textContent = !songs.length ? '' : song ? `${at + 1} of ${songs.length}` : `All ${songs.length} checked`;
  $('listtitle').textContent = song ? 'Up Next' : 'Checked';
  $('progress').hidden = !songs.length;
  $('progress').replaceChildren(...songs.map((s, i) => el('span', s.mark || (i === at ? 'now' : ''))));
  $('card').hidden = !song;
  if (done && $('donebox').hidden) doneAt = Date.now();
  $('donebox').hidden = !done;
  $('fresh').hidden = !song || Date.now() - load('batchAt', Date.now()) < 7 * DAY;
  $('firstrun').hidden = songs.length > 0;

  if (song) {
    setCover($('findart'), song.image);
    $('findname').textContent = song.name;
    $('findartist').textContent = song.artist;
    $('findopen').href = song.url || 'https://open.spotify.com/';
    $('skip').setAttribute('aria-label', `Skip: ${song.name}`);
    $('keep').setAttribute('aria-label', `Keep: ${song.name}`);
    songButton($('findplay'), song.uri, song.name);
    if (shownFind !== song.uri) enter($('findtext'));
  }
  shownFind = song?.uri;
  tint('finds', (song || kept[0])?.image, (song || kept[0])?.name || 'New Finds');

  if (done) {
    $('result').textContent = kept.length ? `You kept ${kept.length} ${kept.length === 1 ? 'song' : 'songs'}` : 'None kept this time';
    $('keptgrid').replaceChildren(...kept.map(s => {
      const art = setCover(el('div', 'cover'), s.image);
      art.setAttribute('role', 'img');
      art.setAttribute('aria-label', s.name);
      return art;
    }));
    $('tofile').hidden = !kept.length;
    if (onChoice) (kept.length ? $('tofile') : $('findmore')).focus?.();
  }

  // On a phone the list shows only the checked songs, each with its Undo.
  $('songpanel').className = 'panel' + (songs.some(s => s.mark) ? '' : ' nochecked') + (songs.length ? '' : ' nobatch');
  let back;
  $('songs').replaceChildren(...songs.map((s, i) => {
    const state = s.mark ? pastTense(s.mark) : i === at ? 'Now' : 'Waiting';
    const line = el('li', s.mark ? 'checked' : i === at ? 'current' : '',
      cover(s.image, 'thumb'), el('span', 'text', s.name, el('small', '', state)));
    if (s.mark) {
      const undo = button('Undo', () => judge(s.uri, null));
      undo.setAttribute('aria-label', `Undo ${state}: ${s.name}`);
      undo.dataset.uri = s.uri;
      if (s.uri === onList) back = undo;
      line.append(iconNode(s.mark === 'keep' ? 'check' : 'x'), undo);
    }
    return line;
  }));
  if (onList) (back || $('skip')).focus?.();
}

// A search costs many Spotify requests, so it only starts when you ask. After a week a button offers it.
async function openFinds() {
  if (batch().length && !load('batchAt', null)) save('batchAt', Date.now()); // batch from before weekly finds
  renderSeeds();
  renderFinds();
  await fillCovers();
}

// Songs found before covers were saved have none. The finds playlist holds them all, so one read gets every cover.
async function fillCovers() {
  const list = load('findsPlaylist', null);
  if (!list || batch().every(s => s.image !== undefined)) return;
  let items;
  try {
    items = await getAll(`/playlists/${list.id}/items?limit=100`);
  } catch (e) {
    return console.warn('No covers', e.message); // the page works without them; the next visit tries again
  }
  const found = new Map(items.map(x => x.item || x.track).filter(Boolean).map(t => [t.linked_from?.uri || t.uri, t]));
  // Read again: songs may have been judged meanwhile. '' = none to be had, so it is not asked again.
  save('batch', batch().map(s => s.image !== undefined ? s : {
    ...s, image: found.get(s.uri)?.album?.images?.[0]?.url || '', url: s.url || found.get(s.uri)?.external_urls?.spotify
  }));
  renderFinds();
}

const choose = mark => () => {
  const song = batch().find(s => !s.mark); // the one on screen
  if (song) judge(song.uri, mark);
};
// A quick extra tap on Skip or Keep must not land on what replaces them.
const afterDone = action => () => { if (Date.now() - doneAt > 600) action(); };

$('skip').onclick = choose('skip');
$('keep').onclick = choose('keep');
$('findplay').onclick = () => {
  const song = batch().find(s => !s.mark);
  const list = load('findsPlaylist', null);
  if (song) playSong(song, list ? { context_uri: list.uri, offset: { uri: song.uri } } : { uris: [song.uri] });
};
$('tofile').onclick = afterDone(() => showTab('file'));
$('findmore').onclick = afterDone(() => run(findSongs));
$('find').onclick = $('fresh').onclick = () => run(findSongs);
$('artistsbtn').onclick = $('pickartists').onclick = () => { renderSeeds(); $('artists').showModal(); };
$('closeartists').onclick = () => $('artists').close();
closeOutside($('artists'));
$('addseed').onclick = addSeed;
$('seedname').onkeydown = e => { if (e.key === 'Enter') addSeed(); };
$('findsauthbtn').onclick = () => run(login);
