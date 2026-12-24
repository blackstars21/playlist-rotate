// Loads the browser scripts together, with the browser and the network faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../worker.js';

// Just enough of a page element to see what was put on it.
function element(tag = 'div') {
  const attrs = {};
  const node = {
    tagName: tag, className: '', textContent: '', children: [], dataset: {}, style: { setProperty() {} },
    classList: {
      add: c => { node.className = [...new Set([...node.className.split(' '), c])].join(' ').trim(); },
      remove: c => { node.className = node.className.split(' ').filter(x => x !== c).join(' '); }
    },
    append: (...items) => node.children.push(...items),
    replaceChildren: (...items) => { node.children = items; },
    setAttribute: (k, v) => { attrs[k] = String(v); }, getAttribute: k => attrs[k] ?? null, toggleAttribute() {},
    contains: () => false, querySelector: () => null, querySelectorAll: () => []
  };
  return node;
}

const CONFIG = {
  appName: 'Test App', clientId: 'a'.repeat(32), mainPlaylist: 'All songs',
  groups: [{ label: 'One', artists: ['Alpha'] }, { label: 'Two', artists: ['Beta'] }]
};

// `saved`: what this browser already had before the app opened. `config`: what config.js would set.
async function app(fetch, saved = {}, config = CONFIG) {
  const store = new Map(Object.entries(saved)), elements = {};
  const page = vm.createContext({
    console: { warn() {} }, fetch, Blob, AbortSignal, URL, URLSearchParams, setTimeout: () => 0, clearTimeout() {},
    location: { origin: 'http://test', search: '' },
    localStorage: {
      getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)
    },
    document: { body: element(), getElementById: id => elements[id] ||= element(), createElement: element, addEventListener() {} },
    window: { addEventListener() {}, CONFIG: config }
  });
  for (const f of ['auth', 'sync', 'spotify', 'app', 'finds', 'file', 'now']) {
    vm.runInContext(readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8'), page);
  }
  await new Promise(setImmediate); // let boot() finish
  const run = code => vm.runInContext(code, page);
  const set = (k, v) => store.set(k, JSON.stringify(v));
  const get = k => JSON.parse(store.get(k) ?? 'null');
  if (!store.has('tokens')) set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, authAt: Date.now() });
  return { run, set, get, elements, store };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('sync: newer wins, older is ignored, first meeting keeps both lists', async () => {
  const a = await app(async () => json({
    current: { v: 'theirs', t: 50 }, picks: { v: [{ id: 'old' }], t: 5 }, judged: { v: ['x'], t: 50 }
  }));
  a.set('current', 'mine'); a.set('picks', [{ id: 'new' }]); a.set('judged', ['y']);
  a.set('stamps', { current: 10, picks: 10 });
  await a.run('sync()');
  assert.equal(a.get('current'), 'theirs');
  assert.deepEqual(a.get('picks'), [{ id: 'new' }]);
  assert.deepEqual(a.get('judged').sort(), ['x', 'y']);
});

test('sync: a large memory is sent without keepalive', async () => {
  const sent = [];
  const a = await app(async (url, options) => { sent.push(options.keepalive); return json({}); });
  await a.run('sync()');
  a.set('judged', Array(5000).fill('somebandname|arathersonglong'));
  await a.run('sync()');
  assert.deepEqual(sent, [true, false]);
});

test('undo keeps picks changed after Bored', async () => {
  const a = await app(async () => json({}));
  a.run('start = async () => true');
  a.set('picks', [
    { id: 'a', rotate: true, lastPlayed: 2, restUntil: 0 },
    { id: 'b', rotate: true, lastPlayed: 1, restUntil: 0 }
  ]);
  a.set('current', 'a');
  a.run(`api = async () => ({ context: { uri: 'uri-a' } }); save('picks', picks().map(p => ({ ...p, uri: 'uri-' + p.id })))`);
  await a.run('bored()');
  a.set('current', 'b'); // what the real start() saves
  a.set('picks', [...a.get('picks'), { id: 'c', rotate: true, lastPlayed: 0, restUntil: 0 }]);
  await a.run('undo()');
  assert.deepEqual(a.get('picks').map(p => [p.id, p.restUntil]), [['a', 0], ['b', 0], ['c', 0]]);
});

test('a missing device does not get the playlist skipped', async () => {
  const a = await app(async () => json({}));
  for (const [id, message] of [['a', 'Spotify error 404: Device not found'], ['b', 'Spotify error 404: Not found']]) {
    a.run(`play = async () => { throw Object.assign(new Error('${message}'), { status: 404 }); }`);
    await assert.rejects(a.run(`start({ id: '${id}' })`));
  }
  assert.equal(a.run('[...failed].join()'), 'b');
});

test('Try again repeats the last action', async () => {
  const a = await app(async () => json({}));
  a.run('var count = 0');
  await a.run('run(async () => { count++; })');
  await a.elements.retry.onclick();
  assert.equal(a.run('count'), 2);
});

test('worker caches good Deezer answers only', async t => {
  const answers = [{ data: [] }, { error: { code: 4 } }];
  t.mock.method(globalThis, 'fetch', async () => json(answers.shift()));
  const ask = () => worker.fetch(new Request('http://test/deezer/top/1'), {});
  assert.match((await ask()).headers.get('Cache-Control'), /max-age/);
  assert.equal((await ask()).headers.get('Cache-Control'), 'no-store');
});

