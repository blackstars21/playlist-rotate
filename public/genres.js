// Genres: switching between them, adding and editing them, and bringing over what was saved before them.
// A genre is { name, main, groups: [{ label, artists }, { label, artists }], words }.
const info = (g = genre) => {
  const all = load('genres', {});
  return g && Object.hasOwn(all, g) ? all[g].v : null;
};

// A genre may be opened once its data is on this device. Otherwise an empty page could overwrite the real one.
const openable = g => !!g && !!info(g) && load('ready', false, g);

// The finds playlists of every genre here: none of them is one of your playlists.
const findsIds = () => new Set(Object.keys(load('genres', {})).map(g => load('findsPlaylist', null, g)?.id).filter(Boolean));

function renderGenre() {
  const name = info()?.name || '';
  $('genrename').textContent = name;
  $('genrebtn').hidden = !name;
  document.title = name ? `${name} · ${APP_NAME}` : APP_NAME;
  $('picktitle').textContent = name ? `Pick your ${name} playlists` : 'Pick your playlists';
}

// The list of genres changed, here or on another device.
function genresChanged() {
  renderChoices();
  renderGenre();
  if (genre) renderSeeds();
}

// What the built-in genre is offered as: without a row from before genres there is nothing to bring over.
const firstLabel = () => load('hasOld', true) ? 'Bring over my music' : 'Start with my music';

// The same choices are on the first screen and in the genres sheet.
function renderChoices() {
  const all = load('genres', {});
  const row = (text, action, mark) => {
    const b = button('', action, 'row');
    b.append(el('span', 'name', el('span', 'main', text), ...(mark ? [iconNode(mark)] : [])));
    return b;
  };
  const group = rows => el('div', 'group panel', ...rows);
  for (const [node, sheet] of [['firstlist', false], ['genrelist', true]]) {
    const mine = Object.entries(all).map(([id, entry]) => {
      const b = row(entry.v.name, () => switchGenre(id), id === genre ? 'check' : '');
      if (id === genre) b.setAttribute('aria-current', 'true');
      return b;
    });
    const over = Object.keys(PRESETS).filter(id => !Object.hasOwn(all, id))
      .map(id => row(firstLabel(), () => load('hasOld', true) ? bringOver(id) : startFresh(id), 'chevron'));
    const more = [row('Add genre', () => openForm(null), 'plus'),
      ...(sheet && genre ? [row('Edit this genre', () => openForm(genre), 'chevron'), row('Download my data', download)] : [])];
    $(node).replaceChildren(...[mine, over, more].filter(rows => rows.length).map(group));
  }
}

// Changing genre. Refused during other work, so nothing that is half done can land in the wrong genre.
// The Keep and Skip queue and sync carry their own genre instead. True when the genre is on screen.
async function switchGenre(id) {
  $('genres').close?.(); // a message is hidden behind an open sheet
  if (busy) { say('Still working…'); return false; }
  if (id === genre) return true;
  busy = true;
  document.body.classList.add('busy');
  let ok = openable(id);
  if (!ok) say(`Loading ${info(id)?.name}…`);
  try {
    // Another device's news first, so old data here is not taken for new. One second at most.
    if (ok) await Promise.race([sync(id), sleep(1000)]);
    // Never seen here: its data must arrive before anything can be changed.
    else ok = await sync(id) && openable(id);
  } finally {
    busy = false;
    document.body.classList.remove('busy');
  }
  if (!ok) { say(`Could not load ${info(id)?.name}. Check your connection and try again.`); return false; }
  await enterGenre(id);
  tellUnsaved();
  return true;
}

// Forgets everything on screen that belongs to the genre being left. Nothing here asks Spotify,
// except that Sort loads as it does when opened.
function enterGenre(id, reload = true) {
  genre = id;
  save('genre', id);
  staying = false;
  say(''); // with its Undo
  $('toast').classList.remove('show');
  lastAction = null;
  kept = [];
  owned = [];
  main = null;
  later.clear();
  sortSong = null;
  shownFind = shownSort = sideShown = undefined;
  delete wanted.file;
  delete wanted.finds;
  for (const sheet of ['lists', 'artists', 'genres', 'move', 'genreform']) $(sheet).close?.();
  $('keptlist').replaceChildren();
  $('list').replaceChildren();
  $('seedname').value = '';
  show('main');
  render();
  renderSeeds();
  renderFinds();
  renderChoices();
  // Opened from the first screen, nothing has asked what is playing yet. Later switches ask nothing.
  // A new genre goes to its playlist picker first, so it asks after that.
  if (reload && !lastRead) readPlayer('open');
  if (reload && tab === 'file') return run(loadKept);
}

