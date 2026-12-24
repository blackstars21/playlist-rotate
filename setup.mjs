// Puts your own copy of this app online:  node setup.mjs
// Needs Node only (no packages to install). Safe to run again: it carries on from where it stopped.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const WRANGLER_FILE = join(ROOT, 'wrangler.jsonc');
const CONFIG_FILE = join(ROOT, 'public', 'config.js');
const NEEDED_NODE = [22, 19]; // what Wrangler 4 asks for
const DASHBOARD = 'https://developer.spotify.com/dashboard';

// ---- Checking and reading what people type ----

export const nodeIsNewEnough = version => {
  const [major, minor] = version.split('.').map(Number);
  return major > NEEDED_NODE[0] || (major === NEEDED_NODE[0] && minor >= NEEDED_NODE[1]);
};
export const isSet = v => typeof v === 'string' && v.trim() !== '' && !/^YOUR_/i.test(v);
export const isCloudName = v => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v);
export const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'playlist-rotate';
export const isClientId = v => /^[0-9a-f]{32}$/i.test(v);

// A profile link, a spotify:user: address or the bare ID. Null when it is none of these.
export function spotifyUserId(input) {
  let text = String(input).trim();
  const uri = text.match(/^spotify:user:([^:]+)$/);
  const link = text.match(/^(?:https?:\/\/)?open\.spotify\.com\/(?:[^?#]*\/)?user\/([^/?#]+)\/?(?:[?#].*)?$/i);
  if (uri) text = uri[1];
  else if (link) text = link[1];
  try { text = decodeURIComponent(text); } catch { return null; }
  return /^[^\s/\\?#:<>"']{1,64}$/.test(text) && isSet(text) ? text : null;
}

// JSON with // and /* */ comments and trailing commas, as Wrangler allows.
export function parseJsonc(text) {
  const bare = text.replace(/^\uFEFF/, '')
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, string) => string || '')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (m, string) => string || '');
  return JSON.parse(bare);
}

// The value after `window.CONFIG =`.
export function parseConfig(text) {
  const found = text.match(/^[ \t\uFEFF]*window\.CONFIG\s*=/m);
  if (!found) throw new Error('window.CONFIG is missing');
  return parseJsonc(text.slice(found.index + found[0].length).trim().replace(/;$/, ''));
}

export const configText = config =>
  '// Your settings, written by setup.mjs. Git ignores this file. Everything here is public: no secrets.\n'
  + `window.CONFIG = ${JSON.stringify(config, null, 2)};\n`;
const wranglerText = settings =>
  '// Your settings, written by setup.mjs. Git ignores this file.\n' + JSON.stringify(settings, null, 2) + '\n';

// The workers.dev address in what `wrangler deploy` reported.
export function addressFrom(output) {
  for (const line of output.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== 'deploy') continue;
    for (const target of entry.targets || []) {
      const host = String(target).match(/(?:[a-z0-9-]+\.)+workers\.dev/i);
      if (host) return 'https://' + host[0];
    }
  }
  return null;
}

// ---- Talking to the person and to Wrangler ----

class Stop extends Error {}
const say = (text = '') => console.log(text);
let typed = null; // answers piped in, when there is no keyboard

async function question(prompt) {
  if (!process.stdin.isTTY) {
    typed ??= readFileSync(0, 'utf8').split(/\r?\n/);
    if (typed.length <= 1 && !typed[0]) throw new Stop('There is no answer to read. Run this in a terminal.');
    const answer = typed.shift();
    say(prompt + answer);
    return answer;
  }
  // A fresh reader each time, so Wrangler's own questions get the keyboard to themselves.
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((done, fail) => {
      reader.on('close', () => fail(new Stop('Stopped.')));
      reader.question(prompt, done);
    });
  } finally {
    reader.removeAllListeners('close');
    reader.close();
  }
}

// Asks until `check` returns something. Enter takes the fallback.
async function ask(text, fallback, check = v => v, help = '') {
  for (;;) {
    const raw = (await question(`${text}${fallback ? ` [${fallback}]` : ''}: `)).trim();
    const value = check(raw || fallback || '');
    if (value !== null && value !== false) return value;
    say(help || 'That does not look right. Try again.');
  }
}

