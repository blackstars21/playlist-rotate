// File kept finds into your own playlists. A filed song leaves Liked Songs, which only holds unsorted ones.
// Undo removes only what this added, and likes the song again.
let kept = [];   // finds still to file, and the ones filed lately
let owned = [];  // ticked playlists you can edit
let main = null; // every filed song also goes in here
const later = new Set(); // "Later" songs, until the app is reopened
let sortSong = null;     // the one on screen
const inPlaylist = new Map(); // playlist id -> its song uris, read once each time Sort opens
const SHOW_FILED = 20;

const canFile = () => (load('tokens', null)?.scope || '').includes('playlist-modify-public');

async function loadKept() {
  try {
    await readKept();
  } catch (e) {
    // The pop-up goes away, so the screen itself has to say it and offer another go.
    const again = button('Try again', () => run(loadKept), 'solid capsule');
    const left = e.until - Date.now();
    if (left > 0) { // Spotify named a time: trying sooner cannot work
      again.disabled = true;
      setTimeout(() => { again.disabled = false; }, Math.min(left, DAY));
    }
    $('keptlist').replaceChildren(el('div', 'mid', el('h1', 'section', 'Could not load your songs'), el('p', '', problem(e))),
      el('div', 'stack', again));
    throw e;
  }
}

// Filed for good. `unliked: false` is a filing that failed halfway, so the song is still waiting.
const isFiled = entry => !!entry && entry.unliked !== false;

async function readKept() {
  resumePending();
  await settled(); // queued likes must be in before likes are read
  $('fileauth').hidden = canFile();
  $('keptlist').hidden = !canFile();
  inPlaylist.clear(); // you may have changed playlists in Spotify since
  if (!canFile()) return;
  say('Loading kept songs…');
  // Kept = you pressed Keep on it, and it is still liked. Asked by song, so old keeps are found too.
  const keeps = load('keeps', null) || await firstKeeps();
  const filed = load('filed', {});
  const unsent = new Set(pending().map(j => j.uri)); // not liked yet, so it cannot be filed yet
  const uris = Object.keys(keeps).filter(uri => keeps[uri] && !isFiled(filed[uri]) && !unsent.has(uri));
  const liked = [];
  for (let i = 0; i < uris.length; i += 40) { // the most Spotify takes at once
    const some = uris.slice(i, i + 40);
    const yes = await api('GET', '/me/library/contains?uris=' + encodeURIComponent(some.join(',')));
    liked.push(...some.filter((_, n) => yes?.[n]));
  }
  const songs = await withDetails(keeps, liked);
  kept = liked.reverse().map(uri => ({ uri, ...songs[uri] })); // newest first
  // Filed songs are no longer liked, so the latest ones come from the filing record, for Undo.
  for (const [uri, entry] of Object.entries(filed).filter(([, f]) => f).slice(-SHOW_FILED)) {
    if (entry.song && !liked.includes(uri)) kept.push({ uri, ...entry.song });
  }
  if (kept.length) await readLists(); // nothing to file needs no playlists
  renderKept();
  say('');
}

async function readLists() {
  const me = load('me', null) || (await api('GET', '/me')).id;
  save('me', me);
  const ticked = new Set(picks().map(p => p.id));
  const mine = (await getAll('/me/playlists?limit=50')).filter(p => p && (p.owner?.id === me || p.collaborative));
  owned = mine.filter(p => ticked.has(p.id));
  const name = info()?.main; // none: songs go only into the playlist you tap
  main = (name && mine.find(p => p.name === name)) || null;
}

const trackInfo = t => about({ name: t.name, artist: t.artists[0].name, image: t.album?.images?.[0]?.url, url: t.external_urls?.spotify });

// Goes through Liked Songs, newest first, until `visit` returns true or `pages` have been read.
async function eachLike(visit, pages = Infinity) {
  for (let path = '/me/tracks?limit=50', n = 0; path && n < pages; n++) {
    const page = await api('GET', path);
    for (const { track } of page.items) if (track && visit(track)) return;
    path = page.next;
  }
}

