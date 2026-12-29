# Digest — Chrome extension (MV3)

Side-panel reader for your personal Digest. Plain ES modules, no build step, no remote code.
See the [Digest README](../README.md) for installation, Telegram setup, and X API setup.

```
digest-extension/
  manifest.json          MV3, strict CSP, side panel
  background.js          service worker: badge poll (5 min), stale-edition refresh, reads sync, Collect jobs
  collect.js             Personal Collect (X / Reddit), job state persisted in storage.local
  content/readers.js     read-only page readers, injected with chrome.scripting (func) only
  lib/crypto.js          PBKDF2-SHA256 600k → AES-256-GCM envelope (AAD = repo path)
  lib/github.js          Contents API: raw GET + ETag cache, PUT with sha (+1 retry), list, delete
  lib/canon.js           canonical URL + item id (mirrors engine/digest_engine/canon.py)
  lib/store.js           pairing, unlock/lock, wrapped token, encrypted doc read/write
  lib/config.js          GitHub App client ID + slug, repo names, AI provider labels
  lib/setup.js           "Connect to GitHub": Device Flow + idempotent provisioning steps
  lib/vendor/            tweetnacl (public domain) + sealed box/BLAKE2b, for Actions secrets
  engine-bundle.js       GENERATED engine + state-template files
  ui/connect.js          setup screens (device code, passphrase, progress checklist)
  lib/state.js           read-state union + badge rule
  sidepanel.html/.css/.js  UI: Setup, Locked, Home, Group, Saved, Settings, Follow sheet, group sheet
  ui/dom.js ui/follow.js ui/settings.js
  tests/test.html        crypto + canon tests (browser); tests/run-node.mjs (Node)
```

## Load unpacked
1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → pick this `digest-extension/` folder.
2. Pin the Digest icon. Clicking it opens the side panel.

### Stable extension ID (optional)
JSON has no comments, so the manifest carries a `_key_note` field instead. To pin the ID (useful when
several machines should share one ID), pack the extension once (`chrome://extensions` → Pack extension),
take the public key of the generated `.pem`
(`openssl rsa -in key.pem -pubout -outform DER | openssl base64 -A`) and add it as `"key": "<base64>"`
at the top level of `manifest.json`. Never commit the `.pem`.

## Create the GitHub App (once)
The extension signs in through **your own GitHub App**, so its token can only reach the two repos you install it on.
github.com → Settings → Developer settings → **GitHub Apps** → **New GitHub App**:

| Field | Value |
|---|---|
| GitHub App name | anything unique, e.g. `digest-<yourname>` |
| Homepage URL | any URL, e.g. `https://github.com/<you>` |
| Callback URL | any URL, e.g. `https://github.com` (unused) |
| Expire user authorization tokens | **unticked** (no refresh, so no client secret is needed) |
| Request user authorization (OAuth) during installation | unticked |
| Enable Device Flow | **ticked** |
| Webhook → Active | **unticked** |
| Repository permissions | **Contents: Read and write**, **Secrets: Read and write**, **Variables: Read and write**, **Actions: Read and write**, **Workflows: Read and write**, Metadata: Read-only (automatic). Everything else: No access (Administration not needed). |
| Organization / Account permissions | none |
| Where can this GitHub App be installed? | **Only on this account** |

Click **Create GitHub App**. On the app page copy the **Client ID** (starts with `Iv`) into `GITHUB_APP_CLIENT_ID` and the
slug (the last part of `https://github.com/apps/<slug>`) into `GITHUB_APP_SLUG` in `lib/config.js`.
Don't generate a client secret or private key; the extension never uses them.

## Setup: Connect to GitHub (default)
1. Click **Connect to GitHub**. The panel shows a code; click **Copy**, then **Open GitHub**
   (github.com/login/device), paste it and authorize the app.
2. **Repos.** GitHub Apps can't create personal repos, so the panel gives you two buttons that open
   `github.com/new` prefilled with `digest-engine` / `digest-state`, Private. Create both (empty is fine).
   Then **Install Digest app on these 2 repos** → choose **Only select repositories** → pick exactly those two.
   **Check** verifies (`GET /user/installations`, `…/{id}/repositories`) that the app reaches exactly those two private
   repos; installed on all repos or on extra repos is an error with a **Re-check** button.
