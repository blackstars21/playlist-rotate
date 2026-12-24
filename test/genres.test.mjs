// The browser side of genres: nothing may cross from one to another, or be lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { app, json, wait, signedIn, TEST_GENRE, CONFIG } from '../testkit/app.mjs';
import { d1 } from '../testkit/d1.mjs';

const genre = (name, more = {}) => ({ ...TEST_GENRE, name, main: '', ...more });
const two = () => ({ a: genre('A'), b: genre('B') });
const song = n => ({ uri: n, name: n, artist: 'x', key: 'x|' + n, mark: null });
const quiet = async () => json({});
const words = node => typeof node === 'string' ? node : [node.textContent, ...node.children.map(words)].join(' ');
const find = (node, text) => {
  if (typeof node === 'string') return null;
  if (node.onclick && words(node).replace(/\s+/g, ' ').trim() === text) return node;
  return node.children.map(c => find(c, text)).find(Boolean) || null;
};
const settle = async a => { for (let i = 0; i < 30; i++) await wait(); while (a.run('busy')) await wait(); };
// Every saved value of one genre.
const all = (a, g) => JSON.stringify([...a.store].filter(([k]) => k.startsWith(`g:${g}:`)).sort());

test('the built-in genre is made from config.js, cut to what the worker accepts', async () => {
  const a = await app(quiet);
  assert.deepEqual(JSON.parse(a.run('JSON.stringify(PRESETS)')),
    { first: { name: 'My music', main: 'All songs', words: [], groups: CONFIG.groups } });
  const b = await app(quiet, {}, {}, { ...CONFIG, genreName: ' Mine ', mainPlaylist: 'm'.repeat(300),
    groups: [{ label: 'L'.repeat(50), artists: Array(250).fill('a'.repeat(70)) }] });
  const g = JSON.parse(b.run('JSON.stringify(PRESETS.first)'));
  assert.deepEqual([g.name, g.main.length, g.groups.length, g.groups[0].label.length, g.groups[0].artists.length, g.groups[0].artists[0].length],
    ['Mine', 200, 2, 40, 200, 60]);
  const env = { OWNER: 'me', DB: d1() };
  const real = globalThis.fetch;
  globalThis.fetch = async () => json({ id: 'me' });
  try {
    const res = await worker.fetch(new Request('http://test/move/open', {
      method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify({ id: 'first', genre: g })
    }), env);
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = real;
  }
});

test('your own words: latin ones whole, others anywhere; without any, only language labels', async () => {
  const a = await app(quiet);
  const bad = (list, title) => a.run(`badTitle(${JSON.stringify(list)}).test(${JSON.stringify(title)})`);
  const list = ['demo', 'édit', 'mix!', '伴奏', 'a.b'];
  for (const t of ['Song (Demo)', 'Song - édit', 'Song mix!', '晴天伴奏版', 'a.b', 'Song (Live)']) assert.equal(bad(list, t), true, t);
  for (const t of ['Democracy', 'Crédit', 'aXb', 'Japanese Denim', 'Song (Japanese)']) assert.equal(bad(list, t), false, t);
  assert.equal(bad([], 'Song (Japanese)'), true);
  assert.equal(bad([], 'Japanese Denim'), false);
});

test('each genre keeps its own picks, artists, marks and finds', async () => {
  const a = await app(quiet, {}, two());
  a.set('batch', [song('one')]);
  a.set('seeds', ['mine']);
  a.set('keeps', {});
  a.run(`api = async () => null`);
  await a.run(`judge('one', 'keep')`);
  const before = all(a, 'a');
  await a.run(`switchGenre('b')`);
  assert.equal(a.get('genre'), 'b');
  assert.equal(a.run('batch().length + seeds().length + picks().length'), 0);
  assert.equal(a.elements.card.hidden, true);
  a.run(`save('seeds', ['theirs']); save('batch', [{ uri: 'one', name: 'one', artist: 'x', key: 'x|one', mark: null }])`);
  await a.run(`judge('one', 'skip')`);
  assert.equal(all(a, 'a'), before);
  assert.deepEqual(a.get('judged', 'b'), ['x|one']);
  assert.ok(![...a.store.keys()].some(k => ['picks', 'seeds', 'batch', 'judged', 'stamps'].includes(k)));
});

