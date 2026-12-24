// Updating a copy that ran the version before genres: nothing saved may be lost or mixed up.
// The old rows are made by that version's worker; the new worker runs on real SQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import before from '../testkit/worker-before-genres.mjs';
import { app, json, wait, signedIn } from '../testkit/app.mjs';
import { d1 } from '../testkit/d1.mjs';

const find = (node, text) => {
  const words = n => typeof n === 'string' ? n : [n.textContent, ...n.children.map(words)].join(' ');
  if (typeof node === 'string') return null;
  if (node.onclick && words(node).replace(/\s+/g, ' ').trim() === text) return node;
  return node.children.map(c => find(c, text)).find(Boolean) || null;
};
// Done when nothing is running and no request is on its way for a while, background syncs included.
let flying = 0;
const settle = async a => {
  for (let quiet = 0; quiet < 40; quiet++) {
    if (flying || a.run('busy || !!queue || !!takingOver')) quiet = 0;
    await wait();
  }
};
const press = async (a, id, text) => {
  const button = find(a.elements[id], text);
  assert.ok(button, `no "${text}"`);
  await button.onclick();
  await settle(a);
};
const moveOver = async a => {
  await press(a, 'firstlist', 'Bring over my music');
  await press(a, 'movebody', 'I did that, copy it');
  await press(a, 'movebody', 'Open My music');
};

// What one device of the old version had saved, as its sync request.
const oldBody = (tag, t = 10) => ({
  picks: { v: [{ id: 'p', uri: 'u', name: 'Mine', rotate: true, lastPlayed: t, restUntil: 0 }], t },
  current: { v: 'p', t }, seeds: { v: [`${tag}-artist`], t }, judged: { v: [`${tag}|a`], t },
  artistStats: { v: { [tag]: { seen: 1, keep: 1 } }, t },
  batch: { v: [{ uri: `${tag}-find`, name: 'f', artist: tag, key: `${tag}|a`, mark: null }], t }, batchAt: { v: t * 100, t },
  findsPlaylist: { v: { id: `${tag}-finds`, uri: 'f' }, t }, filed: { v: { [`${tag}-filed`]: { ids: ['p'], name: 'Mine', unliked: true } }, t },
  keeps: { v: { [`${tag}-keep`]: { name: tag, artist: tag }, [`${tag}-gone`]: false }, t }
});
// The same as that version kept it in the browser: one plain key each, and the times in `stamps`.
const oldKeys = body => ({
  ...Object.fromEntries(Object.entries(body).map(([k, e]) => [k, JSON.stringify(e.v)])),
  stamps: JSON.stringify(Object.fromEntries(Object.entries(body).map(([k, e]) => [k, e.t])))
});
const plain = a => Object.fromEntries([...a.store].filter(([k]) => Object.hasOwn(oldKeys(oldBody('x')), k)));

async function cloud(t, ...bodies) {
  t.mock.method(globalThis, 'fetch', async () => json({ id: 'me' }));
  t.mock.method(console, 'error', () => {});
  const env = { OWNER: 'me', DB: d1() };
  const post = (handler, path, body) => handler.fetch(new Request('http://test' + path, {
    method: 'POST', headers: { Authorization: 'Bearer t' }, body: typeof body === 'string' ? body : JSON.stringify(body)
  }), env);
  for (const body of bodies) assert.equal((await post(before, '/sync', body)).status, 200);
  const net = { down: () => false, spotify: [], posts: [], answer: () => json({ items: [] }) };
  const answer = async (url, o) => {
    if (net.down(url)) throw new TypeError('Failed to fetch');
    if (url.startsWith('/')) {
      net.posts.push([url, JSON.parse(o.body)]);
      return post(worker, url, o.body);
    }
    net.spotify.push(`${o.method} ${decodeURIComponent(url.replace('https://api.spotify.com/v1', ''))}`);
    return net.answer(url, o);
  };
  net.fetch = async (url, o) => {
    flying++;
    try { return await answer(url, o); } finally { flying--; }
  };
  const device = async (saved = {}) => {
    const a = await app(net.fetch, { tokens: signedIn(), ...saved }, {});
    await settle(a);
    return a;
  };
  // The app closed and opened again: the same browser storage.
  const reload = a => device(Object.fromEntries(a.store));
  const row = (name = 'me') => JSON.parse(env.DB.dump()[name] ?? 'null');
  // Another device opens the genre.
  const openElsewhere = async () => {
    assert.equal((await post(worker, '/move/copy', { id: 'first' })).status, 200);
    const res = await post(worker, '/move/open', {
      id: 'first', genre: { name: 'My music', main: '', words: [], groups: [{ label: '', artists: [] }, { label: '', artists: [] }] }
    });
    assert.equal(res.status, 200);
  };
  return { env, net, device, reload, row, openElsewhere, post };
}
const joins = net => net.posts.filter(([url, b]) => url === '/sync' && b.genre === 'first' && b.genres && !Object.keys(b.genres).length).length;
const values = body => Object.fromEntries(Object.entries(body).map(([k, e]) => [k, e.v]));

