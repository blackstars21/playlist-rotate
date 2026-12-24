// Template for public/config.js. `node setup.mjs` writes that file for you.
// To edit by hand, copy this to public/config.js and keep the value valid JSON (double quotes, no trailing commas).
// Everything here is public: anyone who opens your app can read it. Never put a secret in it.
window.CONFIG = {
  "appName": "Playlist Rotate",
  "clientId": "YOUR_SPOTIFY_CLIENT_ID",
  "mainPlaylist": "",
  // "genreName": "My music", // optional: the name of the first genre, made from this file
  "groups": [
    {
      "label": "Pop, rap and rock",
      "artists": ["Taylor Swift", "The Weeknd", "Dua Lipa", "Billie Eilish", "Bruno Mars", "Lorde", "Gorillaz",
        "Ariana Grande", "Kendrick Lamar", "Drake", "Coldplay", "Arctic Monkeys", "Tame Impala", "Daft Punk", "Bad Bunny", "Burna Boy"]
    },
    {
      "label": "Soul, jazz and classics",
      "artists": ["Stevie Wonder", "Aretha Franklin", "Norah Jones", "Miles Davis", "Fleetwood Mac", "Bob Marley"]
    }
  ]
};