test('with no genre nothing per-genre is read or written', async () => {
  const a = await app(quiet, {}, {});
  a.run(`save('picks', [{ id: 'p' }]); save('seeds', ['x']); setMark({ uri: 'u', artist: 'x', key: 'k' }, null, 'skip')`);
  assert.equal(a.run('picks().length'), 0);
  assert.ok(![...a.store.keys()].some(k => k.startsWith('g:') || ['picks', 'seeds'].includes(k)));
});

// Records Spotify calls; each waits until `release()`.
function slow(a) {
  a.run(`var calls = [], gates = [], played = [];
    api = (method, path) => new Promise((done, fail) => { calls.push(method + ' ' + decodeURIComponent(path)); gates.push({ done, fail }); });
    play = async (...args) => { played.push(args[0].offset.uri); return { id: 'd' }; };`);
  return async error => {
    await wait();
    while (a.run('gates.length')) {
      a.run(error ? `gates.shift().fail(new Error('${error}'))` : 'gates.shift().done(null)');
      await wait();
    }
  };
}

test('switching while a Keep is on its way: it finishes in its genre and plays nothing', async () => {
  const a = await app(quiet, {}, two());
  const release = slow(a);
  a.set('findsPlaylist', { id: 'f', uri: 'list' });
  a.set('batch', [song('one'), song('two')]);
  a.set('keeps', {});
  const done = a.run(`judge('one', 'keep')`);
  await wait();
  await a.run(`switchGenre('b')`);
  const b = all(a, 'b');
  await release();
  await done;
  assert.deepEqual(a.run('[...calls]').join(), 'PUT /me/library?uris=one');
  assert.equal(a.run('played.length'), 0);
  assert.equal(a.elements.status.textContent, 'Kept one.'); // from before the switch, and no longer shown
  assert.ok(!a.elements.toast.className.includes('show'));
  assert.equal(all(a, 'b'), b);
  assert.deepEqual(a.get('pending'), []);
  assert.equal(a.get('keeps').one.name, 'one');
});

test('switching while a Keep fails: it is put back in its own genre, and said by name', async () => {
  const a = await app(quiet, {}, two());
  const release = slow(a);
  a.set('batch', [song('one'), song('two')]);
  a.set('keeps', {});
  a.set('batch', [song('one')], 'b'); // the same song there
  a.set('keeps', { one: { name: 'one', artist: 'x' } }, 'b');
  const done = a.run(`judge('one', 'keep')`);
  await wait();
  await a.run(`switchGenre('b')`);
  const b = all(a, 'b');
  await release('Spotify error 403: no');
  await done;
  assert.equal(a.get('batch')[0].mark, null);
  assert.deepEqual(a.get('judged'), []);
  assert.equal(a.get('keeps').one, false);
  assert.equal(all(a, 'b'), b);
  assert.equal(a.elements.status.textContent, 'Could not keep one (A). Spotify error 403: no');
});

test('switching while offline keeps the change waiting, without an Undo for the other genre', async () => {
  const a = await app(quiet, {}, two());
  const release = slow(a);
  a.set('batch', [song('one')]);
  const done = a.run(`judge('one', 'keep')`);
  await wait();
  await a.run(`switchGenre('b')`);
  await release('Failed to fetch');
  await done;
  assert.equal(a.get('pending')[0].genre, 'a');
  assert.match(a.elements.status.textContent, /Saved here/);
  assert.equal(a.elements.toastundo.hidden, true);
});