test('updating: every saved value ends up in the first genre, and nothing old is changed or deleted', async t => {
  const body = oldBody('mine');
  const w = await cloud(t, body);
  const saved = w.env.DB.dump().me;
  const a = await w.device(oldKeys(body));
  assert.equal(a.elements.first.hidden, false);
  assert.ok(find(a.elements.firstlist, 'Bring over my music'));
  assert.equal(find(a.elements.firstlist, 'Start with my music'), null);
  await moveOver(a);
  assert.equal(a.run('genre'), 'first');
  for (const [k, v] of Object.entries(values(body))) {
    assert.deepEqual(a.get(k, 'first'), v, k);
    assert.deepEqual(w.row('me/g/first')[k].v, v, 'server ' + k);
  }
  assert.equal(w.env.DB.dump().me, saved);
  assert.equal(w.env.DB.dump()['me/backup/first'], saved);
  assert.deepEqual(plain(a), oldKeys(body));
});

test('what only this device has reaches the old row on start, by the old merge rules', async t => {
  const server = oldBody('server', 20), mine = oldBody('mine', 10);
  mine.seeds = { v: ['newer'], t: 30 };
  const w = await cloud(t, server);
  const then = await cloud(t, server);
  await then.post(before, '/sync', mine);
  const a = await w.device(oldKeys(mine));
  assert.equal(w.env.DB.dump().me, then.env.DB.dump().me); // exactly what the old worker would have saved
  assert.deepEqual(w.row().seeds.v, ['newer']);
  assert.deepEqual(w.row().judged.v.sort(), ['mine|a', 'server|a']);
  await moveOver(a);
  assert.deepEqual(a.get('judged', 'first').sort(), ['mine|a', 'server|a']);
  assert.ok(a.get('keeps', 'first')['mine-keep'] && a.get('keeps', 'first')['server-keep']);
  assert.equal(joins(w.net), 0); // it is already part of the copy
});

test('data saved before anything was ever synced is not lost', async t => {
  const w = await cloud(t);
  const a = await w.device({ picks: JSON.stringify([{ id: 'p', name: 'Mine' }]), seeds: '["only here"]' });
  assert.deepEqual(w.row().seeds, { v: ['only here'], t: 1 });
  assert.ok(find(a.elements.firstlist, 'Bring over my music'));
  await moveOver(a);
  assert.deepEqual(a.get('seeds', 'first'), ['only here']);
});

test('offline on start: nothing can be copied until this device has sent its data', async t => {
  const w = await cloud(t, oldBody('server'));
  w.net.down = () => true;
  const a = await w.device(oldKeys(oldBody('mine', 20)));
  await press(a, 'firstlist', 'Bring over my music'); // offered while unknown
  await press(a, 'movebody', 'I did that, copy it');
  assert.ok(find(a.elements.movebody, 'Try again'));
  w.net.down = (url, down = url === '/sync') => down; // the old data still cannot get through
  await press(a, 'movebody', 'Try again');
  assert.ok(!w.net.posts.some(([url]) => url === '/move/copy'));
  w.net.down = () => false;
  await press(a, 'movebody', 'Try again');
  await press(a, 'movebody', 'Open My music');
  assert.deepEqual(a.get('judged', 'first').sort(), ['mine|a', 'server|a']);
});

