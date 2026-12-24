// Shared memory between your devices. Newest change wins, one item at a time.
const SYNCED = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps'];
let syncTimer, held = false;

const empty = v => Array.isArray(v) && !v.length;

function stamp(key) {
  const stamps = load('stamps', {});
  // Always later than the last one, so two changes in the same millisecond still count as two.
  localStorage.setItem('stamps', JSON.stringify({ ...stamps, [key]: Math.max(Date.now(), (stamps[key] || 0) + 1) }));
  clearTimeout(syncTimer);
  if (!held) syncTimer = setTimeout(sync, 500);
}

// While likes are queued, changes wait and go in one sync at the end.
function holdSync(on) {
  held = on;
  if (on) clearTimeout(syncTimer);
}

// Never blocks the app: if it fails, the next sync sends everything again.
async function sync() {
  if (!load('tokens')) return;
  try {
    const stamps = load('stamps', {});
    const mine = {};
    for (const k of SYNCED) {
      const v = load(k, null);
      if (v !== null && (stamps[k] || !empty(v))) mine[k] = { v, t: stamps[k] || 1 }; // 1: saved before syncing existed
    }
    const body = JSON.stringify(mine);
    const res = await fetch('/sync', {
      // Browsers reject keepalive bodies over 64 KB.
      method: 'POST', keepalive: new Blob([body]).size < 60000,
      headers: { Authorization: 'Bearer ' + await getToken() },
      body, signal: AbortSignal.timeout(8000) // actions wait for this
    });
    if (!res.ok) return;
    const theirs = await res.json();
    const now = load('stamps', {}); // may have moved while we waited
    let changed = false;
    // Another device has fetched newer finds: they replace the old ones here, even after a tap on those.
    const newFinds = (theirs.batchAt?.v || 0) > load('batchAt', 0);
    for (const k of SYNCED) {
      const remote = theirs[k];
      if (!remote || (remote.t < (now[k] || 0) && !(k === 'batch' && newFinds))) continue;
      let value = remote.v;
      // Never let an empty list replace one this device has not shared yet.
      if (!now[k] && empty(value) && load(k, []).length) { stamp(k); continue; }
      // First meeting of two devices: keep both lists.
      if (!now[k] && (k === 'judged' || k === 'seeds')) value = [...new Set([...value, ...load(k, [])])];
      if (localStorage.getItem(k) !== JSON.stringify(value)) changed = true;
      localStorage.setItem(k, JSON.stringify(value));
      now[k] = remote.t;
      localStorage.setItem('stamps', JSON.stringify({ ...load('stamps', {}), [k]: remote.t }));
      if (Array.isArray(value) && value.length !== remote.v.length) stamp(k); // send the joined list back
    }
    if (changed && !$('main').hidden) {
      render();
      if (tab === 'finds') { renderSeeds(); renderFinds(); }
    }
  } catch (e) {
    console.warn('Not synced', e.message);
  }
}

// Coming back to the app fires both events, so one sync covers them. Leaving always syncs.
let returnedAt = 0;
function back() {
  if (Date.now() - returnedAt < 2000) return;
  returnedAt = Date.now();
  if (load('tokens')) resumePending(); // Keeps that could not be sent
  sync();
  returned();
}
document.addEventListener('visibilitychange', () => { document.visibilityState === 'hidden' ? sync() : back(); });
window.addEventListener('focus', back);
window.addEventListener('online', () => { if (load('tokens')) resumePending(); });