// Keeps saved before their names were have only `true`. Looked up once in Liked Songs, then remembered.
async function withDetails(keeps, uris) {
  const found = {};
  const need = new Set(uris.filter(uri => keeps[uri] === true));
  if (!need.size) return keeps;
  for (const s of batch()) if (need.delete(s.uri)) found[s.uri] = about(s);
  if (need.size) await eachLike(t => {
    for (const uri of [t.uri, t.linked_from?.uri]) if (need.delete(uri)) found[uri] = trackInfo(t);
    return !need.size;
  });
  for (const uri of need) found[uri] = { name: 'Kept song', artist: '' };
  const all = { ...load('keeps', {}), ...found };
  save('keeps', all);
  return all;
}

// Keeps were not recorded before, and `judged` mixes them with Skips. Once, take what Sort showed until now.
async function firstKeeps() {
  const judged = new Set(load('judged', []));
  const keeps = {};
  if (judged.size) await eachLike(t => { if (trackKeys(t).some(k => judged.has(k))) keeps[t.uri] = trackInfo(t); }, 4);
  for (const s of batch()) if (s.mark === 'keep') keeps[s.uri] = about(s);
  save('keeps', keeps);
  return keeps;
}

async function addTo(uri, playlistId) {
  const list = [...owned, main].find(p => p?.id === playlistId); // "Just main" need not be ticked
  if (!list) return;
  if (load('filed', {})[uri]?.unliked) return say('Already filed.'); // e.g. on your other device
  const targets = main && main.id !== list.id ? [list, main] : [list];
  const song = kept.find(s => s.uri === uri);
  const added = [];
  // Re-added at the end each time, so the newest filings are last.
  const record = more => {
    const { [uri]: old, ...rest } = load('filed', {});
    // A retry after a failure keeps what the first try added, so Undo still removes it.
    const ids = [...new Set([...(old?.ids || []), ...added.map(p => p.id)])];
    const names = ids.map(id => [...owned, main].find(p => p?.id === id)?.name).filter(Boolean);
    save('filed', { ...rest, [uri]: {
      ids, name: (names.length ? names : targets.map(p => p.name)).join(' + '),
      song: song && { name: song.name, artist: song.artist, ...(song.image && { image: song.image }) }, unliked: false, ...more
    } });
  };
  for (const target of targets) {
    const there = await songsIn(target.id);
    // Already there: don't add twice, and don't record it, so undo can't remove your own copy.
    if (there.has(uri)) continue;
    inPlaylist.delete(target.id); // if the reply gets lost, read it again before adding again
    await api('POST', `/playlists/${target.id}/items`, { uris: [uri] });
    inPlaylist.set(target.id, there.add(uri));
    added.push(target);
    record(); // saved after each add, so undo still works if the next step fails
  }
  // It has a home now, so it leaves Liked Songs.
  await api('DELETE', '/me/library?uris=' + encodeURIComponent(uri));
  record({ unliked: true });
  const keeps = load('keeps', null);
  if (keeps?.[uri]) save('keeps', { ...keeps, [uri]: false });
  const done = added.length ? `Added to ${added.map(p => p.name).join(' + ')}.` : `Already in ${targets.map(p => p.name).join(' and ')}.`;
  say(`${done} Removed from Liked.`, false, () => undoFiling(uri));
}

async function songsIn(id) {
  if (!inPlaylist.has(id)) {
    const items = await getAll(`/playlists/${id}/items?limit=100`);
    inPlaylist.set(id, new Set(items.map(x => (x.item || x.track)?.uri)));
  }
  return inPlaylist.get(id);
}

