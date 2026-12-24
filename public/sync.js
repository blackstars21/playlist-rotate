// Shared memory between your devices. Newest change wins, one item at a time.
const SYNCED = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps'];
let held = false;
const timers = {};        // genre -> its waiting sync
const dirty = new Set();  // genres changed here and not sent yet

const empty = v => Array.isArray(v) && !v.length;

function stamp(key, g) {
  const stamps = load('stamps', {}, g);
  // Always later than the last one, so two changes in the same millisecond still count as two.
  localStorage.setItem(at('stamps', g), JSON.stringify({ ...stamps, [key]: Math.max(Date.now(), (stamps[key] || 0) + 1) }));
  dirty.add(g);
  clearTimeout(timers[g]);
  if (!held) timers[g] = setTimeout(() => sync(g), 500);
}

// While likes are queued, changes wait and go in one sync at the end.
function holdSync(on) {
  held = on;
  if (on) Object.values(timers).forEach(clearTimeout);
}

// The genre on screen, and any other with changes still waiting.
const syncAll = () => Promise.all([...new Set([genre, ...dirty])].map(g => sync(g)));

// Genres added or edited on another device join the ones here: newest wins, none is dropped.
function mergeGenres(theirs) {
  const mine = load('genres', {});
  let changed = false;
  for (const [id, entry] of Object.entries(theirs || {})) {
    if (Object.hasOwn(mine, id) && !(entry.t > mine[id].t)) continue;
    mine[id] = entry;
    changed = true;
  }
  if (changed) save('genres', mine);
  return changed;
}

// A refusal means your changes stay on this device only, so it is said, once.
const UNSAVED = {
  403: 'the server does not accept this Spotify account',
  409: 'the server does not know this genre',
  413: 'there is too much saved for one genre'
};
let toldUnsaved = false, unsavedNote = '';
function tellUnsaved() {
  if (!unsavedNote || busy) return; // said when the work in hand is done, so it is not written over
  say(unsavedNote, false, undefined, true);
  unsavedNote = '';
}

// One genre's data and the genre list. It writes only to `g`, also if you have switched since.
// Never blocks the app: if it fails, the next sync sends everything again. True when it worked.
async function sync(g = genre) {
  if (!load('tokens')) return false;
  if (g === OLD) dirty.delete(g); // changed by a job queued before genres
  // What only this device has goes first. Joined while another genre is asked for: fetch the result too.
  const sent = oldUnsent() ? await takeOver() : true;
  if (sent === 'joined' && g !== FIRST) sync(FIRST);
  if (g === OLD) return !!sent;
  const was = dirty.delete(g);
  const failed = () => { if (was) dirty.add(g); return false; };
  try {
    const stamps = load('stamps', {}, g);
    const mine = {};
    for (const k of g ? SYNCED : []) {
      const v = load(k, null, g);
      if (v !== null && (stamps[k] || !empty(v))) mine[k] = { v, t: stamps[k] || 1 }; // 1: saved before syncing existed
    }
    const body = JSON.stringify({ genre: g, data: mine, genres: load('genres', {}) });
    const res = await fetch('/sync', {
      // Browsers reject keepalive bodies over 64 KB.
      method: 'POST', keepalive: new Blob([body]).size < 60000,
      headers: { Authorization: 'Bearer ' + await getToken() },
      body, signal: AbortSignal.timeout(8000) // actions wait for this
    });
    if (!res.ok) {
      if (UNSAVED[res.status] && !toldUnsaved) {
        toldUnsaved = true;
        unsavedNote = `Changes are not being saved between devices: ${UNSAVED[res.status]}.`;
        tellUnsaved();
      }
      return failed();
    }
    const answer = await res.json();
    if (mergeGenres(answer.genres)) genresChanged();
    if (g !== FIRST && oldWaiting()) sync(FIRST);
    if (!g) return true;
    const theirs = answer.data || {};
    const now = load('stamps', {}, g); // may have moved while we waited
    let changed = false;
    // Another device has fetched newer finds: they replace the old ones here, even after a tap on those.
    const newFinds = (theirs.batchAt?.v || 0) > load('batchAt', 0, g);
    for (const k of SYNCED) {
      const remote = theirs[k];
      if (!remote || (remote.t < (now[k] || 0) && !(k === 'batch' && newFinds))) continue;
      let value = remote.v;
      // Never let an empty list replace one this device has not shared yet.
      if (!now[k] && empty(value) && load(k, [], g).length) { stamp(k, g); continue; }
      // First meeting of two devices: keep both lists.
      if (!now[k] && (k === 'judged' || k === 'seeds')) value = [...new Set([...value, ...load(k, [], g)])];
      if (localStorage.getItem(at(k, g)) !== JSON.stringify(value)) changed = true;
      localStorage.setItem(at(k, g), JSON.stringify(value));
      now[k] = remote.t;
      localStorage.setItem(at('stamps', g), JSON.stringify({ ...load('stamps', {}, g), [k]: remote.t }));
      if (Array.isArray(value) && value.length !== remote.v.length) stamp(k, g); // send the joined list back
    }
    if (g === FIRST && !load('ready', false, g)) adoptLocal();
    save('ready', true, g); // this device now has the genre's data, so it may be opened and changed
    if (changed && g === genre && !$('main').hidden) {
      render();
      if (tab === 'finds') { renderSeeds(); renderFinds(); }
    }
    // The genre has arrived, so old data still unsent is joined into it, and the joined result fetched.
    if (g === FIRST && oldUnsent() && await takeOver() === 'joined') return sync(g);
    return true;
  } catch (e) {
    console.warn('Not synced', e.message);
    return failed();
  }
}

// Coming back to the app fires both events, so one sync covers them. Leaving always syncs.
let returnedAt = 0;
function back() {
  if (Date.now() - returnedAt < 2000) return;
  returnedAt = Date.now();
  if (load('tokens')) resumePending(); // Keeps that could not be sent
  syncAll();
  returned();
}
document.addEventListener('visibilitychange', () => { document.visibilityState === 'hidden' ? syncAll() : back(); });
window.addEventListener('focus', back);
window.addEventListener('online', () => { if (load('tokens')) resumePending(); });
