// Loads the browser scripts together, with the browser and the network faked.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Just enough of a page element to see what was put on it.
export function element(tag = 'div') {
  const attrs = {};
  const node = {
    tagName: tag, className: '', textContent: '', value: '', children: [], dataset: {}, style: { setProperty() {} },
    classList: {
      add: c => { node.className = [...new Set([...node.className.split(' '), c])].join(' ').trim(); },
      remove: c => { node.className = node.className.split(' ').filter(x => x !== c).join(' '); }
    },
    append: (...items) => node.children.push(...items),
    replaceChildren: (...items) => { node.children = items; },
    setAttribute: (k, v) => { attrs[k] = String(v); }, getAttribute: k => attrs[k] ?? null, toggleAttribute() {},
    showModal: () => { node.open = true; }, close: () => { node.open = false; },
    contains: () => false, querySelector: () => null, querySelectorAll: () => []
  };
  return node;
}

export const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
export const wait = () => new Promise(setImmediate);

export const TEST_GENRE = {
  name: 'Test', main: 'All songs', words: [],
  groups: [{ label: 'One', artists: ['Alpha'] }, { label: 'Two', artists: ['Beta'] }]
};

const PER_GENRE = ['picks', 'current', 'seeds', 'judged', 'artistStats', 'batch', 'batchAt', 'findsPlaylist', 'filed', 'keeps',
  'found', 'undo', 'stamps', 'ready'];
export const at = (k, g) => PER_GENRE.includes(k) ? `g:${g}:${k}` : k;

export const CONFIG = {
  appName: 'Test App', clientId: 'a'.repeat(32), mainPlaylist: 'All songs',
  groups: [{ label: 'One', artists: ['Alpha'] }, { label: 'Two', artists: ['Beta'] }]
};

export const signedIn = () => JSON.stringify({ access: 'a', expiresAt: Date.now() + 3600000, authAt: Date.now() });

// `saved`: what this browser already had before the app opened (raw keys).
// `genres`: the genres ready on this device, by id; the first is on screen. {} for a device with none.
// `config`: what config.js would set.
export async function app(fetch, saved = {}, genres = { test: TEST_GENRE }, config = CONFIG) {
  const ids = Object.keys(genres);
  const start = !ids.length ? {} : {
    genres: JSON.stringify(Object.fromEntries(ids.map(id => [id, { v: genres[id], t: 1 }]))),
    genre: JSON.stringify(ids[0]),
    ...Object.fromEntries(ids.map(id => [at('ready', id), 'true']))
  };
  const store = new Map(Object.entries({ ...start, ...saved })), elements = {};
  const document = { title: '', body: element(), getElementById: id => elements[id] ||= element(), createElement: element, addEventListener() {} };
  const page = vm.createContext({
    console: { warn() {} }, fetch, Blob, AbortSignal, URL, URLSearchParams, setTimeout: () => 0, clearTimeout() {},
    location: { origin: 'http://test', search: '' },
    localStorage: {
      getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)
    },
    document, window: { addEventListener() {}, CONFIG: config }
  });
  for (const f of ['presets', 'auth', 'sync', 'spotify', 'app', 'genres', 'takeover', 'finds', 'file', 'now']) {
    vm.runInContext(readFileSync(new URL(`../public/${f}.js`, import.meta.url), 'utf8'), page);
  }
  await wait(); // let boot() finish
  const run = code => vm.runInContext(code, page);
  if (ids.length) run('lastRead = 1'); // with a genre, the real app has looked at the player by now
  // A genre's keys go to `g`, the first genre unless said.
  const set = (k, v, g = ids[0]) => store.set(at(k, g), JSON.stringify(v));
  const get = (k, g = ids[0]) => JSON.parse(store.get(at(k, g)) ?? 'null');
  if (!store.has('tokens')) set('tokens', JSON.parse(signedIn()));
  return { run, set, get, elements, store, document };
}