// `relike` is off when the Keep itself is being undone. `g` is the song's genre, which may not be on screen.
async function unfile(uri, relike = true, g = genre) {
  const entry = load('filed', {}, g)[uri];
  if (!entry) return;
  const ids = entry.ids || [entry.id];
  for (const id of ids) {
    await api('DELETE', `/playlists/${id}/items`, { items: [{ uri }] });
    inPlaylist.get(id)?.delete(uri);
  }
  if (relike && entry.unliked) await api('PUT', '/me/library?uris=' + encodeURIComponent(uri));
  const { [uri]: gone, ...rest } = load('filed', {}, g); // read again: it may have changed meanwhile
  save('filed', { ...rest, [uri]: false }, g); // `false`, so another device's copy does not bring it back
  const keeps = load('keeps', null, g);
  if (relike && keeps) save('keeps', { ...keeps, [uri]: entry.song || true }, g);
  if (g === genre) say(ids.length ? `Removed from ${entry.name}.` : 'Back in Liked.');
}

const undoFiling = uri => run(async () => {
  await settled();
  await unfile(uri);
  renderKept();
});

// Remove: you no longer want a kept song. It leaves this list and Liked Songs, and counts as skipped.
let removedAt = 0;
const asFind = song => batch().find(s => s.uri === song.uri) || { ...song, key: songKey(song.artist, song.name) };

function removeKept(song) {
  if (Date.now() - removedAt < 600) return; // a quick extra tap must not take the next song too
  run(async () => {
    say(`Removing ${song.name}…`);
    await settled();
    await unfile(song.uri, false); // if filing it failed halfway, take it out of that playlist too
    await api('DELETE', '/me/library?uris=' + encodeURIComponent(song.uri));
    setMark(asFind(song), 'keep', 'skip');
    kept = kept.filter(s => s.uri !== song.uri);
    removedAt = Date.now();
    renderKept('title');
    say(`Removed ${song.name}, also from Liked.`, false, () => undoRemove(song));
  });
}

const undoRemove = song => run(async () => {
  await api('PUT', '/me/library?uris=' + encodeURIComponent(song.uri));
  setMark(asFind(song), 'skip', 'keep');
  if (!kept.some(s => s.uri === song.uri)) kept.unshift(song);
  renderKept('title');
  say(`${song.name} is back.`);
});

// Tapping a playlist files at once; that row spins and the rest cannot be tapped.
function fileInto(list, row, all, uri) {
  return () => {
    if (busy) return;
    const key = row === document.activeElement ? row.dataset.key : null; // disabling the row drops focus
    for (const b of all) b.disabled = true;
    row.classList.add('working');
    row.setAttribute('aria-busy', 'true');
    row.lastChild.lastChild.replaceWith(el('span', 'spinner'));
    run(async () => {
      say(`Adding to ${list.name}…`);
      try { await addTo(uri, list.id); } finally { renderKept(key); }
    });
  };
}

// A grouped-list line: cover, then the words and what sits at the end.
function line(tag, image, ...end) {
  return el(tag, 'row', cover(image, 'thumb'), el('span', 'name', ...end));
}

function songBlock(song) {
  const title = el('h2', 'title', song.name);
  title.tabIndex = -1;
  title.dataset.key = 'title';
  const open = el('a', 'spot', 'Open Spotify');
  open.href = song.url || 'https://open.spotify.com/';
  open.target = '_blank';
  open.rel = 'noopener';
  const playIt = button('', () => playSong(song, { uris: [song.uri] }), 'glass capsule small playpill');
  playIt.id = 'sortplay';
  playIt.dataset.key = 'play';
  songButton(playIt, song.uri, song.name, true);
  return el('div', 'sortsong', setCover(el('div', 'cover big'), song.image),
    el('div', 'songinfo', el('div', '', title, el('p', '', song.artist), open), playIt));
}

