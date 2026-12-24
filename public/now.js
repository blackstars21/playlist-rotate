// The Now screen: what Spotify is really playing. It asks only when something should have changed,
// never on a timer loop, because Spotify limits how often it can be asked.
let np = null;          // last known player: song, playing or not, and where in it
let lastRead = 0, actions = 0, reading = false, soonTimer, endTimer, tickTimer;
const AUTO_GAP = 30000; // least time between reads nobody asked for

const watching = () => tab === 'now-tab' && !$('main').hidden && document.visibilityState !== 'hidden' && !!load('tokens');
const elapsed = () => Math.min(np.duration, np.progress + (np.playing ? Date.now() - np.readAt : 0));

// why: 'open' (app or tab), 'soon' (after a playback action), 'return' (back to the app), 'ended' (song over).
async function readPlayer(why) {
  if (!watching() || (reading && why !== 'soon')) return;
  const since = Date.now() - lastRead;
  if ((why === 'return' || why === 'ended') && since < AUTO_GAP) return;
  if (why === 'open' && since < 2000) return;
  lastRead = Date.now();
  reading = true;
  const at = actions, was = np?.item?.uri, asked = genre;
  try {
    const now = await api('GET', '/me/player');
    if (at !== actions) return; // something was pressed since: this answer is out of date
    np = now?.item ? {
      item: now.item, playing: !!now.is_playing, progress: now.progress_ms || 0, duration: now.item.duration_ms || 0,
      context: now.context, disallows: now.actions?.disallows || {}, readAt: Date.now()
    } : null;
    if (asked === genre) follow(now); // nothing is written to a genre you switched to meanwhile
    render();
    // One more look when the song should be over. Not again if Spotify still reports the finished one.
    if (!(why === 'ended' && np?.item.uri === was && np.duration - np.progress < 5000)) whenOver();
  } catch { /* quiet: the last state stays */ } finally {
    reading = false;
  }
}

function whenOver() {
  clearTimeout(endTimer);
  if (!np?.playing || !np.duration) return;
  endTimer = setTimeout(() => readPlayer('ended'), Math.max(np.duration - elapsed() + 1000, lastRead + AUTO_GAP - Date.now()));
}

function readSoon() {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(() => readPlayer('soon'), 1000);
}

// Coming back to the app (called by sync.js, which already guards against double events).
function returned() {
  if (np) tick();
  readPlayer('return');
}

const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

// Moves the progress bar between reads.
function tick() {
  clearTimeout(tickTimer);
  if (!np?.duration) return;
  const done = elapsed();
  $('fill').style?.setProperty('width', done / np.duration * 100 + '%');
  $('elapsed').textContent = clock(done);
  $('remaining').textContent = '-' + clock(np.duration - done);
  $('scrub').setAttribute('aria-label', `${clock(done)} played, ${clock(np.duration - done)} left`);
  if (np.playing && watching()) tickTimer = setTimeout(tick, 1000 - done % 1000);
}

// Playback buttons act at once; they never wait behind other work.
async function playback(action) {
  lastAction = () => playback(action); // for "Try again"
  actions++;
  try {
    say('');
    await action();
  } catch (e) {
    if (/no active device|device not found/i.test(e.message)) say('Open Spotify first.', true);
    else say(problem(e));
  }
  readSoon();
}

function markPlaying(on) {
  if (!np) return;
  np = { ...np, progress: elapsed(), playing: on, readAt: Date.now(), disallows: { ...np.disallows, pausing: false, resuming: false } };
  render();
}

// Pause or resume the loaded song. The button flips first and flips back if Spotify refuses.
const setPlaying = on => playback(async () => {
  markPlaying(on);
  try {
    await api('PUT', '/me/player/' + (on ? 'play' : 'pause'));
  } catch (e) {
    markPlaying(!on);
    // No active device: wake an open Spotify app.
    if (!on || e.status !== 404) throw e;
    const device = await pickDevice();
    if (!device) return say('Open Spotify first.', true);
    await api('PUT', '/me/player/play?device_id=' + encodeURIComponent(device.id));
    markPlaying(true);
    if (where(device)) say(`Playing${where(device)}`);
  }
});

const skipTo = way => playback(() => api('POST', '/me/player/' + way));