async function yes(text, fallback) {
  const answer = await ask(`${text} (${fallback ? 'Y/n' : 'y/N'})`, '', v =>
    !v ? (fallback ? 'y' : 'n') : /^(y|yes)$/i.test(v) ? 'y' : /^(n|no)$/i.test(v) ? 'n' : null, 'Answer y or n.');
  return answer === 'y';
}

let account; // the Cloudflare account every command is for

// `interactive` hands the terminal to Wrangler, for its own questions.
function wrangler(args, { interactive = false, env = {} } = {}) {
  // Only plain words reach the command line (Windows needs a shell to start npx).
  const odd = args.find(a => !/^[A-Za-z0-9._=:@/-]+$/.test(a));
  if (odd !== undefined) throw new Stop(`Unexpected characters in "${odd}". Check the names in wrangler.jsonc.`);
  const options = {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 20e6,
    stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(account && { CLOUDFLARE_ACCOUNT_ID: account }), ...env }
  };
  const fake = process.env.PLAYLIST_ROTATE_TEST_WRANGLER; // tests only: a stand-in that touches nothing
  const command = ['npx', '--yes', 'wrangler@4', ...args];
  const result = fake ? spawnSync(process.execPath, [fake, ...args], options)
    : process.platform === 'win32' ? spawnSync(command.join(' '), { ...options, shell: true })
    : spawnSync(command[0], command.slice(1), options);
  if (result.error) throw new Stop(`Could not start Wrangler: ${result.error.message}`);
  return { ok: result.status === 0, out: result.stdout || '', err: result.stderr || '' };
}

function must(result, doing) {
  if (result.ok) return result;
  const detail = (result.err + '\n' + result.out).trim().split('\n').slice(-15).join('\n');
  throw new Stop(`${doing} did not work.${detail ? '\n\nWrangler said:\n' + detail : ' See the messages above.'}`);
}

