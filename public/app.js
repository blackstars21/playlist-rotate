// Screens, messages and rotation.
const DAY = 86400000, HOUR = 3600000;
const REST_DAYS = 14;
const $ = id => document.getElementById(id);

let playlists = [];          // everything from Spotify, this session
const failed = new Set();    // playlists Spotify refused to play this session
let busy = false;
let lastAction, lastQuick;   // what "Try again" repeats

const picks = (g = genre) => load('picks', [], g);
const current = () => picks().find(p => p.id === load('current', null));

function show(view) {
  for (const v of ['login', 'first', 'pick', 'main']) $(v).hidden = v !== view;
}

// Pop-up message. `undoAction` adds an Undo button to it. `stay` keeps it until OK or the next message.
let toastTimer, hideTimer, toastAction, staying = false;
function say(text, noDevice, undoAction, stay) {
  if (!text && staying) return;
  clearTimeout(toastTimer);
  clearTimeout(hideTimer);
  toastAction = undoAction;
  if (!text) {
    // A short wait, so one message replacing another does not blink. The old words stay while it fades.
    hideTimer = setTimeout(() => $('toast').classList.remove('show'), 120);
    return;
  }
  $('status').textContent = text;
  $('nodevice').hidden = !noDevice;
  $('toastundo').hidden = !undoAction;
  staying = !!stay;
  $('toastok').hidden = !stay;
  $('toast').classList.add('show');
  // Screens leave this much room, so their last button can scroll clear of a long message.
  document.body.style?.setProperty('--pill', `${$('toast').offsetHeight || 52}px`);
  if (!noDevice && !stay) toastTimer = setTimeout(hideToast, 8000);
}

// Progress messages stay while something is still running.
function hideToast() {
  if (busy) toastTimer = setTimeout(hideToast, 8000);
  else say('');
}

const OFFLINE = /Failed to fetch|Load failed|NetworkError/;
// Nothing wrong with the request itself, so the same one can work later.
const passing = e => e.status === 429 || e.status >= 500 || e.name === 'TimeoutError' || OFFLINE.test(e.message);

const problem = e => e.code === 'invalid_grant' ? 'Signed out. Connect Spotify again.'
  : e.name === 'TimeoutError' ? 'That took too long. Try again.'
  : OFFLINE.test(e.message) ? 'No connection. Try again.' : e.message;

const calm = () => !window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches;

// Fades new words in. Never used on anything holding a cover.
function enter(node) {
  if (!node?.animate || calm()) return;
  node.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
    { duration: 200, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'backwards' });
}

const el = (tag, cls, ...children) => {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children);
  return node;
};

function button(text, action, cls = '') {
  const b = el('button', cls, text);
  b.onclick = action;
  return b;
}

const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const iconNode = name => Object.assign(el('span', 'icon'), { innerHTML: icon(name) });

// Puts a cover in `node`, or a music note when there is none. Left alone if it already shows it.
function setCover(node, url) {
  if (node.dataset.src === (url || '-')) return node;
  node.dataset.src = url || '-';
  const none = () => {
    node.classList.add('empty');
    node.replaceChildren(iconNode('note').firstChild || '');
  };
  if (!url) { none(); return node; }
  node.classList.remove('empty');
  const img = el('img', '');
  img.alt = '';
  img.crossOrigin = 'anonymous';
  // A server without CORS still shows its picture, it just cannot colour the background.
  img.onerror = () => {
    if (img.crossOrigin === null) return none();
    img.crossOrigin = null;
    img.src = url;
  };
  img.src = url;
  node.replaceChildren(img);
  return node;
}

const cover = (url, cls) => {
  const node = el('span', 'cover ' + cls);
  node.setAttribute('aria-hidden', 'true');
  return setCover(node, url);
};

// Background colour, from the cover when it can be read, otherwise from the name.
const HUES = [262, 174, 345, 28, 215, 315];
const hue = name => HUES[[...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 9973, 7) % HUES.length];
const colours = new Map(); // cover url -> colour, this session
const wanted = {};         // tab -> [url, name]

const light = c => c.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);