// Talking to the worker. A 409 is an answer too: it says why nothing was done.
const SERVER_SAID = {
  403: 'The server does not accept this Spotify account.',
  429: 'Spotify is busy. Try again in a minute.'
};
async function ask(path, body) {
  const res = await fetch(path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + await getToken() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
  });
  const data = await res.json().catch(() => null);
  if (data && (res.ok || res.status === 409)) return data;
  throw new Error(SERVER_SAID[res.status] || `The server had a problem (${res.status}).`);
}

// Bring over: copy, compare, open. Each step is one screen in the same sheet.
let moveAt = 0; // raised by each new step and by Cancel, so a late answer is ignored
const COUNT_NAMES = {
  playlists: 'Playlists', resting: 'Resting', artists: 'Artists', keeps: 'Kept songs',
  filed: 'Filed songs', judged: 'Keeps and Skips', batch: 'Current finds'
};
const moveShow = parts => $('movebody').replaceChildren(...parts);
const tryAgain = (text, action) => [el('p', '', text), button('Try again', action, 'solid capsule')];

async function moveStep(label, work) {
  const mine = ++moveAt;
  const stale = () => mine !== moveAt;
  moveShow([el('p', '', label)]);
  let parts;
  try {
    parts = await work(stale);
  } catch (e) {
    parts = tryAgain(`That did not work. ${problem(e)}`, () => moveStep(label, work));
  }
  if (!stale() && parts) moveShow(parts);
}

const startCopy = id => moveStep('Copying…', () => copyGenre(id));
const startOpen = id => moveStep('Opening…', stale => openGenre(id, stale));

function bringOver(id) {
  $('genres').close?.();
  moveAt++;
  $('movetitle').textContent = 'Bring over my music';
  moveShow([el('p', '', 'First open this page on each phone and computer you use, while online, and wait 10 seconds.'),
    button('I did that, copy it', () => startCopy(id), 'solid capsule')]);
  $('move').showModal();
}

// Nothing was saved before: opens the built-in genre right away. The worker refuses if that turns out wrong.
function startFresh(id) {
  $('genres').close?.();
  $('movetitle').textContent = 'Start with my music';
  $('move').showModal();
  return startOpen(id);
}

// What only this device has must be on the server before it is copied or opened, so it is part of it.
async function sendFirst() {
  await settled();
  if (!await takeOver()) throw new Error('What this device saved has not reached the server yet. Try again.');
}

async function copyGenre(id) {
  const { name } = PRESETS[id];
  await sendFirst();
  const answer = await ask('/move/copy', { id });
  const open = text => button(text, () => startOpen(id), 'solid capsule');
  if (answer.opened) return [el('p', '', `${name} is already set up.`), open(`Open ${name}`)];
  if (answer.empty) return [el('p', '', 'Nothing saved there. Start fresh?'), open('Start fresh')];
  const match = answer.same && Object.keys(COUNT_NAMES).every(k => answer.old[k] === answer.copy[k]);
  const line = (cells, tag) => el('tr', '', ...cells.map(c => el(tag, '', String(c))));
  const table = el('table', 'counts', line(['', 'Old', 'Copy'], 'th'),
    ...Object.entries(COUNT_NAMES).map(([k, label]) => line([label, answer.old[k], answer.copy[k]], 'td')));
  return match
    ? [table, el('p', '', 'Everything matches'), open(`Open ${name}`)]
    : [table, ...tryAgain('Does not match: nothing was opened', () => startCopy(id))];
}

async function openGenre(id, stale) {
  const { name } = PRESETS[id];
  await sendFirst();
  const answer = await ask('/move/open', { id, genre: PRESETS[id] });
  if (answer.changed) {
    save('hasOld', true);
    renderChoices();
    return tryAgain('What you saved before is not the same as the copy, so nothing was opened. Try again to copy it once more.', () => startCopy(id));
  }
  if (!answer.genres) throw new Error('The server gave no answer.');
  mergeGenres(answer.genres);
  renderChoices();
  if (stale()) return; // cancelled meanwhile: it is in your genres now, but stay where you are
  if (busy) return tryAgain('Still working… Try again in a moment.', () => startOpen(id));
  if (!await switchGenre(id)) return tryAgain(`Could not load ${name}. Check your connection and try again.`, () => startOpen(id));
  if (!picks().length) await run(openPicker);
}

// Add or edit a genre.
let editing = null, mainNames = null;

function fillMain(chosen) {
  const option = (value, text) => {
    const o = el('option', '', text);
    o.value = value;
    return o;
  };
  const names = [...new Set([...(chosen ? [chosen] : []), ...(mainNames || [])])];
  $('gmain').replaceChildren(option('', 'None'), ...names.map(n => option(n, n)));
  $('gmain').value = chosen;
}

// Your own playlists, read once. Without them, None and the current name can still be chosen.
async function loadMainNames() {
  if (mainNames) return;
  try {
    const me = load('me', null) || (await api('GET', '/me')).id;
    save('me', me);
    const finds = findsIds();
    mainNames = (await getAll('/me/playlists?limit=50'))
      .filter(p => p?.name && !finds.has(p.id) && (p.owner?.id === me || p.collaborative)).map(p => p.name);
    fillMain($('gmain').value);
  } catch (e) {
    console.warn('No playlist names', e.message);
  }
}

