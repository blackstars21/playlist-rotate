// The worker side: moving the data from before genres over, the genre list and who may ask.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import before from '../testkit/worker-before-genres.mjs';
import { d1 } from '../testkit/d1.mjs';

const later = Date.now() + 86400000;
const oldData = over => JSON.stringify({
  picks: { v: [{ id: 'a', restUntil: later }, { id: 'b', restUntil: 0 }], t: 10 },
  seeds: { v: ['x', 'y', 'z'], t: 10 },
  keeps: { v: { one: { name: '좋은 날', artist: 'Someone' }, two: true, gone: false }, t: 10 },
  filed: { v: { one: { ids: ['a'] }, gone: false }, t: 10 },
  judged: { v: ['x|1', 'x|2'], t: 10 },
  batch: { v: [{ uri: 'u' }], t: 10 },
  ...over
});
const COUNTS = { playlists: 2, resting: 1, artists: 3, keeps: 2, filed: 1, judged: 2, batch: 1 };
const genre = (name, more = {}) => ({ name, main: '', groups: [{ label: 'Artists', artists: ['A'] }, { label: 'More', artists: [] }], words: [], ...more });

// `old`: the row from before genres, as text, or null for none.
function world(t, old = oldData()) {
  t.mock.method(globalThis, 'fetch', async (url, o) => new Response(JSON.stringify({ id: o.headers.Authorization === 'Bearer good' ? 'me' : 'them' })));
  t.mock.method(console, 'error', () => {});
  const env = { OWNER: 'me', DB: d1({ someone: '{"picks":1}', ...(old === null ? {} : { me: old }) }) };
  const writes = []; // the row each writing statement was aimed at
  const real = env.DB.prepare;
  env.DB.prepare = sql => {
    const statement = real(sql);
    if (sql.startsWith('SELECT')) return statement;
    return { ...statement, bind: (...args) => { writes.push(args[0]); return statement.bind(...args); } };
  };
  const send = async (handler, path, body, token) => {
    const res = await handler.fetch(new Request('http://test' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: typeof body === 'string' ? body : JSON.stringify(body)
    }), env);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* plain words */ }
    return { status: res.status, data };
  };
  const call = (path, body = {}, token = 'good') => send(worker, path, body, token);
  const rows = () => {
    const { someone, me, ...rest } = env.DB.dump();
    return rest;
  };
  const row = () => env.DB.dump().me ?? null;
  // The old row is as it was, and no statement ever wrote to it.
  const untouched = () => {
    assert.equal(row(), old);
    assert.ok(!writes.includes('me') && !writes.includes('someone'), writes.join());
    assert.equal(env.DB.dump().someone, '{"picks":1}');
  };
  // Changes the old row behind the app's back.
  const change = text => real('UPDATE state SET data = ? WHERE user = ?').bind(text, 'me').now();
  return { env, call, untouched, rows, row, change, old: body => send(before, '/sync', body, 'good') };
}
const firstGenre = () => genre('My music');
const open = w => w.call('/move/open', { id: 'first', genre: firstGenre() });

test('look, copy and open: the copy is the exact text, and the old row is only read', async t => {
  const w = world(t);
  assert.deepEqual((await w.call('/move/look')).data, [{ id: 'first', opened: false, counts: COUNTS }]);
  const copy = await w.call('/move/copy', { id: 'first' });
  assert.deepEqual(copy.data, { same: true, old: COUNTS, copy: COUNTS });
  assert.equal(w.rows()['me/g/first'], oldData());
  assert.equal(w.rows()['me/backup/first'], oldData());
  assert.equal(w.rows()['me/genres'], undefined); // copying does not open it
  const opened = await open(w);
  assert.equal(opened.status, 200);
  assert.equal(opened.data.genres.first.v.name, 'My music');
  assert.equal((await w.call('/move/look')).data[0].opened, true);
  w.untouched();
});

test('copying twice before opening takes what the old row has now', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  const newer = oldData({ seeds: { v: ['x'], t: 20 } });
  w.change(newer);
  const again = await w.call('/move/copy', { id: 'first' });
  assert.equal(again.data.copy.artists, 1);
  assert.equal(w.rows()['me/g/first'], newer);
  assert.equal(w.rows()['me/backup/first'], newer);
});

test('copy is refused after opening, and the backup and the old row never change again', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  await open(w);
  const used = await w.call('/sync', { genre: 'first', data: { seeds: { v: ['new'], t: 100 } } });
  assert.deepEqual(used.data.data.seeds.v, ['new']);
  const rows = w.rows();
  assert.equal((await w.call('/move/copy', { id: 'first' })).status, 409);
  assert.equal((await w.call('/move/open', { id: 'first', genre: genre('Other') })).status, 200);
  assert.deepEqual(w.rows(), rows);
  assert.equal(w.rows()['me/backup/first'], oldData());
  w.untouched();
});

