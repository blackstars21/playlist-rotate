<div align="center">

# Playlist Rotate

**Bored of a playlist? Switch in one tap. Then find new songs and file them where they belong.**

A small web app for your own Spotify, on your phone and computer.

[Set it up](#set-it-up) · [How it works](#how-it-works) · [Under the hood](#under-the-hood) · [Where your data is](#where-your-data-is) · [Common problems](docs/SETUP.md#common-problems)

<img src="screenshots/desktop-now.png" width="820" alt="Now screen on a computer: large cover, song controls and a Bored, switch button">

</div>

## What it does

- **Now:** Play, pause and skip. **Bored, switch** moves you to another of your playlists. The one you left rests for two weeks; **Playlists** lets you play any of them or wake a resting one.
- **Finds:** 10 new songs from artists close to the ones you pick. Keep or Skip. You can add 10 more when all are checked, or after a week; songs you have not checked stay.
- **Sort:** File each song you kept into one of your playlists with one tap, or remove it. A filed song leaves Liked Songs, and Undo puts it back.
- **Genres:** Keep each kind of music apart, with its own playlists, artists, history and finds. One tap switches: the button at the top (in the sidebar on a computer). Add a genre there, or edit its name, main playlist, suggested artists and words to avoid in song titles.
- **Download my data:** In the genre list. Saves what the app remembers as a file, without your sign-in.

Your phone and computer share one memory, so you can stop on one and carry on with the other. Keeps made offline are sent when you are back online.

## On your phone

<p align="center"><img src="screenshots/phone.png" width="820" alt="Now, Finds and Sort screens on a phone"></p>

## On your computer

<p align="center">
  <img src="screenshots/desktop-finds.png" width="49%" alt="Finds on a computer: a new song with Skip and Keep, and the list of 10 songs">
  <img src="screenshots/desktop-sort.png" width="49%" alt="Sort on a computer: a kept song next to a list of playlists to add it to">
</p>

<sub>The songs, artists and covers in these pictures are made up.</sub>

## How it works

1. Your browser signs in to Spotify, plays music and files songs there directly.
2. Your own Cloudflare Worker keeps your picks and history, so your devices match.
3. The Worker looks up similar artists and their songs on Deezer.

Everything runs in your own free Cloudflare account. It is plain HTML, CSS and JavaScript, with no build step and nothing to install but Node.js.

## Under the hood

```mermaid
flowchart LR
    B["Browser<br>(phone or computer)"]
    W["Your Cloudflare Worker"]
    S["Spotify"]
    D[("D1 database")]
    Z["Deezer"]
    B -- "sign in, play, search, file" --> S
    B -- "sync, song lookups" --> W
    W -- "whose sign-in is this?" --> S
    W -- "picks and history" --> D
    W -- "similar artists, top songs" --> Z
```

- **Keep and Skip do not wait for the network.** The screen changes at once. Likes go into a queue saved in the browser, so a Keep made offline survives closing the app and is sent later.
- **Two devices, one memory.** Each synced item carries a timestamp and the newest wins. Keeps, filing records and checked songs are merged entry by entry instead, so an older copy from one device does not erase what the other added.
- **No client secret.** The browser signs in with PKCE. The Worker accepts a sync only when Spotify says the token is yours, then remembers a hash of it for an hour to save requests.
- **Careful with Spotify's rate limit.** The Now screen does not poll on a loop. When Spotify names a wait longer than 30 seconds, the app remembers it and holds back that kind of request until it is over.

The app has no framework and no build step: `public/` is served as it is. The [tests](test) run the browser scripts, the Worker and the setup script against stand-ins.

## Where your data is

- In your browser: your sign-in and what the app remembers.
- In your own Cloudflare database: your genres, and each one's picked playlists, artists and Keep / Skip history, so your devices match.
  If you updated from a version without genres, what you had then is still there too, with a backup copy.
- **Download my data** (in the genre list) saves it as a file. There is no button to load it back.
- Spotify sign-in happens between your browser and Spotify. Your server only checks that a sync request is from you.
- Only artist names are sent to Deezer, which finds the new songs.

Anyone who knows your address can see what is in `public/config.js`: the app name, main playlist name, suggested artists and Client ID.
None of these is a secret, and they give no access to your account or your data.

## Set it up

You need [Node.js](https://nodejs.org) 22.19 or newer, [Git](https://git-scm.com), a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and Spotify **Premium**.

    git clone https://github.com/blackstars21/playlist-rotate.git
    cd playlist-rotate
    node setup.mjs

The setup asks its questions, publishes the app to your Cloudflare account and walks you through the Spotify side.

The **[setup guide](docs/SETUP.md)** has every step, adding it to your phone, [updating](docs/SETUP.md#update),
[changing the suggested artists](docs/SETUP.md#change-the-suggested-artists), [deleting everything](docs/SETUP.md#delete-everything)
and [common problems](docs/SETUP.md#common-problems).

Each copy syncs for one person. A friend who wants to use it should set up their own copy with their own accounts.

## Tests

    node --test

They use stand-ins and never contact Cloudflare, Spotify or Deezer.