// The most common colour, colourful ones counting for more, darkened until white text reads well on it.
function mainColour(pixels) {
  const groups = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    const c = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const key = c.map(v => v >> 6).join();
    const g = groups.get(key) || { weight: 0, n: 0, sum: [0, 0, 0] };
    g.weight += .2 + (Math.max(...c) - Math.min(...c)) / 64;
    g.n++;
    g.sum = g.sum.map((v, k) => v + c[k]);
    groups.set(key, g);
  }
  const best = [...groups.values()].sort((a, b) => b.weight - a.weight)[0];
  let c = best.sum.map(v => v / best.n);
  while (light(c) > .1) c = c.map(v => v * .95);
  return `rgb(${c.map(Math.floor).join(' ')})`;
}

function readColour(url) {
  return new Promise(resolve => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        const pen = canvas.getContext('2d', { willReadFrequently: true });
        pen.drawImage(img, 0, 0, 16, 16);
        resolve(mainColour(pen.getImageData(0, 0, 16, 16).data));
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function paint() {
  const [url, name] = wanted[tab] || [];
  if (name === undefined) return;
  const colour = url ? colours.get(url) : null;
  if (url && colour === undefined) return; // still reading: keep the last colour
  const value = colour || `hsl(${hue(name)} 45% 24%)`;
  document.documentElement?.style.setProperty('--tint', value);
  $('themecolor').content = value;
}

function tint(screen, url, name) {
  wanted[screen] = [url, name];
  if (url && !colours.has(url) && typeof Image !== 'undefined') {
    colours.set(url, undefined);
    readColour(url).then(colour => { colours.set(url, colour); paint(); });
  }
  paint();
}

// Bottom tabs. Each one loads its own screen when opened.
let tab = 'now-tab';
const TABS = { 'now-tab': null, finds: () => openFinds(), file: () => loadKept() };

function showTab(name) {
  if (busy && name === 'file') return say('Still working. Try again in a moment.'); // opened while busy, Sort would never load
  tab = name;
  for (const t in TABS) {
    $(t).hidden = t !== name;
    $('tab-' + t).setAttribute('aria-current', t === name ? 'page' : 'false');
  }
  window.scrollTo?.(0, 0);
  if (name === 'finds') { renderSeeds(); renderFinds(); } // what is saved shows before anything loads
  paint();
  if (TABS[name]) return busy ? undefined : run(TABS[name]);
  if (!busy) say(''); // else the running work is still telling you how far it is
  render();
  readPlayer('open');
}

// One action at a time; errors land in the status line.
// `quick` is for playback: it gives the other device's news one second, then acts.
async function run(action, quick) {
  if (busy) return say('Still working. Try again in a moment.');
  busy = true;
  lastAction = action;
  lastQuick = quick;
  document.body.classList.add('busy');
  try {
    say('');
    // Never act on what another device has since replaced.
    await (quick ? Promise.race([sync(), sleep(1000)]) : sync());
    await action();
  } catch (e) {
    if (e.code === 'invalid_grant' || !load('tokens')) show('login');
    say(problem(e));
  } finally {
    busy = false;
    document.body.classList.remove('busy');
    render();
    tellUnsaved();
  }
}

async function loadPlaylists() {
  say('Loading playlists…');
  const finds = findsIds();
  playlists = (await getAll('/me/playlists?limit=50')).filter(p => p && !finds.has(p.id))
    .map(p => ({ id: p.id, uri: p.uri, name: p.name || '(no name)', total: p.items?.total ?? p.tracks?.total, image: p.images?.[0]?.url }));
  // Drop deleted picks, refresh names and counts, keep history. For every genre that is here,
  // so one listing a day is enough for all of them.
  for (const g of Object.keys(load('genres', {}))) {
    const old = picks(g);
    if (!load('ready', false, g) || !old.length) continue;
    const next = old.flatMap(o => {
      const fresh = playlists.find(p => p.id === o.id);
      return fresh ? [{ ...o, ...fresh }] : [];
    });
    if (g === genre) save('picks', next);
    // A genre off screen may be behind another device: stored without a new time, so theirs still wins.
    else localStorage.setItem(at('picks', g), JSON.stringify(next));
  }
  say('');
}

function renderPicker() {
  const chosen = new Map(picks().map(p => [p.id, p]));
  const rows = playlists.map(p => {
    const row = el('div', 'row');
    row.dataset.id = p.id;
    const box = (cls, checked, label) => {
      const input = el('input', cls);
      input.type = 'checkbox';
      input.checked = checked;
      label.append(input);
      return input;
    };
    const old = chosen.get(p.id);
    const name = el('label', 'pickname');
    box('use', !!old, name);
    const words = el('span', '', p.name);
    if (p.total !== undefined) words.append(el('small', '', `${p.total} songs`));
    name.append(cover(p.image, 'thumb'), words);
    const turn = el('label', 'turn');
    box('rotate', old ? old.rotate : !/sleep/i.test(p.name), turn).setAttribute('role', 'switch');
    turn.append('Rotate');
    row.append(name, turn);
    return row;
  });
  // Once something is ticked, the other playlists stay folded away.
  const mine = rows.filter(row => chosen.has(row.dataset.id));
  const rest = rows.filter(row => !chosen.has(row.dataset.id));
  if (!mine.length || !rest.length) return $('list').replaceChildren(...rows);
  const more = el('details', '', el('summary', '', `Other playlists (${rest.length})`), ...rest);
  $('list').replaceChildren(...mine, more);
}

function savePicks() {
  const old = new Map(picks().map(p => [p.id, p]));
  save('picks', [...$('list').querySelectorAll('.row')].flatMap(row => {
    if (!row.querySelector('.use').checked) return [];
    const fresh = playlists.find(p => p.id === row.dataset.id);
    return [{ lastPlayed: 0, restUntil: 0, ...old.get(fresh.id), ...fresh, rotate: row.querySelector('.rotate').checked }];
  }));
}

function pickNext() {
  const curId = load('current', null);
  return picks()
    .filter(p => p.rotate && p.total !== 0 && p.id !== curId && p.restUntil <= Date.now() && !failed.has(p.id))
    .sort((a, b) => a.lastPlayed - b.lastPlayed)[0];
}

// Remembers which of your playlists is really playing, also when you switched in Spotify itself.
// Hearing it counts as played, so Bored does not offer it again soon. Noted at most once an hour.
function follow(player) {
  const uri = player?.context?.uri;
  const playing = uri && picks().find(p => p.uri === uri);
  if (!playing) return;
  if (player.is_playing && (load('current', null) !== playing.id || Date.now() - playing.lastPlayed > HOUR)) {
    save('picks', picks().map(p => p.id === playing.id ? { ...p, lastPlayed: Date.now() } : p));
  }
  save('current', playing.id);
  return playing;
}

// Plays a picked playlist and records it only if Spotify accepted. Returns the device.
async function start(target, resume, known) {
  let device;
  try {
    device = await play({ context_uri: target.uri }, true, resume ? target.uri : null, known);
  } catch (e) {
    // "No active device" and "Device not found" say nothing about the playlist.
    if ([400, 403, 404].includes(e.status) && !/device/i.test(e.message)) failed.add(target.id);
    throw e;
  }
  if (!device) { say('Open Spotify first.', true); return false; }
  save('picks', picks().map(p => p.id === target.id ? { ...p, lastPlayed: Date.now(), restUntil: 0 } : p));
  save('current', target.id);
  readSoon();
  say(`Playing ${target.name}${where(device)}`);
  return device;
}

function nothingToPick() {
  say(picks().some(p => p.rotate) ? 'All others are resting.' : 'Tick a playlist to rotate.');
}

async function playCurrent() {
  const cur = current();
  if (cur) return start(cur, true);
  const next = pickNext();
  if (next) await start(next); else nothingToPick();
}

// Rests the playlist that is really playing. Nothing playing, or not one of yours: nothing rests.
async function bored() {
  const now = await api('GET', '/me/player');
  const playing = follow(now);
  const before = { picks: picks(), current: load('current', null) };
  const next = pickNext();
  if (!next) return nothingToPick();
  const device = await start(next, false, now?.device);
  if (!device) return;
  if (!playing) return forget('undo'); // it was not yours, so there is nothing to go back to
  save('picks', picks().map(p => p.id === playing.id ? { ...p, restUntil: Date.now() + REST_DAYS * DAY } : p));
  save('undo', { ...before, next: next.id, at: Date.now() });
  say(`Playing ${next.name}${where(device)}. ${playing.name} rests 2 weeks.`, false, () => run(undo, true));
}

// The last switch, while Undo still makes sense: under an hour old, and that playlist is still the one playing.
function lastSwitch() {
  const before = load('undo', null);
  return before && Date.now() - before.at < HOUR && load('current', null) === before.next
    && picks().some(p => p.id === before.current) ? before : null;
}

const isResting = p => p.restUntil > Date.now();

function wake(ids) {
  save('picks', picks().map(p => ids.includes(p.id) ? { ...p, restUntil: 0 } : p));
  renderLists();
  render();
}

// The Playlists sheet: tap one to play it, wake the resting ones.
function renderLists() {
  $('listrows').replaceChildren(...picks().map(p => {
    const days = Math.ceil((p.restUntil - Date.now()) / DAY);
    const note = isResting(p) ? `Resting, ${days} ${days === 1 ? 'day' : 'days'} left` : '';
    const choose = button('', () => {
      $('lists').close();
      run(() => start(p), true);
    }, 'choose');
    choose.append(cover(p.image, 'thumb'), el('span', '', p.name, ...(note ? [el('small', '', note)] : [])));
    const row = el('div', 'listrow', choose);
    if (note) {
      const up = button('Wake', () => wake([p.id]), 'quiet');
      up.setAttribute('aria-label', `Wake ${p.name}`);
      row.append(up);
    }
    return row;
  }));
  $('wakeall').hidden = !picks().some(isResting);
}

function openLists() {
  renderLists();
  $('lists').showModal();
}

// A tap outside a sheet closes it.
function closeOutside(sheet) {
  sheet.onclick = e => {
    const box = sheet.getBoundingClientRect?.();
    if (e.target !== sheet || !box) return;
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) sheet.close();
  };
}

async function undo() {
  const before = lastSwitch();
  const back = before && before.picks.find(p => p.id === before.current);
  if (!back || !await start(back)) return;
  // Reverse only what Bored changed, so later edits to your picks stay.
  const was = id => before.picks.find(p => p.id === id);
  save('picks', picks().map(p => {
    if (p.id === back.id) return { ...p, restUntil: back.restUntil };
    if (p.id === before.next && was(p.id)) return { ...p, lastPlayed: was(p.id).lastPlayed };
    return p;
  }));
  forget('undo');
  say('Back to ' + back.name);
}

async function openPicker() {
  await loadPlaylists();
  renderPicker();
  show('pick');
}

async function boot() {
  document.title = $('appname').textContent = $('homename').content = APP_NAME;
  if (!CONFIGURED) { $('setup').hidden = false; return; }
  const last = load('genre', null);
  genre = openable(last) ? last : null; // the genre used last, if its data is here
  const home = () => genre ? 'main' : 'first';
  // Signed-in devices go straight to the app, without a flash of the sign-in screen.
  show(load('tokens') && !location.search ? home() : 'login');
  const signedIn = !!load('tokens');
  await run(async () => {
    await handleRedirect();
    if (!load('tokens')) return;
    show(home());
    resumePending(); // likes that were still waiting when the app closed
    say('Loading…');
    if (!signedIn) await sync(); // a fresh sign-in had no token when run() synced
    if (!genre) { renderChoices(); lookOld(); return say(''); }
    if (!picks().length) return openPicker();
    // Spotify limits how often playlists can be listed, so names and counts refresh once a day.
    // "Edit playlists" always asks again. Stamped first: a blocked request is not repeated on every open.
    if (Date.now() - load('listedAt', 0) < DAY) return say('');
    save('listedAt', Date.now());
    await loadPlaylists();
  });
  renderChoices();
  if (genre) readPlayer('open');
}

$('signin').onclick = $('reauthbtn').onclick = () => run(login);
$('listsbtn').onclick = openLists;
$('closelists').onclick = () => $('lists').close();
$('wakeall').onclick = () => wake(picks().map(p => p.id));
closeOutside($('lists'));
$('edit').onclick = () => { $('lists').close(); run(openPicker); };
$('done').onclick = async () => { await run(async () => { savePicks(); show('main'); }); showTab(tab); };
$('play').onclick = () => run(playCurrent, true);
$('bored').onclick = () => pickNext() ? run(bored, true) : openLists(); // all resting: wake one there
$('undo').onclick = () => run(undo, true);
$('retry').onclick = () => lastAction && run(lastAction, lastQuick);
$('toastok').onclick = () => { staying = false; say(''); };
for (const t in TABS) $('tab-' + t).onclick = () => showTab(t);
$('toastundo').onclick = () => {
  const action = toastAction;
  say('');
  action?.();
};
$('signout').onclick = () => { logout(); location.reload(); };