// Records every Spotify call instead of making it.
function spy(a, contents = {}) {
  a.run(`var calls = []; var contents = ${JSON.stringify(contents)};
    api = async (method, path, body) => { calls.push(method + ' ' + path.split('?')[0]); return null; };
    getAll = async path => (contents[path.split('/')[2]] || []).map(uri => ({ item: { uri } }));`);
}

test('filing undo removes only what filing added', async () => {
  const a = await app(async () => json({}));
  spy(a, { main: ['song'] }); // already in All songs before filing
  a.run(`owned = [{ id: 'list', name: 'Mine' }]; main = { id: 'main', name: 'All songs' }`);
  await a.run(`addTo('song', 'list')`);
  await a.run(`unfile('song')`);
  assert.deepEqual([...a.run('calls')],
    ['POST /playlists/list/items', 'DELETE /me/library', 'DELETE /playlists/list/items', 'PUT /me/library']);
});

test('undoing a Keep removes the like', async () => {
  const a = await app(async () => json({}));
  spy(a);
  a.set('batch', [{ uri: 'song', name: 'n', artist: 'x', key: 'x|n', mark: null }]);
  await a.run(`judge('song', 'keep')`);
  await a.run(`judge('song', null)`);
  assert.deepEqual([...a.run('calls')], ['PUT /me/library', 'DELETE /me/library']);
  assert.deepEqual(a.get('judged'), []);
});

test('Sort says so on screen when it cannot load', async () => {
  const a = await app(async () => json({}));
  a.run(`api = async () => { throw new Error('limit'); }; var shown = 0;
    $('keptlist').replaceChildren = (...parts) => { shown = parts.length; };`);
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, scope: 'playlist-modify-public' });
  a.set('keeps', { song: true });
  await assert.rejects(a.run('loadKept()'));
  assert.equal(a.run('shown'), 2);
});

test('opening the app lists playlists at most once a day', async () => {
  const a = await app(async () => json({}));
  a.run(`var listed = 0; handleRedirect = sync = async () => {};
    loadPlaylists = async () => { listed++; throw new Error('quota'); };`);
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000 });
  a.set('picks', [{ id: 'p', name: 'P' }]);
  await a.run('boot()');
  await a.run('boot()');
  assert.equal(a.run('listed'), 1);
  a.set('listedAt', Date.now() - 86400001);
  await a.run('boot()');
  assert.equal(a.run('listed'), 2);
});

test('filing reads each playlist once, unlikes the song, and Undo survives reopening Sort', async () => {
  const a = await app(async () => json({}));
  a.run(`var calls = [];
    api = async (method, path) => { calls.push(method + ' ' + path.split('?')[0]); return null; };
    getAll = async path => { calls.push('READ ' + path); return []; };
    owned = [{ id: 'list', name: 'Mine' }]; main = { id: 'main', name: 'All songs' };
    kept = [{ uri: 'one', name: 'n1', artist: 'x' }, { uri: 'two', name: 'n2', artist: 'x' }];`);
  await a.run(`addTo('one', 'list')`);
  await a.run(`addTo('two', 'list')`);
  assert.equal(a.run(`calls.filter(c => c.startsWith('READ')).length`), 2);
  assert.equal(a.run(`calls.filter(c => c === 'DELETE /me/library').length`), 2);
  assert.deepEqual(a.get('filed').two, { ids: ['list', 'main'], name: 'Mine + All songs', song: { name: 'n2', artist: 'x' }, unliked: true });
});

test('a song already in the playlist still leaves Liked, and Undo only likes it again', async () => {
  const a = await app(async () => json({}));
  spy(a, { list: ['song'] });
  a.run(`owned = [{ id: 'list', name: 'Mine' }]; main = null`);
  await a.run(`addTo('song', 'list')`);
  await a.run(`unfile('song')`);
  assert.deepEqual([...a.run('calls')], ['DELETE /me/library', 'PUT /me/library']);
});

test('a long slow-down is remembered and nothing more of that kind is sent', async () => {
  const sent = [];
  const a = await app(async url => {
    sent.push(url);
    return url.includes('/me/tracks')
      ? new Response('{}', { status: 429, headers: { 'Retry-After': '600' } })
      : json({});
  });
  sent.length = 0;
  await assert.rejects(a.run(`api('GET', '/me/tracks?limit=50')`), /slow down.*10 min/);
  await assert.rejects(a.run(`api('GET', '/me/tracks?offset=50')`), /slow down/);
  await a.run(`api('GET', '/me/player')`);
  assert.equal(sent.length, 2);
});

test('worker asks Spotify who you are once per token, and never remembers a refusal', async t => {
  const rows = new Map();
  const DB = { prepare: sql => ({ bind: (user, data) => ({
    first: async () => rows.has(user) ? { data: rows.get(user) } : null,
    run: async () => rows.set(user, data)
  }) }) };
  let asked = 0;
  t.mock.method(globalThis, 'fetch', async (url, o) => { asked++; return json({ id: o.headers.Authorization === 'Bearer good' ? 'me' : 'them' }); });
  const call = async token => (await worker.fetch(new Request('http://test/sync', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: '{}'
  }), { DB, OWNER: 'me' })).status;
  assert.deepEqual([await call('good'), await call('good'), await call('bad'), await call('bad')], [200, 200, 403, 403]);
  assert.equal(asked, 3);
  assert.ok(![...rows.values()].join().includes('good'));
});

