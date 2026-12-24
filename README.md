<div align="center">

# Playlist Rotate

**Bored of a playlist? Switch in one tap. Then find new songs and file them where they belong.**

A small web app for your own Spotify, on your phone and computer.

[Set it up](#set-it-up) · [How it works](#how-it-works) · [Where your data is](#where-your-data-is) · [Common problems](#common-problems)

<img src="screenshots/desktop-now.png" width="820" alt="Now screen on a computer: large cover, song controls and a Bored, switch button">

</div>

## What it does

- **Now:** Play, pause and skip. **Bored, switch** moves you to another of your playlists. The one you left rests for two weeks; **Playlists** lets you play any of them or wake a resting one.
- **Finds:** 10 new songs from artists close to the ones you pick. Keep or Skip. You can add 10 more when all are checked, or after a week; songs you have not checked stay.
- **Sort:** File each song you kept into one of your playlists with one tap, or remove it.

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

## What you need

- [Node.js](https://nodejs.org) 22.19 or newer (the "LTS" download).
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account.
- Spotify **Premium**.
- [Git](https://git-scm.com), to copy the project and get updates.

## Set it up

1. Copy the project and go into its folder.

       git clone https://github.com/blackstars21/playlist-rotate.git
       cd playlist-rotate

2. Run the setup and answer its questions.

       node setup.mjs

3. A browser opens for Cloudflare. Sign in and allow access.
4. Check the account it shows, then choose an app name, a Worker name (part of your web address) and, if you like, a main playlist.
5. It publishes the app and shows your address.
6. Follow its Spotify steps at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard):
   create an app, add your address **with the `/` at the end** as the Redirect URI, and copy the **Client ID**.
   Never copy the client secret: this app does not use it.
7. Paste the Client ID, then the link to your Spotify profile.
8. Open your address and tap **Connect Spotify**.

You can run `node setup.mjs` again at any time. It carries on where it stopped, and asks before changing anything.

## Add it to your phone

Open your address in the phone's browser and connect Spotify there too. To get an icon:
on iPhone use Safari, Share, **Add to Home Screen**; on Android use Chrome, menu, **Add to Home screen**.
To play music, have the Spotify app open on a device.

## Update

    git pull
    npm run deploy

Your settings are in two files that git ignores, `public/config.js` and `wrangler.jsonc`, so updating never touches them.
Keep a copy of them if you move to another computer.

## Change the suggested artists

Edit the `groups` in `public/config.js`, then `npm run deploy`. The first group counts double when finding songs.
You can also type any artist in the app.

## Where your data is

- In your browser: your sign-in and what the app remembers.
- In your own Cloudflare database: your picked playlists, artists and Keep / Skip history, so your devices match.
- Spotify sign-in happens between your browser and Spotify. Your server only checks that a sync request is from you.
- Only artist names are sent to Deezer, which finds the new songs.

Anyone who knows your address can see the app name, main playlist name, suggested artists and Client ID.
None of these is a secret, and they give no access to your account or your data.

## Delete everything

Use the names from your `wrangler.jsonc`:

    npx wrangler delete
    npx wrangler d1 delete <database name>

Then delete your app at developer.spotify.com/dashboard, remove it at
[spotify.com/account/apps](https://www.spotify.com/account/apps/), clear the site's data in your browser,
and delete the "... finds" playlist in Spotify. Songs you filed stay in your playlists.

## Tests

    node --test

They use stand-ins and never contact Cloudflare, Spotify or Deezer.

## Common problems

| What you see | What to do |
|---|---|
| "Finish setup" page | Run `node setup.mjs`, or `npm run deploy` if it already finished. |
| "INVALID_CLIENT: Invalid redirect URI" | In the Spotify dashboard, the Redirect URI must be your address exactly, ending in `/`. |
| Spotify refuses sign-in or everything says error 403 | Add yourself under User Management. The app owner needs Premium. |
| Phone and computer do not match | The saved Spotify user ID is wrong. Run setup again, answer n to "Keep these?" and paste your profile link. |
| "Open Spotify first" | Open the Spotify app and play anything for a moment. |
| "Spotify asked to slow down" | Wait the time it names. |
| Windows says "running scripts is disabled" for `npm` or `npx` | Use Command Prompt instead of PowerShell. |
| Setup cannot start Wrangler | Check your internet, then `npx wrangler --version`. |

Each copy syncs for one person. A friend who wants to use it should set up their own copy with their own accounts.