test('switching during a sync: the answer goes to the genre that asked', async () => {
  let answer, hold = false;
  const a = await app(async (url, o) => {
    if (hold && JSON.parse(o.body).genre === 'a') return new Promise(done => { answer = done; });
    return json({});
  }, {}, two());
  hold = true;
  const syncing = a.run('sync()');
  await wait();
  await a.run(`switchGenre('b')`);
  const b = all(a, 'b');
  answer(json({ data: { seeds: { v: ['from server'], t: Date.now() } } }));
  await syncing;
  assert.deepEqual(a.get('seeds', 'a'), ['from server']);
  assert.equal(all(a, 'b'), b);
});

test('a genre that was never loaded here is not opened without its data', async () => {
  let mode = 'offline';
  const a = await app(async () => {
    if (mode === 'offline') throw new TypeError('Failed to fetch');
    return mode === 'refused' ? json({}, 403) : json({ data: { seeds: { v: ['theirs'], t: 5 } } });
  }, {}, two());
  a.store.delete('g:b:ready');
  for (mode of ['offline', 'refused']) {
    assert.equal(await a.run(`switchGenre('b')`), false);
    assert.equal(a.get('genre'), 'a');
    assert.equal(a.run('genre'), 'a');
    assert.equal(a.elements.status.textContent, 'Could not load B. Check your connection and try again.');
    assert.equal(all(a, 'b'), '[]');
  }
  mode = 'fine';
  assert.equal(await a.run(`switchGenre('b')`), true);
  assert.deepEqual(a.get('seeds', 'b'), ['theirs']);
  assert.equal(a.get('ready', 'b'), true);
});

test('the genre used last is not opened on start when its data is missing', async () => {
  const a = await app(quiet, { genre: '"b"', 'g:b:ready': 'false' }, two());
  assert.equal(a.run('genre'), null);
});

test('an answer about the player that arrives after a switch writes nothing to the new genre', async () => {
  const a = await app(quiet, {}, two());
  const picks = [{ id: 'p', uri: 'u', name: 'P', lastPlayed: 0 }];
  a.set('picks', picks, 'b');
  a.elements.main.hidden = false;
  a.run(`var answer; api = () => new Promise(done => { answer = done; });`);
  const reading = a.run(`readPlayer('open')`);
  await a.run(`switchGenre('b')`);
  const b = all(a, 'b');
  a.run(`answer({ is_playing: true, context: { uri: 'u' }, item: { uri: 's', name: 'S', artists: [] } })`);
  await reading;
  assert.equal(all(a, 'b'), b);
});

test('no switching while something is running', async () => {
  const a = await app(quiet, {}, two());
  a.run('busy = true');
  assert.equal(await a.run(`switchGenre('b')`), false);
  assert.equal(a.run('genre'), 'a');
  assert.equal(a.elements.status.textContent, 'Still working…');
});

test('switching clears the old genre from the screen and asks Spotify nothing', async () => {
  const sent = [];
  const a = await app(async url => { sent.push(String(url)); return json({}); }, {}, two());
  a.run(`kept = [{ uri: 'one' }]; owned = [{ id: 'l' }]; main = { id: 'm' }; later.add('one'); sortSong = { uri: 'one' };
    shownFind = shownSort = sideShown = 'x'; say('Kept one.', false, () => { throw new Error('old undo'); }, true);
    $('keptlist').append('old'); lastAction = () => {}`);
  sent.length = 0;
  await a.run(`switchGenre('b')`);
  assert.equal(a.run('kept.length + owned.length + later.size'), 0);
  assert.equal(a.run('[main, sortSong, shownSort, lastAction, staying].join()'), ',,,,false');
  assert.ok(!a.elements.toast.className.includes('show'));
  a.elements.toastundo.onclick();
  assert.equal(a.elements.keptlist.children.length, 0);
  assert.deepEqual(sent, ['/sync']);
});

test('switching on Sort loads the new genre\'s songs', async () => {
  const a = await app(quiet, {}, two());
  a.run(`var loads = []; loadKept = async () => { loads.push(genre); }; tab = 'file';`);
  await a.run(`switchGenre('b')`);
  assert.equal(a.run('loads.join()'), 'b');
});