test('opened on another device between the check and the write: the newer data stays', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  await open(w);
  await w.call('/sync', { genre: 'first', data: { seeds: { v: ['newer'], t: 100 } } });
  const rows = w.rows();
  // The first look at the list still says "not opened".
  const real = w.env.DB.prepare;
  let looked = false;
  w.env.DB.prepare = sql => {
    const statement = real(sql);
    if (!sql.startsWith('SELECT data')) return statement;
    return { ...statement, bind: user => {
      if (user !== 'me/genres' || looked) return statement.bind(user);
      looked = true;
      return { first: async () => null };
    } };
  };
  assert.equal((await w.call('/move/copy', { id: 'first' })).status, 409);
  assert.deepEqual(w.rows(), rows);
});

test('the old row changed between copy and open: nothing is opened', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  w.change(oldData({ judged: { v: [], t: 30 } }));
  const answer = await open(w);
  assert.deepEqual([answer.status, answer.data], [409, { changed: true }]);
  assert.equal(w.rows()['me/genres'], undefined);
});

// Runs `between` just before the statement that marks the genre as opened.
function atOpening(w, between) {
  const real = w.env.DB.prepare;
  let done = false;
  w.env.DB.prepare = sql => {
    const statement = real(sql);
    if (done || !/genres|INSERT INTO state \(user, data\) SELECT|UPDATE state/.test(sql)) return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      if (args[0] !== 'me/genres') return bound;
      return { ...bound, run: async () => { done = true; await between(); return bound.run(); } };
    } };
  };
}

test('a sync from an old page arrives just as the genre is opened: it is not left behind', async t => {
  for (const listed of [false, true]) { // with and without a genre list already there
    const w = world(t);
    if (listed) await w.call('/sync', { genres: { 'a-1': { v: genre('A'), t: 1 } } });
    await w.call('/move/copy', { id: 'first' });
    let late;
    atOpening(w, async () => { late = await w.call('/sync', { judged: { v: ['late'], t: 50 } }); });
    const answer = await open(w);
    assert.equal(late.status, 200);
    assert.deepEqual([answer.status, answer.data], [409, { changed: true }]);
    assert.equal(JSON.parse(w.rows()['me/genres'] ?? '{}').first, undefined);
    assert.ok(JSON.parse(w.row()).judged.v.includes('late'));
  }
});

test('the copy is replaced just as the genre is opened: nothing is opened', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  atOpening(w, async () => w.env.DB.prepare('UPDATE state SET data = ?2 WHERE user = ?1').bind('me/g/first', '{}').now());
  assert.equal((await open(w)).status, 409);
  assert.equal(w.rows()['me/genres'], undefined);
  w.untouched();
});

test('the genre is opened just as an old-shape sync writes: 409 and the old row does not change', async t => {
  const w = world(t);
  await w.call('/move/copy', { id: 'first' });
  const real = w.env.DB.prepare;
  let done = false;
  w.env.DB.prepare = sql => {
    const statement = real(sql);
    if (done || !sql.startsWith('UPDATE state SET data = ?2 WHERE user = ?1 AND data = ?4')) return statement;
    return { ...statement, bind: (...args) => {
      const bound = statement.bind(...args);
      return { ...bound, run: async () => { done = true; assert.equal((await open(w)).status, 200); return bound.run(); } };
    } };
  };
  const late = await w.call('/sync', { judged: { v: ['late'], t: 50 } });
  assert.deepEqual([late.status, late.data], [409, { opened: true }]);
  assert.equal(w.row(), oldData());
});

test('open without a copy, or after a copy that did not arrive, is refused', async t => {
  const w = world(t);
  assert.equal((await open(w)).status, 409);
  const real = w.env.DB.batch;
  w.env.DB.batch = async () => { throw new Error('connection lost'); };
  assert.equal((await w.call('/move/copy', { id: 'first' })).status, 500);
  w.env.DB.batch = real;
  assert.equal(w.rows()['me/g/first'], undefined);
  assert.equal((await open(w)).status, 409);
  w.untouched();
});

test('copy and backup are written together or not at all', async t => {
  const w = world(t);
  const real = w.env.DB.batch;
  w.env.DB.batch = list => real([list[0], { now: () => { throw new Error('half way'); } }]);
  assert.equal((await w.call('/move/copy', { id: 'first' })).status, 500);
  assert.equal(w.rows()['me/g/first'], undefined);
  assert.equal(w.rows()['me/backup/first'], undefined);
});

