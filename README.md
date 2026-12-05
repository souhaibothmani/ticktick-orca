# TickTick for Orca

TickTick in Orca's right sidebar, drawn to look like TickTick. Three screens, one at a time,
with a `←` back button:

1. **Lists**: your projects with their open count (and overdue in red). Connected / Disconnect
   stays at the bottom.
2. **Tasks**: the most recent on top: what was last created, edited or reopened (TickTick's
   `modifiedTime`, here or in any other app). An empty square per task, coloured by priority; it asks "Complete …?" first. Press
   a title to open the task. Type in "Add task" and press Enter. **› Completed** is closed; open
   it for the last 30 days, and press a ticked square to untick.
3. **Task**: a bar with the square, the due date (opens the date picker) and the priority flag;
   then the title and the description, with no boxes: you just type. It saves by itself 2.5 s
   after you stop (Enter in the title, a picked date or priority, and Back save at once). Only
   the fields you touched are sent, so a change made elsewhere meanwhile is kept. Closing the
   panel within 2.5 s of the last key loses that last bit of typing.

Before those, **Connect TickTick** signs in with your own TickTick app (steps below), or takes an
access token you already have. The token is checked with TickTick, then kept in the OS keychain
(plugin storage when the machine has no keychain).

## Accents by holding a vowel

In every text box of the panel, hold a, e, i, o or u for a moment: the letter becomes à, è, ì, ò
or ù (Italian accents), and no "eeee" comes out. Hold e longer and è becomes é (perché). Capitals
work the same (È). A short press types the plain letter; Cmd+Z (Ctrl+Z on Linux) undoes one accent at a time.

On a Mac, holding a key opens macOS's own accent menu by default instead of repeating it. For the
plugin's direct accents, turn that off once and restart Orca:

```sh
defaults write -g ApplePressAndHoldEnabled -bool false
```

(`-bool true` brings the menu back.)

## How it works

- `panel/index.html`, `panel/app.js`, `panel/style.css`: the screens, plain DOM in Orca's sandboxed
  frame, coloured from the `--orca-*` theme variables. The frame has no network; it asks the worker.
- `panel/logic.js`: dates, ordering and what the task page sends; tested in Node (`src/logic.test.ts`).
- `src/worker.ts`: the only part that calls `https://api.ticktick.com/open/v1`. It runs on the
  machine where the Orca app runs (your desktop), not on an SSH host.
- `src/protocol.ts`: the request and event types both sides share.

TickTick allows **100 calls a minute**. A full load costs one call per list, plus one for the
projects; a tick, add, edit, reopen or delete costs one call and updates the lists in place.
Opening Completed costs one call.

## What is kept between starts

The lists and open tasks are kept in the plugin's storage and updated after every change. The
panel shows that copy at once, also right after Orca starts. When the copy is older than 30 s, the
worker reloads from TickTick in the background and the panel takes the new lists when they land.
While the panel is shown, it asks every minute. Background reloads start at most once every 55 s,
for all panels together; after a failure the next one waits 1, then 2, then 5 minutes.
A change made while a reload is on its way is kept. Disconnect deletes the copy.

## Update (keeps your token)

Orca has no Update button for a plugin installed from a Git URL. Do **not** use Remove: it deletes
the plugin's data folder (token and kept lists). In a terminal on the machine that runs Orca:

```sh
orca plugin update souhaibothmani.ticktick-orca
```

If it asks for approval, run it again with `--approve ap1-…` and the code it prints. If it says the
plugin is pinned to a commit, install it once from the branch, then `update` works from then on:

```sh
orca plugin install souhaibothmani/ticktick-orca --ref main
```

Then close and open the panel. The plugin page shows the new version.

## Sign in (once)

1. Open https://developer.ticktick.com/manage and sign in. Click **+ App Name**, name it "Orca".
2. Open the app → **Edit**. OAuth redirect URL, exactly: `http://localhost:47914/`. Save.
3. In the panel: paste the **Client ID** and **Client Secret**, then **Sign in with TickTick**. The
   browser opens TickTick's consent page; allow access. It comes back to the plugin, which listens
   on port 47914 for 10 minutes. If the browser shows "can't connect" (or the port is in use),
   copy the whole address from the browser bar into the panel and press **Finish**.

The app stays saved (ID in the plugin's storage, secret in the keychain): when TickTick ends the
token (after about 180 days, or when you revoke it), **Sign in with TickTick** is one click.
**Forget the app** removes it.

**Or paste an access token**: if you already use the TickTick MCP, its `TICKTICK_ACCESS_TOKEN`
in `.env` works too.

## Develop

```sh
orca plugin test .         # panel + worker tests, fake TickTick
orca plugin check .        # renders the Connect screen
orca plugin validate .
orca plugin dev watch .    # load into Orca, reload on save
```