test('no genre\'s finds playlist is offered, or counted as songs you have', async () => {
  const a = await app(quiet, {}, two());
  a.set('findsPlaylist', { id: 'fa' }, 'a');
  a.set('findsPlaylist', { id: 'fb' }, 'b');
  a.run(`var read = [];
    getAll = async path => { if (path.startsWith('/me/playlists')) return [{ id: 'fa' }, { id: 'fb' }, { id: 'mine', name: 'Mine' }];
      read.push(path.split('/')[2]); return []; };
    api = async () => ({ items: [] });`);
  await a.run('loadPlaylists()');
  assert.equal(a.run('playlists.map(p => p.id).join()'), 'mine');
  await a.run('knownSongs()');
  assert.equal(a.run('read.join()'), 'mine');
});

test('one listing refreshes every ready genre, and never makes an off-screen one look newer', async () => {
  const a = await app(quiet, {}, { a: genre('A'), b: genre('B'), c: genre('C') });
  a.store.delete('g:c:ready');
  const old = [{ id: 'p', name: 'Old', restUntil: 7 }, { id: 'gone', name: 'Gone' }];
  for (const g of ['a', 'b', 'c']) a.set('picks', old, g);
  a.set('stamps', { picks: 5 }, 'b');
  a.run(`getAll = async () => [{ id: 'p', name: 'New', images: [] }]`);
  await a.run('loadPlaylists()');
  for (const g of ['a', 'b']) assert.deepEqual(a.get('picks', g).map(p => [p.name, p.restUntil]), [['New', 7]]);
  assert.deepEqual(a.get('picks', 'c'), old);
  assert.ok(a.get('stamps', 'a').picks > 5);
  assert.equal(a.get('stamps', 'b').picks, 5);
});

test('add a genre: typed artists are picked, and the playlist picker opens', async () => {
  const a = await app(quiet);
  a.run(`getAll = async () => [{ id: 'p', name: 'Mine', owner: { id: 'me' } }, { id: 'o', name: 'Theirs', owner: { id: 'x' } }];
    api = async () => ({ id: 'me' });`);
  await a.run('openForm(null)');
  assert.equal(words(a.elements.gmain).replace(/\s+/g, ' ').trim(), 'None Mine');
  const fill = (name, artists, wordsText = '') => {
    a.elements.gname.value = name;
    a.elements.gartists.value = artists;
    a.elements.gwords.value = wordsText;
  };
  for (const [name, artists, w, problem] of [
    ['', 'x', '', /name/], ['n'.repeat(41), 'x', '', /40/], [' test ', 'x', '', /already have/], ['my music', 'x', '', /Bring over my music/],
    ['New', Array.from({ length: 201 }, (_, i) => 'a' + i).join(), '', /200/], ['New', 'a'.repeat(61), '', /60/], ['New', '', 'w'.repeat(31), /30/]
  ]) {
    fill(name, artists, w);
    await a.run('saveGenre()');
    assert.match(a.elements.gerror.textContent, problem, name);
    assert.equal(Object.keys(a.get('genres')).length, 1);
  }
  fill(' J-rock 日本 ', 'One, Two\nOne\n two ,', 'demo, デモ');
  await a.run('saveGenre()');
  const [id, entry] = Object.entries(a.get('genres'))[1];
  assert.match(id, /^j-rock-[a-z0-9]{4}$/);
  assert.deepEqual(entry.v.words, ['demo', 'デモ']);
  assert.deepEqual(a.get('seeds', id), ['One', 'Two']);
  assert.equal(a.get('ready', id), true);
  assert.equal(a.run('genre'), id);
  assert.equal(a.elements.pick.hidden, false);
});