test('no old row: nothing is written by copy, and it can be started fresh', async t => {
  const w = world(t, null);
  assert.deepEqual((await w.call('/move/look')).data, [{ id: 'first', opened: false, counts: null }]);
  assert.deepEqual((await w.call('/move/copy', { id: 'first' })).data, { empty: true });
  assert.deepEqual(Object.keys(w.rows()), ['proof']);
  assert.equal((await open(w)).status, 200);
  assert.equal((await w.call('/sync', { genre: 'first' })).status, 200);
  assert.equal((await w.call('/sync', { judged: { v: ['x'], t: 1 } })).status, 409);
  w.untouched();
});

test('an old-shape sync merges into the old row exactly as the worker before genres does', async t => {
  const requests = [
    { picks: { v: [{ id: 'a' }], t: 5 }, keeps: { v: { one: { name: 'n' } }, t: 5 }, judged: { v: ['a|1'], t: 5 }, batchAt: { v: 2000, t: 5 }, batch: { v: [{ uri: 'new' }], t: 5 } },
    { keeps: { v: { two: true }, t: 3 }, judged: { v: ['b|2'], t: 9 }, picks: { v: [], t: 2 }, batch: { v: [{ uri: 'stale' }], t: 20 }, batchAt: { v: 1000, t: 20 } },
    { keeps: { v: { one: false }, t: 30 }, filed: { v: { one: { ids: ['p'] } }, t: 30 }, seeds: { v: ['s'], t: 1 }, stamps: 1, found: { v: 1, t: 1 }, current: null },
    {},
    { current: { v: 'p', t: 1 }, artistStats: { v: { s: { seen: 1, keep: 0 } }, t: 1 }, findsPlaylist: { v: { id: 'f' }, t: 1 } }
  ];
  const then = world(t, null), now = world(t, null);
  for (const body of requests) {
    const a = await then.old(body), b = await now.call('/sync', body);
    assert.deepEqual([b.status, b.data], [a.status, a.data]);
    assert.equal(now.row(), then.row());
  }
  assert.ok(now.row());
  assert.deepEqual(Object.keys(now.rows()), ['proof']);
});

test('a sync in the new shape never touches the old row, before or after opening', async t => {
  const w = world(t);
  const bodies = [{ genre: null }, { genres: {} }, { data: {} }, { genre: 'a-1', genres: { 'a-1': { v: genre('A'), t: 1 } }, data: { judged: { v: ['z'], t: 99 } } }];
  for (const body of bodies) assert.equal((await w.call('/sync', body)).status, 200);
  assert.equal((await w.call('/sync', { genre: 'first', data: { judged: { v: ['z'], t: 99 } } })).status, 409);
  assert.equal(w.rows()['me/g/first'], undefined);
  w.untouched();
});

test('the genre list joins from two devices, newest entry wins, none is dropped', async t => {
  const w = world(t);
  await w.call('/sync', { genre: 'a-1111', genres: { 'a-1111': { v: genre('A'), t: 5 } } });
  const two = await w.call('/sync', { genre: null, genres: { 'b-2222': { v: genre('B'), t: 7 }, 'a-1111': { v: genre('A old'), t: 4 } } });
  assert.deepEqual(Object.entries(two.data.genres).map(([id, e]) => [id, e.v.name]), [['a-1111', 'A'], ['b-2222', 'B']]);
  const three = await w.call('/sync', { genre: 'b-2222', genres: { 'a-1111': { v: genre('A new', { extra: 1 }), t: 9 } } });
  assert.equal(three.data.genres['a-1111'].v.name, 'A new');
  assert.equal(three.data.genres['a-1111'].v.extra, undefined);
  assert.ok(three.data.genres['b-2222']);
  // At the same moment: both entries arrive.
  await Promise.all(['c-3333', 'd-4444'].map(id => w.call('/sync', { genres: { [id]: { v: genre(id), t: 1 } } })));
  assert.deepEqual(Object.keys(JSON.parse(w.rows()['me/genres'])).sort(), ['a-1111', 'b-2222', 'c-3333', 'd-4444']);
});

test('each genre keeps its own data, and an unknown genre stores nothing', async t => {
  const w = world(t);
  const list = { 'a-1111': { v: genre('A'), t: 1 }, 'b-2222': { v: genre('B'), t: 1 } };
  await w.call('/sync', { genre: 'a-1111', genres: list, data: { judged: { v: ['a'], t: 1 } } });
  await w.call('/sync', { genre: 'b-2222', genres: list, data: { judged: { v: ['b'], t: 1 } } });
  assert.deepEqual(JSON.parse(w.rows()['me/g/a-1111']).judged.v, ['a']);
  assert.deepEqual(JSON.parse(w.rows()['me/g/b-2222']).judged.v, ['b']);
  const lost = await w.call('/sync', { genre: 'nope', genres: { 'z-1': { v: genre('Z'), t: 1 } }, data: { judged: { v: ['z'], t: 1 } } });
  assert.equal(lost.status, 409);
  assert.equal(w.rows()['me/g/nope'], undefined);
  assert.equal(JSON.parse(w.rows()['me/genres'])['z-1'], undefined);
  assert.equal((await w.call('/sync', { genre: 'constructor' })).status, 409);
});

