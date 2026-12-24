// File kept finds into your own playlists. A filed song leaves Liked Songs, which only holds unsorted ones.
// Undo removes only what this added, and likes the song again.
let kept = [];   // finds still to file, and the ones filed lately
let owned = [];  // ticked playlists you can edit
let main = null; // every filed song also goes in here
const later = new Set(); // "Later" songs, until the app is reopened
let sortSong = null;     // the one on screen
const MAIN = CONFIG.mainPlaylist || ''; // empty: songs go only into the playlist you tap
const inPlaylist = new Map(); // playlist id -> its song uris, read once each time Sort opens
const SHOW_FILED = 20;

const canFile = () => (load('tokens', null)?.scope || '').includes('playlist-modify-public');

async function loadKept() {
  try {
    await readKept();
  } catch (e) {
    // The pop-up goes away, so the screen itself has to say it and offer another go.
    $('keptlist').replaceChildren(el('div', 'mid', el('h1', 'section', 'Could not load your songs')),
      el('div', 'stack', button('Try again', () => run(loadKept), 'solid capsule')));
    throw e;
  }
}

async function readKept() {
  await settled(); // queued likes must be in before likes are read
  $('fileauth').hidden = canFile();
  $('keptlist').hidden = !canFile();
  inPlaylist.clear(); // you may have changed playlists in Spotify since
  if (!canFile()) return;
  say('Loading kept songs…');
  const me = (await api('GET', '/me')).id;
  const ticked = new Set(picks().map(p => p.id));
  const mine = (await getAll('/me/playlists?limit=50')).filter(p => p && (p.owner?.id === me || p.collaborative));
  owned = mine.filter(p => ticked.has(p.id));
  main = (MAIN && mine.find(p => p.name === MAIN)) || null;
  // Kept = still liked, and you pressed Keep on it. Newest 200 likes are enough to catch recent keeps.
  const likedItems = [];
  for (const offset of [0, 50, 100, 150]) {
    const page = await api('GET', `/me/tracks?limit=50&offset=${offset}`);
    likedItems.push(...page.items);
    if (!page.next) break;
  }
  const liked = likedItems.map(i => i.track).filter(Boolean);
  const keeps = load('keeps', null) || firstKeeps(liked);
  kept = liked.filter(t => keeps[t.uri] || keeps[t.linked_from?.uri])
    .map(t => ({ uri: t.uri, name: t.name, artist: t.artists[0].name, image: t.album?.images?.[0]?.url, url: t.external_urls?.spotify }));
  // Filed songs are no longer liked, so the latest ones come from the filing record, for Undo.
  const listed = new Set(kept.map(s => s.uri));
  for (const [uri, where] of Object.entries(load('filed', {})).slice(-SHOW_FILED)) {
    if (where.song && !listed.has(uri)) kept.push({ uri, ...where.song });
  }
  renderKept();
  say('');
}

// Keeps were not recorded before, and `judged` mixes them with Skips. Once, take what Sort showed until now.
function firstKeeps(liked) {
  const found = new Set(load('judged', []));
  const keeps = Object.fromEntries(liked.filter(t => trackKeys(t).some(k => found.has(k))).map(t => [t.uri, true]));
  for (const s of batch()) if (s.mark === 'keep') keeps[s.uri] = true;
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

// `relike` is off when the Keep itself is being undone.
async function unfile(uri, relike = true) {
  const { [uri]: where, ...rest } = load('filed', {});
  if (!where) return;
  const ids = where.ids || [where.id];
  for (const id of ids) {
    await api('DELETE', `/playlists/${id}/items`, { items: [{ uri }] });
    inPlaylist.get(id)?.delete(uri);
  }
  if (relike && where.unliked) await api('PUT', '/me/library?uris=' + encodeURIComponent(uri));
  save('filed', rest);
  say(ids.length ? `Removed from ${where.name}.` : 'Back in Liked.');
}

const undoFiling = uri => run(async () => {
  await settled();
  await unfile(uri);
  renderKept();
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
  if (main) lists.push({ list: main, label: `Just ${MAIN}` });
  const all = [];
  const rows = lists.map(({ list, label }) => {
    const row = line('button', list.images?.[0]?.url, el('span', 'main', label), iconNode('plus'));
    row.dataset.key = 'list ' + list.id;
    row.onclick = fileInto(list, row, all, song.uri);
    all.push(row);
    return row;
  });
  const skip = button('Later', () => { later.add(song.uri); renderKept(); }, 'glass capsule');
  skip.dataset.key = 'later';
  all.push(skip);
  return el('div', 'stack', el('div', '', el('h2', 'label', 'Add to playlist'), el('div', 'group panel', ...rows),
    ...(main ? [el('p', 'footnote', `Also goes in ${MAIN}.`)] : [])), skip);
}

// One song at a time on top, the filed ones listed under it.
let shownSort;
// `refocus`: what had the keyboard before a filing disabled it.
function renderKept(refocus) {
  const filed = load('filed', {});
  // `unliked: false` is a filing that failed halfway, so the song is still waiting.
  const isFiled = s => filed[s.uri] && filed[s.uri].unliked !== false;
  const waiting = kept.filter(s => !isFiled(s));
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
      ...(waiting.length ? [button('Show them again', () => { later.clear(); renderKept(); }, 'glass capsule')] : [])));
  }
  sortSong = song && owned.length ? song : null;

  const done = kept.filter(isFiled);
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