test('finds reads likes only back to the newest one it already has', async () => {
  const a = await app(async () => json({}));
  a.run(`var asked = [];
    var liked = [5, 4, 3, 2, 1].map(n => ({ added_at: '2026-01-0' + n, track: { name: 's' + n, artists: [{ name: 'x' }] } }));
    getAll = async () => [];
    api = async (method, path) => {
      asked.push(path);
      const at = Number(path.split('offset=')[1] || 0);
      return { items: liked.slice(at, at + 3), next: at + 3 < liked.length ? '/me/tracks?offset=' + (at + 3) : null };
    };`);
  assert.equal((await a.run('knownSongs()')).size, 5);
  assert.equal(a.run('asked.length'), 2);
  a.run(`asked = []; liked.pop(); liked.unshift({ added_at: '2026-01-06', track: { name: 's6', artists: [{ name: 'x' }] } });`);
  assert.equal((await a.run('knownSongs()')).size, 6); // the unliked s1 is still known
  assert.equal(a.run('asked.length'), 1);
});

test('retrying a half-finished filing keeps Undo complete, and it stays waiting until then', async () => {
  const a = await app(async () => json({}));
  a.run(`var fail = true, there = {};
    api = async (method, path) => {
      if (method === 'DELETE' && path.startsWith('/me/library') && fail) throw new Error('offline');
      if (method === 'POST') there[path.split('/')[2]] = true;
      return null;
    };
    getAll = async path => there[path.split('/')[2]] ? [{ item: { uri: 'song' } }] : [];
    owned = [{ id: 'list', name: 'Mine' }]; main = { id: 'main', name: 'All songs' };`);
  await assert.rejects(a.run(`addTo('song', 'list')`), /offline/);
  assert.equal(a.get('filed').song.unliked, false);
  a.run('fail = false; inPlaylist.clear()');
  await a.run(`addTo('song', 'list')`);
  assert.deepEqual([a.get('filed').song.ids, a.get('filed').song.name], [['list', 'main'], 'Mine + All songs']);
});

test('Sort offers only songs you pressed Keep on', async () => {
  const a = await app(async () => json({}));
  a.run(`var liked = ['yes', 'skipped'].map(n => ({ track: { uri: n, name: n, artists: [{ name: 'x' }] } }));
    api = async (method, path) => path === '/me' ? { id: 'me' } : path.includes('contains') ? [true] : { items: liked, next: null };
    getAll = async () => []; renderKept = () => {};`);
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, scope: 'playlist-modify-public' });
  a.set('keeps', { yes: true });
  a.set('judged', ['x|yes', 'x|skipped']);
  await a.run('loadKept()');
  assert.equal(a.run('kept.map(s => s.uri).join()'), 'yes');
});

const song = n => ({ uri: n, name: n, artist: 'x', key: 'x|' + n, mark: null });
const wait = () => new Promise(setImmediate);

// Records calls; each waits until `release()` so taps can land while Spotify is busy.
function slow(a) {
  a.run(`var calls = [], gates = [];
    api = (method, path) => new Promise((done, fail) => {
      calls.push(method + ' ' + decodeURIComponent(path));
      gates.push({ done, fail });
    });`);
  const release = async (error) => {
    await wait();
    while (a.run('gates.length')) {
      a.run(error ? `gates.shift().fail(new Error('${error}'))` : 'gates.shift().done(null)');
      await wait();
    }
  };
  return { calls: () => [...a.run('calls')], release };
}

test('two fast taps both register, and are liked in order', async () => {
  const a = await app(async () => json({}));
  const spotify = slow(a);
  a.set('batch', [song('one'), song('two'), song('three')]);
  a.elements.keep.onclick();
  a.elements.keep.onclick();
  assert.deepEqual(a.get('batch').map(s => s.mark), ['keep', 'keep', null]); // before Spotify answers
  assert.equal(a.elements.findname.textContent, 'three');
  await spotify.release();
  assert.deepEqual(spotify.calls(), ['PUT /me/library?uris=one', 'PUT /me/library?uris=two']);
  assert.deepEqual(a.get('pending'), []);
});

test('a failed like puts back only that song', async () => {
  const a = await app(async () => json({}));
  const spotify = slow(a);
  a.set('batch', [song('one'), song('two'), song('three')]);
  a.set('keeps', {});
  a.run(`judge('one', 'keep'); judge('two', 'skip')`);
  const done = a.run(`judge('three', 'keep')`);
  await wait();
  a.run(`gates.shift().fail(new Error('Spotify error 403: no'))`);
  await spotify.release();
  await done;
  assert.deepEqual(a.get('batch').map(s => s.mark), [null, 'skip', 'keep']);
  assert.deepEqual(a.get('judged').sort(), ['x|three', 'x|two']);
  assert.deepEqual(a.get('keeps'), { one: false, three: { name: 'three', artist: 'x' } });
  assert.deepEqual(a.get('artistStats').x, { seen: 2, keep: 1 });
  assert.equal(a.elements.status.textContent, 'Could not keep one. Spotify error 403: no');
});

test('a like still waiting when the app closed is sent on the next open', async () => {
  const a = await app(async () => json({}));
  slow(a);
  a.set('batch', [song('one')]);
  a.run(`judge('one', 'keep')`);
  await wait();
  const sent = [];
  const saved = Object.fromEntries(a.store);
  const b = await app(async (url, options) => { sent.push(options.method + ' ' + decodeURIComponent(url)); return json({}); },
    { ...saved, listedAt: String(Date.now()), picks: JSON.stringify([{ id: 'p', name: 'P' }]) });
  await b.run('settled()');
  assert.ok(sent.includes('PUT https://api.spotify.com/v1/me/library?uris=one'));
  assert.deepEqual(b.get('pending'), []);
});