3. Pick a passphrase of at least 12 characters. Keep it somewhere safe so you can reconnect on another device.
4. A checklist runs what `engine/bootstrap/bootstrap.ps1` does. Each step shows ✓/✗ with **Retry**, and every
   step is safe to re-run:
   - re-check the two repos;
   - upload the bundled engine as one tree + one commit (Git Data API; an empty repo first gets `README.md` via the
     Contents API; no commit if nothing changed);
   - init `digest-state`: `kdf.json` (random salt) + `meta/check.enc` (only if missing; an existing one must
     match your passphrase), `settings.json.enc`, `README.md`, `.github/workflows/relay.yml`;
   - Actions secrets (libsodium sealed box to the repo public key): `STATE_TOKEN`, `DIGEST_PASSPHRASE`,
     on the engine and `ENGINE_DISPATCH_TOKEN` on the state repo;
   - variables: `STATE_REPO` and `TZ` on the engine, and `ENGINE_REPO` on the state repo;
   - start the first edition using `workflow_dispatch` of `digest.yml`.

For Telegram pairing, see [optional Telegram setup](../README.md#get-started).

**About the token.** One user-to-server token is used by the extension and stored as `STATE_TOKEN` and
`ENGINE_DISPATCH_TOKEN`. It only reaches the repos the app is installed on (these two), limited to the permissions above.
Remaining risk, honestly: it **doesn't expire** (expiry is off so no client secret is needed). Anyone who gets it can push
code and workflows to these two repos, dispatch runs, overwrite secrets and variables and list secret *names* (not
values). Your data stays encrypted with your passphrase. If you think it leaked, revoke it at
https://github.com/settings/apps/authorizations and use **Reconnect**.

Settings → **Reconnect** signs in again and updates both token secrets. **Disconnect GitHub** deletes the token from this
device (repos and data stay; revoke at github.com/settings/apps/authorizations for a full cut-off). After disconnecting, the
panel shows setup again; running it again is safe (same passphrase).

### Updating the bundled engine
The bundle contains `digest_engine/`, its GitHub workflow, and the state template. When installing a new release, use **Settings → Update engine** if your engine repository has not already been updated.

## Advanced: I already have repos (pairing)
1. Run the engine bootstrap; it prints a **pairing code** (base64url of `{"owner","repo","engine"}`).
2. Create a **fine-grained token** (Settings → Developer settings → Fine-grained tokens): repository access =
   only `digest-state`, permission **Contents: Read and write**, expiry 30 days. One token per device.
3. In the panel paste the code and token, enter your passphrase (the same one the engine uses).
   The extension reads `kdf.json`, derives the key (takes ~1 s), and checks `meta/check.enc`.
   If the repo has no `kdf.json` yet it offers to create `kdf.json` + `meta/check.enc` with a new passphrase.

Where secrets live: the token is stored in `chrome.storage.local` **encrypted with your derived key**;
the derived key is only in `chrome.storage.session` (cleared when the browser closes, or by **Lock now**).
No session key → the panel shows **Locked** and the badge is blank.

## Permissions
| Permission | Why |
|---|---|
| `sidePanel` | the UI |
| `storage` | config, wrapped token, ETag cache, read state; session storage for the derived key |
| `alarms` | 5-minute badge poll, debounced read-state upload |
| `tabs`, `activeTab` | prefill Follow with the current tab; open items; Collect's background tab |
| `tabGroups` | keep the Collect tab in a collapsed "Digest" group |
| `scripting` | inject the read-only reader into Reddit tabs (Collect only) |
| `https://api.github.com/*` | your state repo; setup checks repos, uploads the engine, sets secrets/variables |
| `https://github.com/*` | GitHub App Device Flow (`/login/device/code`, `/login/oauth/access_token`) |
| `https://www.youtube.com/*` | resolve channel IDs and preview `UULF` feeds when following |
| optional `https://x.com/*`, `https://www.reddit.com/*` | requested only when you switch that platform to **Collect** |
| optional `https://*/*` | requested **per site** (that origin only) when you preview a site to follow |

No `cookies`, no `<all_urls>`, no remote code. CSP: `script-src 'self'; object-src 'none'`.

## Collect (X / Reddit) — read this first
**Collect is the default mode** for Reddit (settings that still have the untouched `links` default with no
acknowledgement count as Collect). It never runs until you accept the risk once: tick it in setup's
"Reddit Collect" row, or in the sheet shown the first time you follow a Reddit source
(or Settings → Review). The sheet says it plainly: **against Reddit's Responsible Builder Policy (approval required). Possible account suspension.** Accepting records `collectAck` and
requests the host permission in the same click; declining falls back to **Links only** for that platform (remembered on
this device). Settings keeps the Links/Collect switch.

Collect runs only when the platform is in Collect mode **and** acknowledged **and** the host permission is granted
**and** it isn't paused. Triggers:
- **Settings → Refresh Reddit** (at most once an hour);
- **when the browser opens** (`runtime.onStartup` → `chrome.alarms`, ~1 min later), on by default
  (Settings → "Collect when the browser opens");
- once a day on the first window focus after the Browser Collect time if the browser stays open, and on panel open.
  Automatic runs need 6 h since the last run. No toasts: Today and Settings show "Collected N posts at HH:MM".

Each run:
- opens only URLs built from your source list (`https://www.reddit.com/r/<sub>/new/`),
  host-checked against an allow-list; one inactive tab, in a collapsed "Digest" group, `autoDiscardable:false`, 20 s timeout;
- for Reddit first tries `/new.json` with your session (no tab), falling back to the page;
- only reads (`shreddit-post`); never clicks, posts, or opens DMs/notifications/search;
- pauses a platform for 24 h on a login wall, challenge or rate limit, and says so;
- uploads `captured/<deviceId>/<ts>.json.enc` and then writes `refresh-request.json` (`reason:"collect"`).
A restarted service worker closes the orphan tab and resumes the job.

## Tests
- Node: `node tests/run-node.mjs` (uses `../CONTRACT-TEST-VECTOR.json` when present, else `tests/vector.json`).
- Browser: after loading the extension open `chrome-extension://<id>/tests/test.html`
  (ES modules don't load from `file://`). To use the engine vector there, copy it into `tests/`.

## Troubleshooting
- **"Wrong passphrase"** — must match the passphrase used to create `kdf.json`.
- **401/403 from GitHub** — token expired or lacks Contents: read/write on `digest-state`. Settings warns when < 7 days remain
  (from GitHub's `github-authentication-token-expiration` header). Use **Reset this device** on the lock screen and pair again.
- **Badge stays empty** — locked (unlock in the panel) or no `meta/latest.json.enc` yet.
- **No edition today** — opening the panel requests a refresh at most once an hour; ↻ on Home forces one.
- Service worker logs: `chrome://extensions` → Digest → *service worker*.

## Time window
Settings → **Include items from last** 1 · 3 · 7 · 14 · 30 days (default 7, `lookbackDays` in Settings). A source's
⋯ → **Time window** overrides it (Default / 1 / 3 / 7 / 14 / 30). The engine drops older items (by `publishedAt`, or first-seen
time when unknown); Collect skips older Reddit posts when their time is visible.
After an engine change, use **Settings → Update engine** (re-runs only the "Upload the engine code" step).

## Full page
**Full page ↗** in the side panel header opens `app.html` in a tab (an open Digest tab is reused). The toolbar icon still opens the side panel.
Tiles/List toggle (remembered), search, left rail (All / Unread / Saved, groups, status), routes `#group/<id>`, `#source/<id>`,
`#unread`, `#saved`, `#search/<q>`, `#settings` (back/forward work). Keys: `/` search, `j`/`k` move, `o` open, `m` mark read, `Esc`.
Both pages share `ui/core.js` (state, writes, sheets) and keep read state in sync live through `chrome.storage`.
Locked: unlock on the page (same session key). First-time setup runs in the side panel.

Item times: every item shows a muted relative time ("now", "5m", "2h", "Yesterday", "Mon", "12 Dec"; exact local time on hover),
using `publishedAt`, else the engine's first-seen `seenAt` (shown as "seen …"). Sources and groups show their newest item
("latest 2h ago", or "all read ✓ · 2h"). Times refresh every minute.
