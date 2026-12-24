// Setup, run for real against a pretend Wrangler, in a throwaway copy of the project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addressFrom, configText, isClientId, isCloudName, isSet, nodeIsNewEnough, parseConfig, parseJsonc, slug, spotifyUserId } from '../setup.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(ROOT, path), 'utf8');

test('Spotify user ID is taken from a link, an address or the ID itself', () => {
  for (const [input, id] of [
    ['https://open.spotify.com/user/abc123?si=xyz', 'abc123'], ['open.spotify.com/user/abc123/', 'abc123'],
    ['https://open.spotify.com/intl-de/user/abc123', 'abc123'], ['spotify:user:abc123', 'abc123'],
    [' first.last_2 ', 'first.last_2'], ['https://open.spotify.com/user/a%C3%A9b', 'aéb']
  ]) assert.equal(spotifyUserId(input), id, input);
  for (const input of ['', 'two words', 'https://open.spotify.com/playlist/abc', 'https://spotify.link/abc',
    'https://example.com/user/abc', 'YOUR_SPOTIFY_USER_ID', 'https://open.spotify.com/user/%E0']) {
    assert.equal(spotifyUserId(input), null, input);
  }
});

test('names, client IDs and the Node version are checked', () => {
  assert.ok(isClientId('0123456789abcdef'.repeat(2)));
  assert.ok(!isClientId('YOUR_SPOTIFY_CLIENT_ID') && !isClientId('abc'));
  assert.ok(isCloudName('my-app-2') && !isCloudName('-a') && !isCloudName('My App') && !isCloudName('a'.repeat(64)));
  assert.equal(slug("My Friend's Rotate!"), 'my-friend-s-rotate');
  assert.equal(slug('音楽'), 'playlist-rotate');
  assert.ok(nodeIsNewEnough('22.19.0') && nodeIsNewEnough('24.0.0') && !nodeIsNewEnough('22.18.9') && !nodeIsNewEnough('20.1.0'));
});

test('settings files are read with comments, and the address from the deploy report', () => {
  assert.deepEqual(parseJsonc('// a\n{ "u": "https://x//y", /* b */ "n": [1,], }'), { u: 'https://x//y', n: [1] });
  const config = { appName: 'A /* not a comment */', groups: [] };
  assert.deepEqual(parseConfig(configText(config)), config);
  assert.equal(addressFrom('junk\n{"type":"x"}\n{"type":"deploy","targets":["a.b.workers.dev (custom)"]}\n'), 'https://a.b.workers.dev');
  assert.equal(addressFrom(''), null);
});

test('the committed templates hold only placeholders', () => {
  const config = parseConfig(read('config.example.js'));
  const wrangler = parseJsonc(read('wrangler.example.jsonc'));
  assert.ok(!isClientId(config.clientId) && !isSet(config.clientId));
  assert.equal(config.mainPlaylist, '');
  for (const v of [wrangler.name, wrangler.vars.OWNER, wrangler.d1_databases[0].database_id]) assert.ok(!isSet(v), v);
});

// A copy of the project with its own pretend Cloudflare account.
function project(t, state = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rotate setup '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ['setup.mjs', 'config.example.js', 'schema.sql', 'stubs']) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  mkdirSync(join(dir, 'public'));
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({
    loggedIn: false, accounts: [{ id: 'acc1', name: 'Friend' }], workers: [], databases: [], tables: [], calls: [], ...state
  }));
  // Nothing inherited: no PATH (so no npx), no home folder with a real sign-in, and a useless token.
  const env = {
    PLAYLIST_ROTATE_TEST_WRANGLER: join(dir, 'stubs', 'wrangler.mjs'), STUB_STATE: stateFile, PATH: '',
    SystemRoot: process.env.SystemRoot || '', TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir,
    APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, CLOUDFLARE_API_TOKEN: 'not-a-real-token'
  };
  const get = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  return {
    dir, get,
    put: more => writeFileSync(stateFile, JSON.stringify({ ...get(), ...more })),
    run: (...answers) => {
      const r = spawnSync(process.execPath, [join(dir, 'setup.mjs')], { env, input: answers.join('\n') + '\n', encoding: 'utf8', timeout: 60000 });
      assert.match(r.stdout, /TEST MODE/);
      return { code: r.status, text: r.stdout + r.stderr };
    },
    wrangler: () => parseJsonc(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')),
    config: () => parseConfig(readFileSync(join(dir, 'public', 'config.js'), 'utf8'))
  };
}