test('Undo while a Keep is still queued sends nothing for it', async () => {
  const a = await app(async () => json({}));
  const spotify = slow(a);
  a.set('batch', [song('one'), song('two')]);
  a.run(`judge('one', 'keep')`);
  await wait(); // one is on its way, two will wait behind it
  a.run(`judge('two', 'keep')`);
  const done = a.run(`judge('two', null)`);
  await spotify.release();
  await done;
  assert.deepEqual(spotify.calls(), ['PUT /me/library?uris=one']);
  assert.deepEqual(a.get('batch').map(s => s.mark), ['keep', null]);
  assert.deepEqual(a.get('judged'), ['x|one']);
});

test('a queue run syncs once, and an older copy does not undo a new mark', async () => {
  let syncs = 0;
  const a = await app(async url => {
    if (url !== '/sync') return json({});
    syncs++;
    return json({ batch: { v: [song('one'), song('two')], t: 5 }, judged: { v: [], t: 5 } });
  });
  const spotify = slow(a);
  a.set('batch', [song('one'), song('two')]);
  syncs = 0;
  a.run(`judge('one', 'keep')`);
  const done = a.run(`judge('two', 'skip')`);
  await spotify.release();
  await done;
  assert.equal(syncs, 1);
  assert.deepEqual(a.get('batch').map(s => s.mark), ['keep', 'skip']);
  assert.deepEqual(a.get('judged').sort(), ['x|one', 'x|two']);
});

test('with several taps only the newest next song is started', async () => {
  const a = await app(async () => json({}));
  a.run(`var played = []; play = async body => { played.push(body.offset.uri); return true; };
    api = async () => null;`);
  a.set('findsPlaylist', { id: 'f', uri: 'list' });
  a.set('batch', [song('one'), song('two'), song('three')]);
  a.run(`judge('one', 'skip')`);
  await a.run(`judge('two', 'skip')`);
  assert.deepEqual([...a.run('played')], ['three']);
});

test('Now asks Spotify once, and a failed read changes nothing', async () => {
  const a = await app(async () => json({}));
  a.run(`var reads = 0, broken = false;
    api = async () => { reads++; if (broken) throw new Error('Failed to fetch');
      return { is_playing: true, progress_ms: 1000, item: { uri: 's', name: 'Song', duration_ms: 9000, artists: [{ name: 'x' }] } }; };`);
  a.elements.main.hidden = false;
  await a.run(`readPlayer('open')`);
  await a.run(`readPlayer('open')`);
  await a.run(`readPlayer('return')`);
  await a.run(`readPlayer('ended')`);
  assert.equal(a.run('reads'), 1);
  a.run('broken = true; lastRead = 0; $("status").textContent = ""');
  await a.run(`readPlayer('return')`);
  assert.equal(a.run('reads'), 2);
  assert.equal(a.elements.now.textContent, 'Song');
  assert.equal(a.elements.status.textContent, '');
});

test('data saved without pictures still shows', async () => {
  const a = await app(async () => json({}));
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, authAt: Date.now(), scope: 'playlist-modify-private' });
  a.set('picks', [{ id: 'p', uri: 'u', name: 'Old', rotate: true, lastPlayed: 0, restUntil: 0 }]);
  a.set('current', 'p');
  a.set('batch', [{ ...song('one'), mark: 'keep' }, song('two')]);
  a.set('filed', { one: { ids: ['p'], name: 'Old', song: { name: 'one', artist: 'x' }, unliked: true } });
  a.run(`render(); renderFinds(); kept = [{ uri: 'one', name: 'one', artist: 'x' }]; owned = [{ id: 'p', name: 'Old' }]; renderKept()`);
  assert.equal(a.elements.now.textContent, 'Old');
  assert.equal(a.elements.findname.textContent, 'two');
  assert.match(a.elements.nowart.className, /empty/);
  assert.match(a.elements.findart.className, /empty/);
  assert.ok(a.elements.keptlist.children.length);
});

test('the worker refuses everyone until an owner is set', async t => {
  const DB = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {} }) }) };
  let asked = 0;
  for (const id of [undefined, '', 'YOUR_SPOTIFY_USER_ID']) {
    // Even if Spotify answered with that very value, or with no ID at all.
    t.mock.method(globalThis, 'fetch', async () => { asked++; return json({ id }); });
    const res = await worker.fetch(new Request('http://test/sync', {
      method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{}'
    }), { DB, OWNER: id });
    assert.equal(res.status, 403, String(id));
  }
  assert.equal(asked, 0);
});

test('the worker refuses another Spotify user, and one with no ID', async t => {
  const rows = new Map();
  const DB = { prepare: () => ({ bind: (user, data) => ({
    first: async () => rows.has(user) ? { data: rows.get(user) } : null, run: async () => rows.set(user, data)
  }) }) };
  for (const answer of [{ id: 'someone-else' }, {}]) {
    t.mock.method(globalThis, 'fetch', async () => json(answer));
    const res = await worker.fetch(new Request('http://test/sync', {
      method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{"picks":{"v":[],"t":1}}'
    }), { DB, OWNER: 'me' });
    assert.equal(res.status, 403);
  }
  assert.equal(rows.size, 0);
});

