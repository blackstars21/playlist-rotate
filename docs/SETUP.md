# Setting up and looking after Playlist Rotate

[Back to the README](../README.md)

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

## Delete everything

Use the names from your `wrangler.jsonc`:

    npx wrangler delete
    npx wrangler d1 delete <database name>

Then delete your app at developer.spotify.com/dashboard, remove it at
[spotify.com/account/apps](https://www.spotify.com/account/apps/), clear the site's data in your browser,
and delete the "... finds" playlist in Spotify. Songs you filed stay in your playlists.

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