function playlistBlock(song) {
  const lists = owned.filter(p => p.id !== main?.id).map(p => ({ list: p, label: p.name }));
  if (main) lists.push({ list: main, label: `Just ${main.name}` });
  const all = [];
  const rows = lists.map(({ list, label }) => {
    const row = line('button', list.images?.[0]?.url, el('span', 'main', label), iconNode('plus'));
    row.dataset.key = 'list ' + list.id;
    row.onclick = fileInto(list, row, all, song.uri);
    all.push(row);
    return row;
  });
  const skip = button('Later', () => { later.add(song.uri); renderKept(); }, 'glass capsule small');
  skip.dataset.key = 'later';
  const remove = button('Remove', () => removeKept(song), 'glass capsule small');
  remove.dataset.key = 'remove';
  remove.setAttribute('aria-label', `Remove ${song.name} from kept songs`);
  all.push(skip, remove);
  return el('div', 'stack', el('div', 'choice', skip, remove), el('div', '', el('h2', 'label', 'Add to playlist'),
    el('p', 'footnote', main ? `Also goes in ${main.name}, and leaves Liked Songs.` : 'It then leaves Liked Songs.'),
    el('div', 'group panel', ...rows)));
}

// One song at a time on top, the filed ones listed under it.
let shownSort;
// `refocus`: what had the keyboard before a filing disabled it.
function renderKept(refocus) {
  const filed = load('filed', {});
  const waiting = kept.filter(s => !isFiled(filed[s.uri]));
  const toSort = waiting.filter(s => !later.has(s.uri));
  const song = toSort[0];
  const focused = document.activeElement;
  const key = refocus || (focused && $('keptlist').contains?.(focused) ? focused.dataset.key || 'title' : null);

  const head = el('div', 'head', el('div', '', el('h1', 'large', 'Sort'), el('p', 'sub', song ? `${toSort.length} left` : '')));
  const parts = [head];
  if (song && !owned.length) {
    parts.push(el('div', 'mid', el('p', '', 'Tick a playlist you own, then file your songs.'),
      button('Edit playlists', () => run(openPicker), 'solid capsule')));
  } else if (song) {
    const info = songBlock(song);
    parts.push(el('div', 'sortgrid', info, playlistBlock(song)));
  } else {
    const title = el('h2', 'section', !kept.length ? 'No kept songs yet' : waiting.length ? 'Left for later' : 'All sorted');
    title.tabIndex = -1;
    title.dataset.key = 'title';
    parts.push(el('div', 'narrowcol', title,
      ...(kept.length ? [] : [el('p', 'sub hint', 'Songs you keep in Finds wait here until you sort them.'),
        button('Go to Finds', () => showTab('finds'), 'solid capsule')]),
      ...(waiting.length ? [button('Show them again', () => { later.clear(); renderKept(); }, 'glass capsule')] : [])));
  }
  sortSong = song && owned.length ? song : null;

  const done = kept.filter(s => isFiled(filed[s.uri]));
  if (done.length) {
    parts.push(el('div', 'narrowcol', el('h2', 'label', 'Filed'), el('div', 'group panel', ...done.map(s => {
      const undo = button('Undo', () => undoFiling(s.uri));
      undo.setAttribute('aria-label', `Undo filing ${s.name}`);
      undo.dataset.key = 'undo ' + s.uri;
      return line('div', s.image, el('span', 'main', s.name, el('small', '', filed[s.uri].name)), undo);
    }))));
  }
  $('keptlist').replaceChildren(...parts);
  tint('file', sortSong?.image, sortSong?.name || 'Sort');
  if (sortSong && shownSort !== sortSong.uri) enter($('keptlist').querySelector?.('.songinfo'));
  // The screen was rebuilt: put the keyboard back where it was.
  if (key) ($('keptlist').querySelector?.(`[data-key="${key}"]`) || $('keptlist').querySelector?.('[data-key="title"]'))?.focus();
  shownSort = sortSong?.uri;
}

$('fileauthbtn').onclick = () => run(login);