test('without settings the app shows Finish setup and sends nothing', async () => {
  for (const config of [undefined, {}, { clientId: '' }, { clientId: 'YOUR_SPOTIFY_CLIENT_ID' }]) {
    const sent = [];
    const a = await app(async url => { sent.push(url); return json({}); },
      { tokens: JSON.stringify({ access: 'a', expiresAt: Date.now() + 3600000 }) }, config ?? null);
    assert.equal(a.elements.setup.hidden, false);
    assert.equal(a.elements.appname.textContent, 'Playlist Rotate');
    assert.deepEqual(sent, []);
  }
});

test('with settings there is no Finish setup, and the name is shown', async () => {
  const a = await app(async () => json({}));
  assert.equal(a.elements.setup, undefined);
  assert.equal(a.elements.appname.textContent, 'Test App');
});

const noMain = { ...CONFIG, mainPlaylist: '' };
const words = node => typeof node === 'string' ? node : [node.textContent, ...node.children.map(words)].join(' ');

test('no main playlist: a song goes only where you tap, with no "Just" row', async () => {
  const a = await app(async () => json({}), {}, noMain);
  a.run(`var liked = [{ track: { uri: 'song', name: 'n', artists: [{ name: 'x' }] } }];
    var calls = [];
    api = async (method, path) => { calls.push(method + ' ' + path.split('?')[0]);
      return path === '/me' ? { id: 'me' } : path.includes('contains') ? [true] : path.startsWith('/me/tracks') ? { items: liked, next: null } : null; };
    getAll = async path => path.startsWith('/me/playlists')
      ? [{ id: 'list', name: 'Mine', owner: { id: 'me' } }, { id: 'blank', name: '', owner: { id: 'me' } }] : [];`);
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, scope: 'playlist-modify-public' });
  a.set('picks', [{ id: 'list', name: 'Mine' }]);
  a.set('keeps', { song: true });
  await a.run('loadKept()');
  assert.equal(a.run('main'), null);
  const screen = words(a.elements.keptlist);
  assert.match(screen, /Mine/);
  assert.doesNotMatch(screen, /Just |Also goes in/);
  a.run('calls.length = 0');
  await a.run(`addTo('song', 'list')`);
  assert.deepEqual([...a.run('calls')], ['POST /playlists/list/items', 'DELETE /me/library']);
  assert.deepEqual(a.get('filed').song.ids, ['list']);
});

test('with a main playlist the "Just" row and footnote use its name', async () => {
  const a = await app(async () => json({}));
  a.run(`owned = [{ id: 'list', name: 'Mine' }]; main = { id: 'main', name: 'All songs' };
    kept = [{ uri: 'one', name: 'one', artist: 'x' }]; renderKept()`);
  assert.match(words(a.elements.keptlist), /Also goes in All songs, and leaves Liked Songs\.[\s\S]*Just All songs/);
});

test('artist groups come from the settings, and the labels say how they count', async () => {
  const a = await app(async () => json({}));
  a.run('renderSeeds()');
  assert.equal(a.elements['grouplabel-a'].textContent, 'One (counts double)');
  assert.equal(a.elements['grouplabel-b'].textContent, 'Two (counts once)');
  assert.equal(words(a.elements['group-a']).trim(), 'Alpha');
  assert.equal(words(a.elements['group-b']).trim(), 'Beta');
  const empty = await app(async () => json({}), {}, { ...CONFIG, groups: [] });
  empty.set('seeds', ['Typed']);
  empty.run('renderSeeds()');
  assert.match(words(empty.elements['group-a']), /Typed/);
  assert.equal(empty.elements['grouplabel-b'].hidden, true);
});

test('the title filter drops other versions, not songs that mention a language', async () => {
  const a = await app(async () => json({}));
  const bad = title => a.run(`BAD_TITLE.test(${JSON.stringify(title)})`);
  for (const t of ['Song (Japanese)', 'Song [English]', 'Song - Korean', 'Song (Spanish Ver.)', 'Song - French Version', 'Song (Live)', 'Song - Karaoke']) {
    assert.equal(bad(t), true, t);
  }
  for (const t of ['English Summer Rain', 'Chinese Satellite', 'Japanese Denim', 'French Kiss', 'Livewire', 'Plain Song']) {
    assert.equal(bad(t), false, t);
  }
});

test('finds saved without covers get them in one request, and marks made meanwhile stay', async () => {
  const a = await app(async () => json({}));
  a.set('findsPlaylist', { id: 'f', uri: 'uf' });
  a.set('batch', [song('one'), song('two'), song('gone')]);
  a.run(`var reads = 0, fail = true, answer;
    getAll = () => { reads++; if (fail) return Promise.reject(new Error('limit')); return new Promise(r => { answer = r; }); };`);
  await a.run('openFinds()'); // a refusal is quiet and changes nothing
  assert.equal(a.get('batch')[0].image, undefined);
  a.run('fail = false; var opening = openFinds()');
  a.set('batch', [{ ...song('one'), mark: 'skip' }, song('two'), song('gone')]);
  a.run(`answer([{ item: { uri: 'one', album: { images: [{ url: 'pic1' }] } } },
    { item: { uri: 'other', linked_from: { uri: 'two' }, album: { images: [{ url: 'pic2' }] } } }])`);
  await a.run('opening');
  assert.deepEqual(a.get('batch').map(s => [s.mark, s.image]), [['skip', 'pic1'], [null, 'pic2'], [null, '']]);
  assert.equal(a.elements.findart.dataset.src, 'pic2');
  await a.run('openFinds()');
  assert.equal(a.run('reads'), 2);
});