test('a stray sync cannot open the built-in genre, with or without old data', async t => {
  for (const old of [oldData(), null]) {
    const w = world(t, old);
    const sneak = await w.call('/sync', { genre: 'first', genres: { first: { v: firstGenre(), t: 1 } }, data: { judged: { v: [], t: 1 } } });
    assert.equal(sneak.status, 409);
    assert.equal(w.rows()['me/g/first'], undefined);
    assert.equal(w.rows()['me/genres'], undefined);
    if (old) assert.equal((await w.call('/move/copy', { id: 'first' })).data.same, true);
    w.untouched();
  }
});

const PATHS = ['/sync', '/move/look', '/move/copy', '/move/open', '/export'];

test('strangers, and a site without an owner, get 403 everywhere and touch nothing', async t => {
  const w = world(t);
  for (const path of PATHS) assert.equal((await w.call(path, { id: 'first', genre: genre('K') }, 'bad')).status, 403, path);
  assert.equal((await w.call('/sync', { judged: { v: ['x'], t: 99 } }, 'bad')).status, 403);
  for (const owner of [undefined, '', 'YOUR_SPOTIFY_USER_ID']) {
    w.env.OWNER = owner;
    for (const path of PATHS) assert.equal((await w.call(path, { id: 'first' })).status, 403, path);
  }
  assert.deepEqual(w.rows(), {});
  w.untouched();
});

test('bad ids, shapes and oversized input are refused and nothing is stored', async t => {
  const w = world(t);
  const entry = (v, at = 1) => ({ genres: { 'a-1': { v, t: at } } });
  for (const body of [
    { genre: 'A' }, { genre: '../x' }, { genre: 'x'.repeat(41) }, { genre: 5 }, { genre: '' },
    { data: [] }, { genres: [] }, { genres: { 'a/b': { v: genre('A'), t: 1 } } }, '{"genres":{"__proto__":{"t":1}}}',
    entry(genre('')), entry(genre('n'.repeat(41))), entry(genre('A', { words: Array(41).fill('w') })),
    entry(genre('A', { words: ['w'.repeat(31)] })), entry(genre('A', { main: 5 })), entry(genre('A', { groups: [] })),
    entry(genre('A', { groups: [{ label: 'L', artists: Array(201).fill('a') }, { label: 'M', artists: [] }] })),
    entry(genre('A', { groups: [{ label: 'L', artists: ['a'.repeat(61)] }, { label: 'M', artists: [] }] })),
    entry(genre('A'), 'now'), entry(null), 'not json', 'null', '[]'
  ]) {
    assert.equal((await w.call('/sync', body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  for (const id of [undefined, 'rock', 'me', 'second', "first' OR 1=1", '__proto__']) {
    assert.equal((await w.call('/move/copy', { id })).status, 400);
    assert.equal((await w.call('/move/open', { id, genre: genre('A') })).status, 400);
  }
  assert.equal((await w.call('/move/open', { id: 'first', genre: { name: 'K' } })).status, 400);
  for (const path of PATHS) assert.equal((await w.call(path, JSON.stringify({ id: 'x'.repeat(500000) }))).status, 413, path);
  assert.deepEqual(Object.keys(w.rows()), ['proof']);
  w.untouched();
});

test('export has every row of the owner, the old one too, and never the proof or a token', async t => {
  const w = world(t);
  assert.deepEqual((await w.call('/export')).data.rows, { before: JSON.parse(oldData()) });
  await w.call('/move/copy', { id: 'first' });
  await open(w);
  w.env.DB.prepare('INSERT INTO state (user, data) VALUES (?, ?)').bind('them/genres', '{"secret":1}').now();
  const out = await w.call('/export');
  assert.deepEqual(Object.keys(out.data.rows), ['backup/first', 'g/first', 'genres', 'before']);
  assert.deepEqual(out.data.rows['g/first'], JSON.parse(oldData()));
  const text = JSON.stringify(out.data);
  for (const hidden of ['proof', 'good', 'secret', Object.keys(JSON.parse(w.rows().proof))[0]]) assert.ok(!text.includes(hidden), hidden);
});