test('edit a genre: group two and a main playlist that is not found both stay', async () => {
  const a = await app(quiet, {}, { a: genre('A', { main: 'Gone list' }) });
  a.run(`getAll = async () => []; api = async () => ({ id: 'me' });`);
  await a.run(`openForm('a')`);
  assert.equal(a.elements.gmain.value, 'Gone list');
  assert.match(a.elements.gfixed.textContent, /Beta/);
  a.elements.gartists.value = 'Gamma';
  await a.run('saveGenre()');
  const saved = a.get('genres').a;
  assert.equal(saved.v.main, 'Gone list');
  assert.deepEqual(saved.v.groups.map(g => [g.label, g.artists.join()]), [['One', 'Gamma'], ['Two', 'Beta']]);
  assert.ok(saved.t > 1);
  assert.equal(a.get('seeds'), null);
});

// The app talking to the real worker, with real SQL behind it.
const oldRow = JSON.stringify({
  picks: { v: [{ id: 'p', uri: 'u', name: 'Mine', rotate: true, lastPlayed: 3, restUntil: 0 }], t: 10 },
  seeds: { v: ['Someone'], t: 10 }, keeps: { v: { one: { name: 'n', artist: 'Someone' } }, t: 10 }, judged: { v: ['someone|n'], t: 10 }
});
// `row`: what was saved before there were genres, or null.
function cloud(t, row = oldRow) {
  t.mock.method(globalThis, 'fetch', async () => json({ id: 'me' }));
  const env = { OWNER: 'me', DB: d1(row ? { me: row } : {}) };
  const net = { down: () => false, spotify: [] };
  net.fetch = async (url, o) => {
    if (net.down(url)) throw new TypeError('Failed to fetch');
    if (url.startsWith('/')) return worker.fetch(new Request('http://test' + url, o), env);
    net.spotify.push(url);
    if (url.endsWith('/me/player') && net.playing) {
      return json({ is_playing: true, context: { uri: 'u' }, item: { uri: 's', name: 'Playing Song', duration_ms: 9000, artists: [{ name: 'x' }] } });
    }
    return json({ items: [{ id: 'p', uri: 'u', name: 'Mine', owner: { id: 'me' } }] });
  };
  const device = () => app(net.fetch, { tokens: signedIn() }, {});
  return { env, net, device };
}
const press = async (a, id, text) => {
  const button = find(a.elements[id], text);
  assert.ok(button, `no "${text}" in ${words(a.elements[id]).replace(/\s+/g, ' ')}`);
  await button.onclick();
  await settle(a);
};
const bring = async a => {
  await press(a, 'firstlist', 'Bring over my music');
  await press(a, 'movebody', 'I did that, copy it');
};

test('first run, then bring over: every saved value arrives', async t => {
  const { env, device } = cloud(t);
  const a = await device();
  await settle(a);
  assert.equal(a.elements.first.hidden, false);
  assert.equal(a.elements.main.hidden, true);
  assert.equal(find(a.elements.firstlist, 'Start with my music'), null);
  await press(a, 'firstlist', 'Bring over my music');
  assert.match(words(a.elements.movebody), /First open this page on each phone and computer you use, while online, and wait 10 seconds\./);
  assert.equal(env.DB.dump()['me/g/first'], undefined);
  await press(a, 'movebody', 'I did that, copy it');
  assert.match(words(a.elements.movebody), /Kept songs +1 +1[\s\S]*Everything matches/);
  await press(a, 'movebody', 'Open My music');
  assert.equal(a.run('genre'), 'first');
  assert.deepEqual(a.get('seeds', 'first'), ['Someone']);
  assert.deepEqual(a.get('judged', 'first'), ['someone|n']);
  assert.equal(a.get('keeps', 'first').one.name, 'n');
  assert.equal(a.get('picks', 'first')[0].lastPlayed, 3);
  assert.equal(a.elements.main.hidden, false);
  assert.equal(env.DB.dump().me, oldRow);
  // A second device sees it, and may only open it once its data is there.
  const b = await device();
  await settle(b);
  await press(b, 'firstlist', 'My music');
  assert.deepEqual(b.get('seeds', 'first'), ['Someone']);
});

const reads = net => net.spotify.filter(url => url.endsWith('/me/player')).length;