test('Keeps made without a connection stay, and are sent when it is back', async () => {
  const a = await app(async () => json({}));
  a.run(`var calls = [], offline = true;
    api = async (method, path) => { if (offline) throw new TypeError('Failed to fetch'); calls.push(method + ' ' + decodeURIComponent(path)); return null; };`);
  a.set('batch', [song('one'), song('two')]);
  a.set('keeps', {});
  await a.run(`judge('one', 'keep')`);
  await a.run(`judge('two', 'keep')`);
  assert.deepEqual(a.get('batch').map(s => s.mark), ['keep', 'keep']);
  assert.equal(a.get('pending').length, 2);
  assert.match(a.elements.status.textContent, /Saved here\. 2 changes go/);
  a.run('offline = false; back()');
  await a.run('settled()');
  assert.deepEqual([...a.run(`calls.filter(c => c.startsWith('PUT'))`)], ['PUT /me/library?uris=one', 'PUT /me/library?uris=two']);
  assert.deepEqual(a.get('pending'), []);
});

test('a slow-down without a readable time is asked once, then left alone', async () => {
  let sent = 0;
  const a = await app(async url => String(url).includes('api.spotify') ? (sent++, new Response('{}', { status: 429 })) : json({}));
  sent = 0;
  await assert.rejects(a.run(`api('GET', '/me/tracks')`), /1 min/);
  await assert.rejects(a.run(`api('GET', '/me/tracks')`), /1 min/);
  assert.equal(sent, 1);
});

// A search where every artist has one song; Spotify refuses once `limit` searches are used.
function search(a, limit) {
  a.run(`var searches = 0, limit = ${limit}, filled = [];
    knownSongs = async () => new Set();
    rankArtists = async () => ({ missing: [], artists: Array.from({ length: 20 }, (_, i) => ({ id: i, name: 'a' + i })) });
    deezer = async path => [{ title: 't', artist: { id: Number(path.split('/')[1]) } }];
    onSpotify = async artist => { if (searches >= limit) throw Object.assign(new Error('limit'), { status: 429 });
      searches++; return { uri: artist, name: 't', artists: [{ name: artist }] }; };
    fillPlaylist = async uris => { filled = uris; };`);
  a.set('seeds', Array.from({ length: 10 }, (_, i) => 's' + i));
}

test('a search cut off halfway carries on from the songs it found', async () => {
  const a = await app(async () => json({}));
  search(a, 7);
  await assert.rejects(a.run('findSongs()'), /7 found so far/);
  assert.equal(a.get('batch'), null);
  a.run('limit = 100');
  await a.run('findSongs()');
  assert.equal(a.run('searches'), 10);
  assert.equal(new Set(a.get('batch').map(s => s.uri)).size, 10);
  assert.equal(a.get('found'), null);
});

test('opening Finds never searches by itself, and a new batch keeps unchecked songs', async () => {
  const a = await app(async () => json({}));
  search(a, 100);
  a.set('batch', [{ ...song('done'), mark: 'skip' }, song('open')]);
  a.set('batchAt', Date.now() - 8 * 86400000);
  await a.run('openFinds()');
  assert.equal(a.run('searches'), 0);
  assert.equal(a.elements.fresh.hidden, false);
  await a.run('findSongs()');
  assert.equal(a.get('batch')[0].uri, 'open');
  assert.equal(a.get('batch').length, 11);
  assert.equal(a.run('filled.length'), 11);
  assert.equal(a.elements.fresh.hidden, true);
});

test('Bored rests what is really playing, and nothing when that is not yours', async () => {
  const a = await app(async () => json({}));
  a.run(`var context, sent = []; pickDevice = async () => { sent.push('devices'); return { id: 'd' }; };
    api = async (method, path) => path === '/me/player' ? { device: { id: 'd', is_active: true }, context } : null;`);
  const three = ['a', 'b', 'c'].map(id => ({ id, uri: 'uri-' + id, name: id, rotate: true, lastPlayed: 0, restUntil: 0 }));
  a.set('picks', three);
  a.set('current', 'a');
  a.run(`context = { uri: 'uri-c' }`);
  await a.run('bored()');
  assert.deepEqual(a.get('picks').filter(p => p.restUntil).map(p => p.id), ['c']);
  assert.equal(a.run('sent.length'), 0); // the device was already known
  a.set('picks', three);
  a.run(`context = { uri: 'someone-elses' }`);
  await a.run('bored()');
  assert.deepEqual(a.get('picks').filter(p => p.restUntil), []);
});

test('waking or playing a resting playlist ends its rest', async () => {
  const a = await app(async () => json({}));
  a.run(`play = async () => ({ id: 'd', name: 'Kitchen', is_active: false })`);
  const later = Date.now() + 1e9;
  a.set('picks', ['a', 'b', 'c'].map(id => ({ id, uri: id, name: id, rotate: true, lastPlayed: 0, restUntil: later })));
  a.run(`wake(['a'])`);
  await a.run(`start(picks()[1])`);
  assert.deepEqual(a.get('picks').map(p => p.restUntil), [0, 0, later]);
  assert.equal(a.elements.status.textContent, 'Playing b on Kitchen');
});

test('with nothing active a phone or computer is used before a speaker', async () => {
  const a = await app(async () => json({}));
  a.run(`api = async () => ({ devices: [{ id: 'tv', type: 'Speaker' }, { id: 'pc', type: 'Computer' }] })`);
  assert.equal((await a.run('pickDevice()')).id, 'pc');
});

