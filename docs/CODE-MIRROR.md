# Code mirror

Every script in the open place, as a file on disk, kept current as Studio
changes. Studio stays the only place code is written; the folder is a copy for
searching, history and backup. Nothing is ever sent from the folder back to
Studio.

It needs no plugin update and no Studio restart: the server sends the watcher to
the plugin it already has.

## Turn it on

Once per place, from an MCP client:

```
code_mirror { "action": "start", "dir": "C:/path/to/project/game" }
```

`dir` must be absolute, and either empty or already a mirror (it holds a
`.cubes-mirror` file). To adopt a folder that already has the right layout, add
an empty `.cubes-mirror` file to it first. The choice is saved in
`$CUBES_MCP_HOME/mirror.json` and picked up by every later session, so there is
nothing to run again.

| Argument | What it does |
|---|---|
| `ignore` | Dotted Studio paths to leave out, with everything under them (`["ServerStorage.Backups"]`). |
| `push` | `git push` after every commit. Off by default: it sends your code to a remote. |

`code_mirror { "action": "stop" }` stops mirroring the open place. Files and
history stay as they are.

## What you get

**Files within about a second.** A change made by the AI, by you in the script
editor, or by another plugin is on disk roughly one second later. Add, delete,
rename and move all follow.

**Layout.** `<dir>/<Service>/<same path as the Explorer>/<Name>.<kind>.luau`.

| File | Script |
|---|---|
| `Name.luau` | ModuleScript |
| `Name.local.luau` | LocalScript |
| `Name.server.luau`, `Name.client.luau`, `Name.legacy.luau` | Script, by its RunContext |
| `Name/init.<kind>.luau` | A script that holds other scripts |

These are the names Studio's own Script Sync uses. ScreenGuis, Frames and other
non-script parents become plain folders. Two scripts with the same path get
`Name~2`.

**History.** When `dir` is inside a git repository, changes are committed after
a minute without edits (five minutes at most), named after what changed:
`Update Shop/Controller/Buttons; add Shop/Controller/Tiles`. Only the mirror
folder is ever staged or committed. Without git the files are still written.

**Named saves.** `code_mirror { "action": "save", "message": "Fixed the shop
camera" }` commits now, under that name.

**Type-check.** After each commit the whole mirror is checked with `luau-lsp`,
if it is already installed, and only problems that were not there on the
previous run are reported (by `save`, `check` and `status`). A real game fails a
strict check in thousands of places nobody will fix, so the first run only
records a baseline. Nothing is downloaded: without `luau-lsp` or Roblox's type
definitions the check says so and the mirror carries on.

**Catch-up.** Opening the place, or starting a new session, resends everything
and removes files whose script is gone. Changes made while no server was running
are picked up then.

## Getting old code back

```
git log -- game/StarterGui/Shop/Controller/init.local.luau
git show <commit>:game/StarterGui/Shop/Controller/init.local.luau
```

Write the old source back with `mutate` or `script_edit`. `script_history` and
`script_restore` also keep every version the server itself wrote.

## What it does not do

- The place must be published. Unpublished places are only told apart by name,
  so one would overwrite another's files.
- Sending the watcher needs *Allow writes* on, because it goes down the same
  channel as `run_code`. The watcher itself only reads.
- With several sessions open, the one that holds the bridge port runs the
  mirror. A place opted in from another session starts within a minute.
- Two same-named folders side by side that both hold scripts share one folder on
  disk; their scripts get `~2` names.
- Only scripts. Models, UI layout, properties and terrain are not mirrored.
- Editing a mirrored file changes nothing in Studio, and the next change to that
  script overwrites it.
- Attributes and tags on scripts are not saved.

## How it works

`code_mirror start`, and every later connect, evals a watcher into the plugin
(`watcherLuau` in `src/code-mirror.ts`). It listens for `Source` changes and for
scripts being added or removed, and once a second POSTs what changed to
`/mirror` on the bridge, with the bridge token. The server writes the files. If
the server has not heard from a watcher for 45 seconds it sends a new one, which
is also a full resync.

It pushes rather than being polled because every command the server sends shows
in the Studio HUD, and a poll every few seconds would never let it rest.

The mirror only deletes `.luau` files inside a folder that holds `.cubes-mirror`.
It is not part of the read-only build.