test('a device that comes after the move joins its unsent data into the genre, once', async t => {
  const shared = oldBody('shared', 20);
  const w = await cloud(t, shared);
  await w.openElsewhere();
  const frozen = w.env.DB.dump().me;
  const mine = oldBody('late', 10);
  mine.seeds = { v: ['late-artist'], t: 30 };
  mine.keeps.v['shared-keep'] = false; // older than the genre's, which has it: the newer side wins
  const a = await w.device({ ...oldKeys(mine), found: '[{"uri":"half"}]', undo: '{"at":1}' });
  assert.equal(w.env.DB.dump().me, frozen);
  const saved = w.row('me/g/first');
  assert.deepEqual([...saved.judged.v].sort(), ['late|a', 'shared|a']);
  assert.ok(saved.keeps.v['late-keep'] && saved.keeps.v['shared-keep'] && saved.filed.v['late-filed'] && saved.filed.v['shared-filed']);
  assert.deepEqual(saved.seeds.v, ['late-artist']); // changed later than the genre's
  assert.deepEqual(saved.picks.v, shared.picks.v);  // changed earlier
  for (const [k, e] of Object.entries(saved)) assert.deepEqual(a.get(k, 'first'), e.v, 'here ' + k);
  assert.deepEqual(a.get('found', 'first'), [{ uri: 'half' }]);
  assert.deepEqual(a.get('undo', 'first'), { at: 1 });
  assert.deepEqual(plain(a), oldKeys(mine));
  assert.equal(joins(w.net), 1);
  const b = await w.reload(a);
  await press(b, 'firstlist', 'My music');
  await b.run('sync()');
  assert.equal(joins(w.net), 1);
});

test('a join that cannot get through is tried again, also after the app was closed', async t => {
  const w = await cloud(t, oldBody('shared', 20));
  await w.openElsewhere();
  w.net.down = () => true;
  const a = await w.device(oldKeys(oldBody('late')));
  assert.equal(a.get('oldSent'), null);
  w.net.down = () => false;
  let failed = false;
  const post = w.env.DB.prepare;
  w.env.DB.prepare = sql => { // the first write of the join fails
    if (!failed && sql.startsWith('UPDATE state SET data = ?2 WHERE user = ?1 AND data = ?3')) { failed = true; throw new Error('database away'); }
    return post(sql);
  };
  const b = await w.reload(a);
  assert.equal(failed, true);
  assert.equal(b.get('oldSent'), null);
  assert.ok(!w.row('me/g/first').judged.v.includes('late|a'));
  const c = await w.reload(b);
  assert.ok(w.row('me/g/first').judged.v.includes('late|a'));
  assert.ok(c.get('judged', 'first').includes('late|a'));
});

test('a tab of the old version that changes things afterwards is still sent, before and after the move', async t => {
  const w = await cloud(t, oldBody('shared'));
  const a = await w.device(oldKeys(oldBody('mine')));
  const change = (key, v, at) => {
    a.store.set(key, JSON.stringify(v));
    a.store.set('stamps', JSON.stringify({ ...JSON.parse(a.store.get('stamps')), [key]: at }));
  };
  change('judged', ['mine|a', 'old-tab'], 50);
  await a.run('sync()');
  assert.ok(w.row().judged.v.includes('old-tab'));
  await moveOver(a);
  change('judged', ['mine|a', 'old-tab', 'after'], 60);
  const frozen = w.env.DB.dump().me;
  await a.run('sync()');
  await settle(a);
  assert.equal(w.env.DB.dump().me, frozen);
  assert.ok(w.row('me/g/first').judged.v.includes('after'));
  assert.ok(a.get('judged', 'first').includes('after'));
});

test('two devices with unsent data: each sends its own', async t => {
  const w = await cloud(t, oldBody('shared', 20));
  await w.openElsewhere();
  await w.device(oldKeys(oldBody('one')));
  await w.device(oldKeys(oldBody('two')));
  assert.deepEqual(w.row('me/g/first').judged.v.sort(), ['one|a', 'shared|a', 'two|a']);
});