test('Sort asks about keeps by song, 40 at a time, and an empty Sort asks nothing', async () => {
  const a = await app(async () => json({}));
  a.run(`var calls = []; renderKept = () => {}; getAll = async () => { calls.push('lists'); return []; };
    api = async (method, path) => { calls.push(path.split('?')[0]);
      return path === '/me' ? { id: 'me' } : decodeURIComponent(path).split('uris=')[1].split(',').map(uri => uri !== 'k3'); };`);
  a.set('tokens', { access: 'a', expiresAt: Date.now() + 3600000, scope: 'playlist-modify-public' });
  a.set('keeps', {});
  await a.run('loadKept()');
  assert.equal(a.run('calls.length'), 0);
  a.set('keeps', Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['k' + i, { name: 'n' + i, artist: 'x' }])));
  await a.run('loadKept()');
  assert.deepEqual([...a.run('calls')], ['/me/library/contains', '/me/library/contains', '/me', 'lists']);
  assert.equal(a.run('kept.length'), 49);
  assert.equal(a.run('kept[0].name'), 'n49');
});

test('worker: an old copy never erases keeps, and removals stay removed', async t => {
  const rows = new Map();
  const DB = { prepare: () => ({ bind: (user, data) => ({
    first: async () => rows.has(user) ? { data: rows.get(user) } : null, run: async () => rows.set(user, data)
  }) }) };
  t.mock.method(globalThis, 'fetch', async () => json({ id: 'me' }));
  const send = async body => (await worker.fetch(new Request('http://test/sync', {
    method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify(body)
  }), { DB, OWNER: 'me' })).json();
  await send({ keeps: { v: { a: true, b: true }, t: 100 }, judged: { v: ['a', 'b'], t: 100 }, current: { v: 'x', t: 100 } });
  const out = await send({ keeps: { v: { z: true }, t: 200 }, judged: { v: ['z'], t: 200 }, current: { v: 'y', t: 50 } });
  assert.deepEqual(out.keeps, { v: { a: true, b: true, z: true }, t: 200 });
  assert.deepEqual(out.judged.v, ['a', 'b', 'z']);
  assert.equal(out.current.v, 'x');
  const late = await send({ keeps: { v: { late: true, z: true }, t: 150 } }); // made offline, arrives after
  assert.deepEqual(late.keeps, { v: { late: true, a: true, b: true, z: true }, t: 200 });
  const gone = await send({ keeps: { v: { a: false }, t: 300 } });
  assert.equal(gone.keeps.v.a, false);
});

const three = () => ['a', 'b', 'c'].map((id, i) => ({ id, uri: 'uri-' + id, name: id, rotate: true, lastPlayed: i + 1, restUntil: 0 }));

test('Undo last switch: only for a playlist of yours, only for an hour, and says where it goes', async () => {
  const a = await app(async () => json({}));
  a.run(`var context = { uri: 'an-album' }; pickDevice = async () => ({ id: 'd' });
    api = async (method, path) => path === '/me/player' ? { is_playing: true, device: { id: 'd', is_active: true }, context } : null;`);
  a.set('picks', three());
  a.set('current', 'c');
  await a.run('run(bored)');
  assert.equal(a.elements.undo.hidden, true); // an album cannot be brought back
  a.run(`context = { uri: 'uri-c' }`);
  await a.run('run(bored)');
  assert.equal(a.elements.undo.hidden, false);
  assert.equal(a.elements.undo.textContent, 'Undo: back to c');
  const switched = a.get('undo');
  a.set('undo', { ...switched, at: Date.now() - 3600001 });
  a.run('render()');
  assert.equal(a.elements.undo.hidden, true);
  a.set('undo', switched);
  a.set('current', 'x'); // you moved on by hand
  a.run('render()');
  assert.equal(a.elements.undo.hidden, true);
});

test('a playlist heard in Spotify itself counts as played', async () => {
  const a = await app(async () => json({}));
  a.set('picks', three());
  a.set('current', 'c');
  a.run(`follow({ is_playing: false, context: { uri: 'uri-b' } }); save('current', 'c')`);
  assert.equal(a.get('picks')[1].lastPlayed, 2); // paused is not heard
  a.run(`follow({ is_playing: true, context: { uri: 'uri-a' } }); follow({ is_playing: true, context: { uri: 'uri-c' } })`);
  assert.equal(a.run('pickNext().id'), 'b');
  assert.equal(a.get('current'), 'c');
});

test('playback does not wait for a slow sync', async () => {
  const a = await app(async () => json({}));
  a.run('var done = 0; sync = () => new Promise(() => {}); setTimeout = f => { f(); return 0; }');
  await a.run('run(async () => { done++; }, true)');
  assert.equal(a.run('done'), 1);
});