test('the first genre opened shows what is playing, asked once; a later switch asks nothing', async t => {
  const { net, device } = cloud(t);
  net.playing = true;
  const a = await device();
  await settle(a);
  assert.equal(reads(net), 0);
  await bring(a);
  await press(a, 'movebody', 'Open My music');
  assert.equal(reads(net), 1);
  assert.equal(a.elements.now.textContent, 'Playing Song');
  assert.ok(a.get('picks', 'first')[0].lastPlayed > 3); // it is one of this genre's playlists
  a.run('openForm(null)');
  a.elements.gname.value = 'Jazz';
  await a.run('saveGenre()');
  await settle(a);
  await a.elements.done.onclick();
  await settle(a);
  net.spotify.length = 0;
  await a.run(`switchGenre('first')`);
  await settle(a);
  assert.equal(reads(net), 0);
});

test('a new genre asks what is playing when its playlist picker is left, once', async t => {
  const { net, device } = cloud(t, null);
  net.playing = true;
  const a = await device();
  await settle(a);
  a.run('openForm(null)');
  a.elements.gname.value = 'Jazz';
  await a.run('saveGenre()');
  await settle(a);
  assert.equal(a.elements.pick.hidden, false);
  assert.equal(reads(net), 0);
  await a.elements.done.onclick();
  await settle(a);
  assert.equal(reads(net), 1);
  assert.equal(a.elements.now.textContent, 'Playing Song');
});

test('connection lost after the copy: nothing is opened until it works', async t => {
  const { env, net, device } = cloud(t);
  const a = await device();
  await settle(a);
  await bring(a);
  net.down = url => url === '/move/open';
  await press(a, 'movebody', 'Open My music');
  assert.match(words(a.elements.movebody), /No connection/);
  assert.equal(env.DB.dump()['me/genres'], undefined);
  net.down = () => false;
  await press(a, 'movebody', 'Try again');
  assert.equal(a.run('genre'), 'first');
});

test('opened but its data does not arrive: the genre is not shown', async t => {
  const { net, device } = cloud(t);
  const a = await device();
  await settle(a);
  await bring(a);
  net.down = url => url === '/sync';
  await press(a, 'movebody', 'Open My music');
  assert.equal(a.run('genre'), null);
  assert.match(words(a.elements.movebody), /Could not load My music/);
  net.down = () => false;
  await press(a, 'movebody', 'Try again');
  assert.deepEqual(a.get('seeds', 'first'), ['Someone']);
});

test('old row changed between copy and open: copy again, then open', async t => {
  const { env, device } = cloud(t);
  const a = await device();
  await settle(a);
  await bring(a);
  env.DB.prepare('UPDATE state SET data = ? WHERE user = ?').bind(oldRow.replace('"Someone"]', '"Someone","more"]'), 'me').now();
  await press(a, 'movebody', 'Open My music');
  assert.match(words(a.elements.movebody), /nothing was opened/);
  assert.equal(a.run('genre'), null);
  await press(a, 'movebody', 'Try again');
  await press(a, 'movebody', 'Open My music');
  assert.deepEqual(a.get('seeds', 'first'), ['Someone', 'more']);
});

test('a copy that does not match offers no way to open', async t => {
  const { device } = cloud(t);
  const a = await device();
  await settle(a);
  a.run(`ask = async () => ({ same: false, old: { keeps: 2 }, copy: { keeps: 1 } })`);
  await bring(a);
  assert.match(words(a.elements.movebody), /Does not match: nothing was opened/);
  assert.equal(find(a.elements.movebody, 'Open My music'), null);
});

test('nothing saved before: start fresh, then pick playlists', async t => {
  const { env, device } = cloud(t, null);
  const a = await device();
  await settle(a);
  assert.equal(find(a.elements.firstlist, 'Bring over my music'), null);
  assert.ok(find(a.elements.firstlist, 'Add genre'));
  await press(a, 'firstlist', 'Start with my music');
  assert.equal(a.run('genre'), 'first');
  assert.equal(a.elements.pick.hidden, false);
  assert.equal(env.DB.dump().me, undefined);
  assert.deepEqual(a.get('genres').first.v.groups, CONFIG.groups);
});

