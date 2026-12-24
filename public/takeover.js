// What this browser saved before there were genres, under plain keys (`picks`, `keeps`, ...). Those keys
// are never deleted. While they hold something the server does not have, it is sent: into the old row
// while `first` is not opened, and joined into `first` once that is opened and has arrived here. Both use
// the same merge rules, with the times saved here.

// Stands for the plain keys wherever a genre is named. No genre id can contain `*`.
const OLD = 'old*';

// In the shape the old version sent it. Null when there is nothing.
function oldData() {
  const stamps = load('stamps', {}, OLD);
  const mine = {};
  for (const k of SYNCED) {
    const v = load(k, null, OLD);
    if (v !== null && (stamps[k] || !empty(v))) mine[k] = { v, t: stamps[k] || 1 }; // 1: saved before syncing existed
  }
  return Object.keys(mine).length ? mine : null;
}

// A short mark of what the server has, saved as `oldSent`. It is a mark of the content, not a yes or no:
// a tab of the old version can still change these keys afterwards, and that must be sent too.
function fingerprint(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${h}`;
}

function oldUnsent() {
  const mine = oldData();
  return !!mine && load('oldSent', null) !== fingerprint(JSON.stringify(mine));
}

// True: nothing is left to send. 'joined': just joined into `first`. 'waiting': `first` was opened elsewhere
// and has not arrived here yet. False: it could not be sent, so it is tried again with the next sync.
let takingOver = null;
const takeOver = () => takingOver ||= sendOld().finally(() => { takingOver = null; });

async function sendOld() {
  if (!oldUnsent()) return true;
  if (!load('tokens')) return false;
  // Joined only after the genre has arrived here once, so it is surely opened and this device has its data.
  const join = load('ready', false, FIRST);
  if (!join && info(FIRST)) return 'waiting';
  const mine = oldData();
  const body = JSON.stringify(join ? { genre: FIRST, data: mine, genres: {} } : mine);
  try {
    const res = await fetch('/sync', {
      method: 'POST', keepalive: new Blob([body]).size < 60000,
      headers: { Authorization: 'Bearer ' + await getToken() }, body, signal: AbortSignal.timeout(8000)
    });
    if (res.status === 409 && !join) return 'waiting'; // opened meanwhile: nothing was changed
    if (!res.ok) return false;
    // Remembered for this browser only: every other device has its own old data to send.
    save('oldSent', fingerprint(JSON.stringify(mine)));
    if (!join) save('hasOld', true); // the old row exists now, so it is offered to bring over
    return join ? 'joined' : true;
  } catch (e) {
    console.warn('Old data not sent', e.message);
    return false;
  }
}

// `first` was opened elsewhere and this device has old data for it: fetch it, without waiting for a tap.
const oldWaiting = () => !!info(FIRST) && !load('ready', false, FIRST) && oldUnsent();

// A half-finished search and "Undo last switch" live only in this browser. Copied once, when `first` arrives.
function adoptLocal() {
  for (const k of ['found', 'undo']) {
    const value = load(k, null, OLD);
    if (value !== null && load(k, null, FIRST) === null) save(k, value, FIRST);
  }
}

// Whether there is a row from before genres, for the first screen and the genre list. Unknown counts as
// yes: "Bring over" cannot lose anything, and says so itself when nothing is saved.
async function lookOld() {
  if (info(FIRST) || !load('tokens')) return;
  try {
    const [first] = await ask('/move/look', {});
    save('hasOld', !!first.counts);
    renderChoices();
  } catch (e) {
    console.warn('Could not look', e.message);
  }
}