const CLIENT = 'b'.repeat(32);
const LINK = 'https://open.spotify.com/user/friend123?si=1';

test('a fresh setup writes both files; running it again keeps them', t => {
  const p = project(t);
  // use account, app name, main playlist, Worker name, client ID (a bad one first), profile link
  const first = p.run('y', "Friend's Mix", '', '', 'nope', CLIENT, LINK);
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /https:\/\/friend-s-mix\.example-account\.workers\.dev\/\n/);
  assert.deepEqual([p.config().appName, p.config().mainPlaylist, p.config().clientId], ["Friend's Mix", '', CLIENT]);
  assert.ok(p.config().groups[0].artists.length);
  const w = p.wrangler();
  assert.deepEqual([w.name, w.vars.OWNER, w.account_id, w.d1_databases[0].database_name], ['friend-s-mix', 'friend123', 'acc1', 'friend-s-mix']);
  assert.match(w.d1_databases[0].database_id, /^0{8}-/);
  assert.deepEqual(p.get().tables, ['friend-s-mix']);
  assert.equal(p.get().calls.filter(c => c === 'deploy').length, 2);

  const files = () => ['wrangler.jsonc', 'public/config.js'].map(f => readFileSync(join(p.dir, f), 'utf8'));
  const before = files();
  p.put({ calls: [] });
  const second = p.run('y', ''); // same account, keep the settings
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(files(), before);
  assert.ok(!p.get().calls.some(c => c.startsWith('d1 create') || c === 'login'));
  assert.equal(p.get().calls.filter(c => c === 'deploy').length, 1);
});

test('a failure partway keeps what was done, and the next run finishes', t => {
  const p = project(t, { fail: 'deploy' });
  const first = p.run('y', 'Mix', 'All of it', 'mix');
  assert.equal(first.code, 1, first.text);
  assert.match(first.text, /Setup stopped: Publishing did not work/);
  assert.equal(p.wrangler().vars.OWNER, 'YOUR_SPOTIFY_USER_ID');
  assert.equal(p.config().clientId, 'YOUR_SPOTIFY_CLIENT_ID');
  assert.equal(p.get().databases.length, 1);

  p.put({ calls: [] });
  const second = p.run('y', '', CLIENT, 'friend123'); // account, keep, Spotify
  assert.equal(second.code, 0, second.text);
  assert.ok(!p.get().calls.some(c => c.startsWith('d1 create')));
  assert.deepEqual([p.config().mainPlaylist, p.wrangler().vars.OWNER], ['All of it', 'friend123']);
});

test('an existing Worker or database is never taken without asking', t => {
  const p = project(t, { loggedIn: true, workers: ['taken'], databases: [{ name: 'mine', uuid: 'old-id' }] });
  // use account, app name, no main, "taken" -> no, "mine", database exists -> no, another name, Spotify
  const r = p.run('y', 'App', '', 'taken', 'n', 'mine', 'n', 'fresh', CLIENT, 'friend123');
  assert.equal(r.code, 0, r.text);
  assert.equal(p.wrangler().name, 'mine');
  assert.equal(p.wrangler().d1_databases[0].database_name, 'fresh');
  assert.deepEqual(p.get().databases[0], { name: 'mine', uuid: 'old-id' });
  assert.deepEqual(p.get().tables, ['fresh']);
});

test('saying no to the account, or unreadable settings, changes nothing', t => {
  const p = project(t, { loggedIn: true });
  assert.equal(p.run('n').code, 1);
  assert.ok(!existsSync(join(p.dir, 'wrangler.jsonc')));
  writeFileSync(join(p.dir, 'wrangler.jsonc'), '{ broken');
  const r = p.run('y');
  assert.match(r.text, /Could not read wrangler\.jsonc/);
  assert.equal(readFileSync(join(p.dir, 'wrangler.jsonc'), 'utf8'), '{ broken');
  assert.ok(!p.get().calls.some(c => c === 'deploy'));
});