test('something was saved after all: start fresh is refused, and bringing over is offered', async t => {
  const { env, device } = cloud(t, null);
  const a = await device();
  await settle(a);
  env.DB.prepare('INSERT INTO state (user, data) VALUES (?, ?)').bind('me', oldRow).now(); // another device's old page
  await press(a, 'firstlist', 'Start with my music');
  assert.match(words(a.elements.movebody), /nothing was opened/);
  assert.equal(env.DB.dump()['me/genres'], undefined);
  assert.ok(find(a.elements.firstlist, 'Bring over my music'));
  await press(a, 'movebody', 'Try again');
  await press(a, 'movebody', 'Open My music');
  assert.deepEqual(a.get('seeds', 'first'), ['Someone']);
});

test('the genre list offers to bring over while another genre is on screen', async t => {
  const { device } = cloud(t);
  const a = await device();
  await settle(a);
  a.run('openForm(null)');
  a.elements.gname.value = 'Jazz';
  await a.run('saveGenre()');
  await settle(a);
  a.elements.genrebtn.onclick();
  await settle(a);
  assert.ok(find(a.elements.genrelist, 'Bring over my music'));
  await press(a, 'genrelist', 'Bring over my music');
  await press(a, 'movebody', 'I did that, copy it');
  await press(a, 'movebody', 'Open My music');
  assert.equal(a.run('genre'), 'first');
});

test('genres added on two devices join, and a removed connection loses none', async t => {
  const { env, net, device } = cloud(t, null);
  const a = await device(), b = await device();
  await settle(a);
  await settle(b);
  const add = async (d, name) => {
    d.run(`getAll = async () => []; api = async () => ({ id: 'me' });`);
    d.run(`openForm(null)`);
    d.elements.gname.value = name;
    d.elements.gartists.value = name;
    await d.run('saveGenre()');
    await settle(d);
  };
  await add(a, 'Jazz');
  net.down = () => true;
  await add(b, 'Folk');
  net.down = () => false;
  await b.run('sync()');
  await a.run('sync()');
  const names = d => Object.values(d.get('genres')).map(e => e.v.name).sort();
  assert.deepEqual(names(a), ['Folk', 'Jazz']);
  assert.deepEqual(names(b), ['Folk', 'Jazz']);
  assert.equal(Object.keys(JSON.parse(env.DB.dump()['me/genres'])).length, 2);
});

test('a refused sync is said once, and a lost connection stays quiet', async () => {
  let status = 0;
  const a = await app(async () => {
    if (!status) throw new TypeError('Failed to fetch');
    return json({}, status);
  });
  await a.run('sync()');
  assert.equal(a.elements.status?.textContent || '', '');
  status = 413;
  await a.run('run(async () => { say("Done."); })'); // said after the work, so it stays
  assert.equal(a.elements.status.textContent, 'Changes are not being saved between devices: there is too much saved for one genre.');
  assert.equal(a.run('staying'), true);
  a.run(`staying = false; say('x')`);
  await a.run('sync()');
  assert.equal(a.elements.status.textContent, 'x');
});

test('the download holds what is waiting here, and no sign-in', async () => {
  const a = await app(async url => json(url === '/export' ? { rows: { genres: {} } } : {}));
  a.set('tokens', { access: 'SECRET-ACCESS', refresh: 'SECRET-REFRESH', expiresAt: Date.now() + 3600000 });
  a.set('pending', [{ id: 1, genre: 'test', uri: 'waiting-song', like: true }]);
  a.set('keeps', { 'waiting-song': true });
  a.run(`var made; Blob = class { constructor(parts) { made = parts.join(''); } };
    URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };`);
  await a.run('download()');
  const file = a.run('made');
  assert.match(file, /waiting-song/);
  assert.doesNotMatch(file, /SECRET/);
  assert.match(a.elements.status.textContent, /^Saved rotate-backup-\d{4}-\d\d-\d\d\.json$/);
});