function openForm(id) {
  $('genres').close?.();
  editing = id;
  const g = info(id);
  $('formtitle').textContent = id ? 'Edit genre' : 'Add genre';
  $('gname').value = g?.name || '';
  $('gartists').value = g?.groups[0].artists.join('\n') || '';
  $('gwords').value = g?.words.join(', ') || '';
  const second = g?.groups[1];
  $('gfixed').hidden = !second?.artists.length;
  $('gfixed').textContent = second?.artists.length ? `${second.label}, counts once (stays as it is): ${second.artists.join(', ')}` : '';
  $('gerror').textContent = '';
  fillMain(g?.main || '');
  $('genreform').showModal();
  return loadMainNames();
}

// Commas or new lines; spaces trimmed, repeats dropped.
function entries(text) {
  const seen = new Map();
  for (const word of text.split(/[,，\n]/).map(s => s.trim()).filter(Boolean)) {
    if (!seen.has(word.toLowerCase())) seen.set(word.toLowerCase(), word);
  }
  return [...seen.values()];
}

const randomId = name => {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'genre';
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return `${slug}-${Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')}`;
};

// What is wrong with the form, or '' when it can be saved.
function formProblem(name, artists, words) {
  const all = load('genres', {});
  const taken = (other = '') => other.toLowerCase() === name.toLowerCase();
  if (!name) return 'Give it a name.';
  if (name.length > 40) return 'The name can be 40 characters at most.';
  if (Object.entries(all).some(([id, e]) => id !== editing && taken(e.v.name))) return 'You already have a genre with that name.';
  const preset = Object.keys(PRESETS).find(id => !Object.hasOwn(all, id) && taken(PRESETS[id].name));
  if (preset) return `Use "${firstLabel()}" for that name.`;
  if (artists.length > 200) return 'Use at most 200 artists.';
  if (artists.some(a => a.length > 60)) return 'Each artist name can be 60 characters at most.';
  if (words.length > 40) return 'Use at most 40 words.';
  if (words.some(w => w.length > 30)) return 'Each word can be 30 characters at most.';
  return '';
}

async function saveGenre() {
  const name = $('gname').value.trim();
  const artists = entries($('gartists').value);
  const words = entries($('gwords').value);
  const wrong = busy ? 'Still working…' : formProblem(name, artists, words);
  $('gerror').textContent = wrong;
  if (wrong) return;
  const all = load('genres', {});
  const id = editing || randomId(name);
  const old = all[id]?.v;
  const groups = old ? [{ ...old.groups[0], artists }, old.groups[1]]
    : [{ label: 'Artists', artists }, { label: 'More artists', artists: [] }];
  all[id] = { v: { name, main: $('gmain').value || '', groups, words }, t: Math.max(Date.now(), (all[id]?.t || 0) + 1) };
  save('genres', all);
  $('genreform').close?.();
  if (editing) {
    genresChanged();
    sync();
    if (tab === 'file' && id === genre) return run(loadKept); // the main playlist may have changed
    return;
  }
  save('seeds', artists, id); // the artists you typed are your first picks
  save('ready', true, id);    // made here, so there is nothing to wait for
  enterGenre(id, false);
  await run(openPicker);
  if (!lastRead) readPlayer('open'); // only asks if the picker did not open; its Done button asks otherwise
}

// A copy of everything, as a file. Never the sign-in.
async function download() {
  $('genres').close?.();
  say('Preparing your data…');
  try {
    const data = await ask('/export', {});
    const genres = Object.keys(load('genres', {}));
    // Also what only this device has, such as Keeps still waiting to reach Spotify.
    data.thisDevice = {
      genres: load('genres', {}), waiting: load('pending', []), before: oldData(),
      data: Object.fromEntries(genres.map(g => [g, Object.fromEntries(PER_GENRE.map(k => [k, load(k, null, g)]).filter(([, v]) => v !== null))]))
    };
    const day = new Date();
    const two = n => String(n).padStart(2, '0');
    const link = el('a', '');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
    link.download = `rotate-backup-${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}.json`;
    link.click?.();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    say(`Saved ${link.download}`);
  } catch (e) {
    say(`Could not download. ${problem(e)}`);
  }
}

$('genrebtn').onclick = () => { renderChoices(); $('genres').showModal(); lookOld(); };
$('closegenres').onclick = () => $('genres').close();
closeOutside($('genres'));
$('movecancel').onclick = () => { moveAt++; $('move').close(); };
$('move').onclose = () => { moveAt++; };
$('formcancel').onclick = () => $('genreform').close();
$('formsave').onclick = saveGenre;
$('firstsignout').onclick = () => { logout(); location.reload(); };