const isLoaded = uri => !!np && (np.item.uri === uri || np.item.linked_from?.uri === uri);

// Remembers a song this app just started, so every screen shows it without asking Spotify.
function heard(song, context) {
  np = {
    item: {
      uri: song.uri, name: song.name, artists: [{ name: song.artist }],
      album: { images: song.image ? [{ url: song.image }] : [] }, external_urls: { spotify: song.url }
    },
    playing: true, progress: 0, duration: 0, context: context && { uri: context }, disallows: {}, readAt: Date.now()
  };
  render();
}

// The play button of one song on Finds or Sort.
function playSong(song, body) {
  if (isLoaded(song.uri)) return setPlaying(!np.playing);
  return playback(async () => {
    const device = await play(body, false);
    if (!device) return say('Open Spotify first.', true);
    heard(song, body.context_uri);
    say(`Playing ${song.name}${where(device)}`);
  });
}

// Play or Pause on those buttons, `words` adds the text.
function songButton(node, uri, name, words) {
  if (!node) return;
  const on = !!uri && isLoaded(uri) && np.playing;
  node.innerHTML = icon(on ? 'pause' : 'play') + (words ? (on ? 'Pause' : 'Play') : '');
  node.setAttribute('aria-label', `${on ? 'Pause' : 'Play'} ${name}`);
}

let sideShown;
function renderSide() {
  const key = JSON.stringify(picks().map(p => [p.id, p.name, p.image]));
  if (key === sideShown) return;
  sideShown = key;
  $('sidelists').replaceChildren(...picks().map(p => {
    const b = button('', () => run(() => start(p), true));
    b.append(cover(p.image, 'thumb'), el('span', '', p.name));
    return el('li', '', b);
  }));
}

function render() {
  renderGenre();
  const cur = current();
  const item = np?.item;
  const from = item && picks().find(p => p.uri === np.context?.uri);
  $('fromlabel').textContent = !item ? 'Not playing' : from ? 'Playing from' : 'Playing on Spotify';
  $('fromname').textContent = from?.name || '';
  const name = item ? item.name : cur ? cur.name : 'Nothing picked yet';
  if ($('now').textContent !== name) {
    $('now').textContent = name;
    enter($('now'));
  }
  $('nowartist').textContent = item ? (item.artists?.map(a => a.name).join(', ') || item.show?.name || '') : '';
  $('nowopen').href = item?.external_urls?.spotify || 'https://open.spotify.com/';
  const image = item ? (item.album?.images || item.images)?.[0]?.url : cur?.image;
  setCover($('nowart'), image);
  tint('now-tab', image, name);

  $('play').hidden = !!item;
  $('transport').hidden = !item;
  $('scrub').hidden = !np?.duration;
  if (item) {
    const toggle = $('toggle');
    toggle.innerHTML = icon(np.playing ? 'pause' : 'play');
    toggle.setAttribute('aria-label', np.playing ? 'Pause' : 'Play');
    toggle.disabled = !!np.disallows[np.playing ? 'pausing' : 'resuming'];
    $('prev').disabled = !!np.disallows.skipping_prev;
    $('next').disabled = !!np.disallows.skipping_next;
  }
  tick();

  const next = pickNext();
  const resting = !next && picks().some(p => p.rotate && isResting(p));
  $('bored').disabled = !next && !resting;
  $('nextup').textContent = next ? next.name : resting ? 'All others resting' : 'No other playlist';
  $('chevron').toggleAttribute('hidden', !next && !resting);
  const before = lastSwitch();
  $('undo').hidden = !before;
  if (before) $('undo').textContent = `Undo: back to ${picks().find(p => p.id === before.current).name}`;
  const t = load('tokens');
  $('reauth').hidden = !t || Date.now() - t.authAt < 165 * DAY;
  renderSide();
  songButtons();
}

// The buttons on the other two screens follow the same player.
function songButtons() {
  const find = batch().find(s => !s.mark);
  songButton($('findplay'), find?.uri, find?.name || '');
  if (sortSong) songButton($('sortplay'), sortSong.uri, sortSong.name, true);
}

$('toggle').onclick = () => { if (np) setPlaying(!np.playing); };
$('prev').onclick = () => skipTo('previous');
$('next').onclick = () => skipTo('next');

boot();
