# Chatty

A chat site with servers, text channels, voice and video rooms, direct
messages, friends, roles and moderation. Visitors only need a browser.

## Put it online for free with Cloudflare

Uploading only the `web` folder isn't enough: accounts and messages need the
server in `worker`. Cloudflare sets that up when it reads the files from GitHub.

1. Unzip `Chatty.zip`.
2. On github.com, make a new repository. Choose **uploading an existing file**
   and drag in everything from the unzipped folder: `web`, `worker`, `dev`,
   `wrangler.jsonc` and `README.md`. `wrangler.jsonc` must be at the top level,
   not inside another folder. Choose **Commit changes**.
3. On dash.cloudflare.com, open **Workers & Pages** and choose your **chatty**
   Worker. Open **Settings > Builds**, choose **Connect** and pick the repository.
   Leave the build command empty and the deploy command as `npx wrangler deploy`.
4. Connecting doesn't publish by itself. On GitHub, edit `README.md` (any small
   change) and commit it. Cloudflare then publishes the site.
5. Open your `workers.dev` address. You should see the login page.

If your Worker isn't called `chatty`, change `name` in `wrangler.jsonc` to match.
After this, every change you commit on GitHub is published by itself.

### Limits of the free plan

Cloudflare's free plan includes 5 GB of storage in total and daily limits on
use. Chatty keeps everything in one database, which can hold up to 1 GB on the
free plan. That is a lot of text messages. If a daily limit is reached, Chatty
stops working until 00:00 UTC. Calls go directly between people's browsers, so
they don't use storage. On some networks calls need a TURN server to connect;
add one to the `ice` list in `worker/chat.js`.

## Try it on this computer

```
node dev/preview.mjs
```

Then open http://localhost:8080. Everything is erased when it stops.

With the preview running, `node dev/check.mjs` tests it with made-up users.

## What each part does

| Folder | Job |
| --- | --- |
| `web` | What people see: HTML, CSS and JavaScript |
| `worker` | The server on Cloudflare: accounts, database, permissions, live messages |
| `dev` | Preview and tests for your own computer |

## The Rust and C++ version

The project folder also has an earlier server in Rust (`src`) with a C++ spam
filter (`cpp`). It needs a host that runs a `Dockerfile`, with a persistent disk
at `/data` to keep accounts and messages. It has never been compiled or tested,
and Cloudflare doesn't use it.