// A Keep that was waiting when the old version was closed: its mark and keep are saved, the job names no genre.
function waitingKeep() {
  const body = oldBody('mine', 20);
  body.batch.v = [{ uri: 'song', name: 'Waiting', artist: 'x', key: 'x|w', mark: 'keep' }];
  body.keeps.v.song = { name: 'Waiting', artist: 'x' };
  body.judged.v = ['x|w'];
  body.artistStats.v = { x: { seen: 4, keep: 3 }, other: { seen: 9, keep: 9 } };
  const job = { id: 1.5, uri: 'song', like: true, from: null, to: 'keep', song: { uri: 'song', key: 'x|w', name: 'Waiting', artist: 'x' } };
  return { body, saved: { ...oldKeys(body), pending: JSON.stringify([job]) } };
}
const likes = net => net.spotify.filter(c => c === 'PUT /me/library?uris=song').length;
const liking = net => { net.answer = () => json({}); };

for (const elsewhere of [false, true]) {
  test(`a waiting Keep is sent once, through offline and reloads${elsewhere ? ', when the move was done elsewhere' : ''}`, async t => {
    const w = await cloud(t, oldBody('shared'));
    if (elsewhere) await w.openElsewhere();
    liking(w.net);
    const { saved } = waitingKeep();
    w.net.down = () => true;
    let a = await w.device(saved);
    a = await w.reload(a);
    assert.equal(likes(w.net), 0);
    assert.equal(a.get('pending').length, 1);
    w.net.down = () => false;
    a = await w.reload(a);
    assert.equal(likes(w.net), 1);
    assert.deepEqual(a.get('pending'), []);
    a = await w.reload(a);
    a.run('resumePending()');
    await settle(a);
    assert.equal(likes(w.net), 1);
    const kept = elsewhere ? w.row('me/g/first') : w.row();
    assert.ok(kept.keeps.v.song);
    assert.deepEqual(kept.artistStats.v.x, { seen: 4, keep: 3 });
  });
}

test('a waiting Keep that Spotify refuses is put back in the old data, and no half genre is made', async t => {
  const w = await cloud(t, oldBody('shared'));
  w.net.answer = () => json({ error: { message: 'no' } }, 403);
  const a = await w.device(waitingKeep().saved);
  assert.match(a.elements.status.textContent, /Could not keep Waiting \(My music\)/);
  assert.deepEqual(a.get('pending'), []);
  assert.ok(![...a.store.keys()].some(k => k.startsWith('g:')));
  const row = w.row();
  assert.equal(row.keeps.v.song, false);
  assert.equal(row.batch.v[0].mark, null);
  assert.deepEqual(row.artistStats.v, { x: { seen: 3, keep: 2 }, other: { seen: 9, keep: 9 } });
  await moveOver(a);
  assert.equal(a.get('keeps', 'first').song, false);
  assert.deepEqual(a.get('artistStats', 'first').other, { seen: 9, keep: 9 });
});

test('a waiting Undo of a filed Keep also takes it out of the playlist, and records that', async t => {
  const w = await cloud(t, oldBody('shared'));
  w.net.answer = () => json({});
  const body = oldBody('mine', 20);
  body.filed.v.song = { ids: ['list'], name: 'Mine', unliked: true };
  const job = { id: 2, uri: 'song', like: false, from: 'keep', to: null, song: { uri: 'song', key: 'x|w', name: 'W', artist: 'x' } };
  const a = await w.device({ ...oldKeys(body), pending: JSON.stringify([job]) });
  assert.deepEqual(w.net.spotify.filter(c => c.startsWith('DELETE')), ['DELETE /playlists/list/items', 'DELETE /me/library?uris=song']);
  assert.equal(w.row().filed.v.song, false);
  assert.equal(JSON.parse(a.store.get('filed')).song, false);
});

test('a sign-in that is needed first: old data and waiting Keeps stay until then', async t => {
  const w = await cloud(t, oldBody('shared'));
  const { saved } = waitingKeep();
  const a = await app(w.net.fetch, { ...saved, tokens: 'null' }, {});
  await settle(a);
  assert.equal(w.net.posts.length + w.net.spotify.length, 0);
  assert.equal(JSON.parse(a.store.get('pending')).length, 1);
});