test('worker and app: old finds on one device never replace newer ones', async t => {
  const rows = new Map();
  const DB = { prepare: () => ({ bind: (user, data) => ({
    first: async () => rows.has(user) ? { data: rows.get(user) } : null, run: async () => rows.set(user, data)
  }) }) };
  t.mock.method(globalThis, 'fetch', async () => json({ id: 'me' }));
  const env = { DB, OWNER: 'me' };
  const send = body => worker.fetch(new Request('http://test/sync', {
    method: 'POST', headers: { Authorization: 'Bearer t' }, body: typeof body === 'string' ? body : JSON.stringify(body)
  }), env);
  await send({ batch: { v: [song('new')], t: 100 }, batchAt: { v: 2000, t: 100 } });
  const a = await app(async (url, o) => url === '/sync' ? send(o.body) : json({}));
  a.set('batch', [song('old')]);
  a.set('batchAt', 1000);
  a.set('stamps', { batch: 200, batchAt: 50 }); // tapped after the other device searched
  await a.run('sync()');
  assert.equal(a.get('batch')[0].uri, 'new');
  assert.equal(JSON.parse(rows.get('me')).batch.v[0].uri, 'new');
  a.run(`setMark(batch()[0], null, 'skip')`);
  await a.run('sync()');
  assert.equal(JSON.parse(rows.get('me')).batch.v[0].mark, 'skip'); // normal changes still go through
});

test('Skip on a kept song that lost its mark also unlikes it', async () => {
  const a = await app(async () => json({}));
  spy(a);
  a.set('batch', [song('one')]);
  a.set('keeps', { one: { name: 'one', artist: 'x' } });
  await a.run(`judge('one', 'skip')`);
  assert.deepEqual([...a.run('calls')], ['DELETE /me/library']);
  assert.equal(a.get('keeps').one, false);
});

test('a Keep made while the search finishes is not undone by it', async () => {
  const a = await app(async () => json({}));
  search(a, 100);
  a.set('batch', [song('one'), song('two')]);
  a.set('keeps', {});
  a.run(`fillPlaylist = async () => { setMark(batch()[0], null, 'keep'); }`);
  await a.run('findSongs()');
  assert.ok(!a.get('batch').some(s => s.uri === 'one'));
  assert.ok(a.get('keeps').one);
});

test('long waits are named in hours, and short ones are said on screen', async () => {
  let n = 0;
  const a = await app(async url => String(url).includes('/me/tracks') ? new Response('{}', { status: 429, headers: { 'Retry-After': '80000' } })
    : String(url).includes('/search') && !n++ ? new Response('{}', { status: 429, headers: { 'Retry-After': '20' } }) : json({}));
  await assert.rejects(a.run(`api('GET', '/me/tracks')`), /about 22 hours/);
  a.run(`var said = [], realSay = say; say = (...x) => { said.push(x[0]); realSay(...x); }; setTimeout = (f, ms) => { if (ms === 20000) f(); return 0; }`);
  await a.run(`api('GET', '/search?q=x')`);
  assert.deepEqual([...a.run('said')], ['Spotify is busy. Trying again in 20 seconds…']);
});

test('during a search Now opens, Sort waits, and a failed Keep stays on screen until OK', async () => {
  const a = await app(async () => json({}));
  a.run(`busy = true; showTab('now-tab')`);
  assert.equal(a.run('tab'), 'now-tab');
  a.run(`showTab('file')`);
  assert.equal(a.run('tab'), 'now-tab');
  assert.match(a.elements.status.textContent, /Still working/);
  a.run(`busy = false; say('Could not keep one.', false, undefined, true); say('')`);
  assert.equal(a.run('staying'), true);
  assert.equal(a.elements.toastok.hidden, false);
  a.elements.toastok.onclick();
  assert.equal(a.run('staying'), false);
});

test('Remove in Sort takes a song out of kept and Liked, and Undo brings it back', async () => {
  const a = await app(async () => json({}));
  spy(a);
  const about = n => ({ name: n, artist: 'x' });
  a.set('batch', [{ ...song('one'), mark: 'keep' }]);
  a.set('keeps', { one: about('one'), old: about('old') });
  a.set('judged', ['x|one', 'x|old']);
  a.run(`owned = [{ id: 'list', name: 'Mine' }]; kept = [{ uri: 'one', name: 'one', artist: 'x' }, { uri: 'old', name: 'old', artist: 'x' }]; renderKept()`);
  const settle = async () => { while (a.run('busy')) await wait(); };
  a.run('removeKept(kept[0])');
  await settle();
  assert.deepEqual([...a.run('calls')], ['DELETE /me/library']);
  assert.equal(a.get('keeps').one, false);
  assert.equal(a.get('batch')[0].mark, 'skip');
  assert.equal(a.run('sortSong.uri'), 'old');
  a.run('removeKept(kept[0])'); // a quick extra tap
  assert.equal(a.run('kept.length'), 1);
  a.run('removedAt = 0; removeKept(kept[0])'); // from an earlier batch
  await settle();
  assert.equal(a.get('keeps').old, false);
  a.elements.toastundo.onclick();
  await settle();
  assert.deepEqual([...a.run('calls')], ['DELETE /me/library', 'DELETE /me/library', 'PUT /me/library']);
  assert.deepEqual(a.get('keeps').old, about('old'));
  assert.equal(a.run('sortSong.uri'), 'old');
  assert.ok(a.get('judged').includes('x|one')); // never suggested again
});

test('a song that cannot be removed stays', async () => {
  const a = await app(async () => json({}));
  a.run(`api = async () => { throw new Error('limit'); }; kept = [{ uri: 'one', name: 'one', artist: 'x' }]; owned = [{ id: 'l', name: 'L' }]`);
  a.set('keeps', { one: { name: 'one', artist: 'x' } });
  a.run('removeKept(kept[0])');
  while (a.run('busy')) await wait();
  assert.equal(a.run('kept.length'), 1);
  assert.ok(a.get('keeps').one);
  assert.equal(a.elements.status.textContent, 'limit');
});