function json(result, doing) {
  must(result, doing);
  const start = result.out.search(/^\s*[[{]/m);
  try { return JSON.parse(result.out.slice(start)); } catch { throw new Stop(`${doing}: Wrangler's answer could not be read:\n${result.out}`); }
}

// ---- The steps ----

function readSettings(path, parse, label) {
  if (!existsSync(path)) return null;
  try {
    const value = parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object') throw new Error('not an object');
    return value;
  } catch (e) {
    throw new Stop(`Could not read ${label} (${e.message}). Nothing was changed. Fix it, or rename it and run setup again.`);
  }
}

// Writes only when the settings differ, so hand-written comments survive a run that changes nothing.
function write(path, value, parse, text) {
  if (existsSync(path) && JSON.stringify(parse(readFileSync(path, 'utf8'))) === JSON.stringify(value)) return false;
  writeFileSync(path, text(value));
  return true;
}

async function signIn(previous) {
  say('\nChecking your Cloudflare sign-in (the first time, downloading Wrangler can take a minute)...');
  let who = wrangler(['whoami', '--json']);
  if (!who.ok) {
    say('Not signed in. A browser window will open. A free Cloudflare account is enough.');
    must(wrangler(['login'], { interactive: true }), 'Signing in to Cloudflare');
    who = wrangler(['whoami', '--json']);
  }
  const user = json(who, 'Checking the Cloudflare sign-in');
  const accounts = user.accounts || [];
  if (!accounts.length) throw new Stop('This sign-in has no Cloudflare account. Finish signing up at dash.cloudflare.com, then run setup again.');
  say(`Signed in as ${user.email || user.authType || 'an API token'}.`);
  accounts.forEach((a, i) => say(`  ${i + 1}. ${a.name}`));
  let chosen = accounts.find(a => a.id === previous);
  if (previous && !chosen) {
    throw new Stop('Your settings belong to a different Cloudflare account. Run "npx wrangler logout", then setup again and sign in to that one.');
  }
  chosen ??= accounts.length === 1 ? accounts[0]
    : await ask('Which account number', '1', v => accounts[Number(v) - 1] || null);
  if (!await yes(`Set up the app in "${chosen.name}"?`, false)) {
    throw new Stop('Nothing was changed. To use another account, run "npx wrangler logout", then setup again.');
  }
  account = chosen.id;
}

function workerExists(name) {
  const result = wrangler(['deployments', 'list', '--name', name, '--json']);
  if (result.ok) return true;
  if (/10007|does not exist/i.test(result.out + result.err)) return false;
  must(result, `Checking for a Worker called ${name}`);
}

const listDatabases = () => json(wrangler(['d1', 'list', '--json']), 'Listing your databases');
const cloudName = v => (isCloudName(v) ? v : null);
const NAME_HELP = 'Use small letters, numbers and dashes (not at either end), 63 at most.';

async function database(wanted, savedId) {
  let list = listDatabases();
  const saved = list.find(d => d.uuid === savedId);
  if (saved) return { name: saved.name, id: saved.uuid };
  if (isSet(savedId) && !await yes('The database in your settings is not in this account. Make a new one?', false)) {
    throw new Stop('Nothing was changed.');
  }
  let name = wanted;
  for (;;) {
    let found = list.find(d => d.name === name);
    if (found) {
      say(`\nA database called "${name}" already exists in this account.`);
      say('If an earlier run of this setup made it, answer y. If it belongs to something else, answer n.');
      if (await yes('Use it, with whatever is in it?', false)) return { name, id: found.uuid };
      name = await ask('A different database name', '', cloudName, NAME_HELP);
      continue;
    }
    say(`Creating the database "${name}"...`);
    must(wrangler(['d1', 'create', name]), 'Creating the database');
    found = listDatabases().find(d => d.name === name);
    if (!found) throw new Stop('The database was created but is not listed yet. Run setup again in a minute.');
    return { name, id: found.uuid };
  }
}

async function deploy(worker, first) {
  const report = join(tmpdir(), `deploy-${process.pid}-${Date.now()}.ndjson`);
  say(first ? '\nPublishing. On a new Cloudflare account, Wrangler may first ask you to choose a workers.dev name: say yes.\n' : '\nPublishing your settings...');
  try {
    must(wrangler(['deploy'], { interactive: true, env: { WRANGLER_OUTPUT_FILE_PATH: report } }), 'Publishing');
    const found = existsSync(report) && addressFrom(readFileSync(report, 'utf8'));
    if (found) return found;
  } finally {
    rmSync(report, { force: true });
  }
  return ask(`\nPaste the address Wrangler printed above (https://${worker}.something.workers.dev)`, '', v => {
    const m = v.match(/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\/?$/i);
    return m ? v.replace(/\/$/, '') : null;
  });
}

async function spotify(address, config, owner) {
  say(`
Now make your own Spotify app. Spotify requires Premium on the account that owns it.

  1. Open ${DASHBOARD} and sign in with your Spotify account.
  2. Click "Create app". Any name and description will do.
     (Spotify allows one such app per person. If you already have one, open its settings instead.)
  3. Redirect URI: paste exactly this, with the slash at the end, then click Add:

         ${address}/

  4. If it asks which APIs you will use, tick "Web API". Accept the terms and Save.
  5. Under User Management, add your own name and Spotify email.
  6. Copy the Client ID from the app's settings. Do NOT copy or paste the client secret.
`);
  const clientId = await ask('Client ID', isSet(config.clientId) ? config.clientId : '', v => (isClientId(v) ? v : null),
    'A Client ID is 32 characters: digits and letters a to f.');
  say('\nSo that only you can sync: in Spotify open your profile, then "..." and "Copy link to profile".');
  const userId = await ask('Your profile link or user ID', isSet(owner) ? owner : '', spotifyUserId,
    'Paste a link like https://open.spotify.com/user/xxxx, or just the user ID.');
  say(`Your Spotify user ID: ${userId}`);
  return { clientId, userId };
}

async function setup() {
  if (!nodeIsNewEnough(process.versions.node)) {
    throw new Stop(`Node ${NEEDED_NODE.join('.')} or newer is needed; this is ${process.versions.node}. Install the current LTS from nodejs.org.`);
  }
  if (process.env.PLAYLIST_ROTATE_TEST_WRANGLER) say('TEST MODE: using a stand-in for Wrangler. Nothing goes online.');

  const settings = readSettings(WRANGLER_FILE, parseJsonc, 'wrangler.jsonc') || {};
  const template = readSettings(join(ROOT, 'config.example.js'), parseConfig, 'config.example.js');
  const saved = readSettings(CONFIG_FILE, parseConfig, 'public/config.js');
  const config = { ...template, ...saved };

  await signIn(settings.account_id);

  // Names. Anything already saved is kept unless you ask to change it.
  const db = settings.d1_databases?.find(d => d.binding === 'DB') || {};
  const owner = settings.vars?.OWNER;
  let change = false;
  if (isSet(settings.name)) {
    say(`\nSaved settings: app "${config.appName}", Worker "${settings.name}", main playlist ${config.mainPlaylist ? `"${config.mainPlaylist}"` : '(none)'}.`);
    change = !await yes('Keep these?', true);
  }
  const fresh = !isSet(settings.name);
  let { appName, mainPlaylist } = config;
  let worker = settings.name;
  if (fresh || change) {
    appName = await ask('\nName of your app', appName, v => (v && v.length <= 40 ? v : null), 'Up to 40 characters.');
    say('Main playlist (optional): every song you file is also added to it. Type its exact name, or leave empty.');
    mainPlaylist = await ask(`Main playlist${mainPlaylist ? ' (- for none)' : ''}`, mainPlaylist, v => (v === '-' ? '' : v));
  }
  // A Worker is only published after its database is saved, so without one the name is still unproven.
  if (fresh || change || !isSet(db.database_id)) {
    let proposed = isSet(worker) ? worker : slug(appName);
    for (;;) {
      const name = await ask('Worker name (part of your web address)', proposed, cloudName, NAME_HELP);
      const published = name === settings.name && isSet(db.database_id);
      if (published || !workerExists(name)) { worker = name; break; }
      say(`\nA Worker called "${name}" already exists in this account.`);
      if (await yes('Replace it with this app? Whatever it does now stops working', false)) { worker = name; break; }
      proposed = '';
    }
  }
  const renamed = isSet(settings.name) && worker !== settings.name;

  Object.assign(config, { appName, mainPlaylist: mainPlaylist || '' });
  if (!isSet(config.clientId)) config.clientId = 'YOUR_SPOTIFY_CLIENT_ID';
  Object.assign(settings, {
    name: worker,
    account_id: account,
    compatibility_date: settings.compatibility_date || '2026-12-01',
    main: 'worker.js',
    assets: { directory: 'public' },
    vars: { ...settings.vars, OWNER: isSet(owner) ? owner : 'YOUR_SPOTIFY_USER_ID' }
  });
  const others = (settings.d1_databases || []).filter(d => d.binding !== 'DB');
  const bind = (name, id) => {
    settings.d1_databases = [{ ...db, binding: 'DB', database_name: name, database_id: id }, ...others];
  };
  const save = () => {
    const a = write(WRANGLER_FILE, settings, parseJsonc, wranglerText);
    const b = write(CONFIG_FILE, config, parseConfig, configText);
    return a || b;
  };
  bind(isSet(db.database_name) ? db.database_name : worker, isSet(db.database_id) ? db.database_id : 'YOUR_DATABASE_ID');
  save(); // the names are kept even if a later step fails

  const made = await database(settings.d1_databases[0].database_name, db.database_id);
  bind(made.name, made.id);
  save();
  say('Preparing the table...');
  must(wrangler(['d1', 'execute', made.name, '--remote', '--yes', '--file', 'schema.sql']), 'Creating the table');

  const address = await deploy(worker, true);

  if (change || renamed || !isClientId(config.clientId) || !isSet(settings.vars.OWNER)) {
    const { clientId, userId } = await spotify(address, config, settings.vars.OWNER);
    config.clientId = clientId;
    settings.vars.OWNER = userId;
    if (save()) await deploy(worker);
  } else {
    say(`\nSpotify settings kept. Its Redirect URI must be exactly ${address}/`);
  }

  say(`\nDone. Your app is at:\n\n    ${address}/\n\nOpen it and tap "Connect Spotify". After "git pull", publish updates with: npm run deploy`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  setup().catch(e => {
    console.error(`\nSetup stopped: ${e instanceof Stop ? e.message : e.stack}\n\nWhat was done is kept. Fix the problem and run "node setup.mjs" again.`);
    process.exitCode = 1;
  });
}
