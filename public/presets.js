// Your own settings are in config.js, which `node setup.mjs` writes. Without them nothing signs in.
const CONFIG = window.CONFIG || {};
const APP_NAME = CONFIG.appName || 'Playlist Rotate';
const CLIENT_ID = CONFIG.clientId || ''; // public ID, not a secret
const CONFIGURED = /^[0-9a-f]{32}$/i.test(CLIENT_ID);

// The one built-in genre, made from config.js. Its id is fixed: the worker moves what you saved before
// there were genres into it. The first artist group counts double.
const FIRST = 'first';

// Cut to what the worker accepts, so a long entry in config.js cannot stop the move.
const cut = (v, max) => String(v ?? '').slice(0, max);
const PRESETS = {
  [FIRST]: {
    name: cut(CONFIG.genreName, 40).trim() || 'My music', main: cut(CONFIG.mainPlaylist, 200), words: [],
    groups: [0, 1].map(i => ({
      label: cut(CONFIG.groups?.[i]?.label, 40),
      artists: [...(CONFIG.groups?.[i]?.artists || [])].slice(0, 200).map(a => cut(a, 60))
    }))
  }
};
