# Reference

## The five tools at the start

| Tool | What it does |
|---|---|
| `search_tools` | Finds specialist tools by plain-language intent and unlocks them into the tool list. |
| `read` | Reads by ref, path or selector query, with snapshots so an unchanged re-read costs almost nothing. |
| `screenshot` | Returns a PNG of the 3D viewport, the Studio window or the screen, inline, so the model sees its work. |
| `mutate` | Writes an ordered batch of `create` / `set` / `delete` ops as one undo step, with a diff back. |
| `run_code` | Runs Luau in the plugin with a `__MCP` helper table, for anything the other four don't cover. |

## What's inside

| Area | What you get |
|---|---|
| **Build and script** | Atomic mutate batches, `script_edit` find/replace patches, Selene lint on every script write, `parts_grid`, `material_paint`, terrain, lighting, effects |
| **Meshes and assets** | `mesh_export` bakes a model to `.obj` / `.glb` with colours, `mesh_import` loads one back as a MeshPart; Creator Store search, insert and upload |
| **Playtest** | Start, stop and inspect playtests, drive the character, watch events, tail logs, run TestEZ, read and change the live values your scripts hold (`tune`, `client_eval`) |
| **Speed** | `profile_scripts` ranks functions by CPU time, `profile_frames` shows where the slowest frames went, `perf_stats` for memory and totals |
| **Studio** | `studio_open`, `studio_close`, `network_simulate` for bad internet, `device_simulate` and `device_screenshots` for other screens |
| **Money** | `monetization_list` and `monetization_save` for game passes and developer products |
| **See** | Screenshots of the Studio window itself, `video_record` to MP4 (Windows, needs FFmpeg), viewport-grounded reads with 2D bounding boxes, debug highlights and labels |
| **Remember** | A per-place profile of style and decisions, tool-call history, macros, snapshots and diffs; `code_mirror` keeps every script as a file with git history ([CODE-MIRROR.md](CODE-MIRROR.md)) |
| **Stay out of your way** | The activity bar says what it's doing in one word; camera, selection and camera-speed changes it made are put back when it's done |
| **Safety** | Allow writes toggle, confirmation for destructive batches, a bearer token on the bridge, a read-only build |

## The nine resources

| Resource | What's inside |
|---|---|
| `studio://overview` | PlaceId, place name, service child counts, current selection, recent error count. Read first to orient. |
| `studio://tools/catalog` | Full specialist tool index by category. One read and the model knows everything available. |
| `studio://project/profile` | Per-place memory: genre, style decisions, naming conventions, decisions log, known issues, prior-session summaries. |
| `studio://session/history` | Tool-call history for this session. |
| `studio://session/macros` | Saved macros, replayable. |
| `studio://session/snapshots` | DataModel snapshots captured this session. |
| `studio://selection` | What's selected in Studio right now. |
| `studio://errors/recent` | Recent script errors and playtest output, from the plugin's ring buffer. |
| `cubes://schema/result` | The fields the server can add to any tool result, like `error` and `hint`. |

Specialists like `instance_duplicate`, `script_edit`, `snapshot`, `diff`, `test_run` and
`tune` are also unlocked automatically when context implies they're next: touching a
Part unlocks `instance_duplicate`, starting a playtest unlocks `tune`.

## The Studio panel, writes and the token

The **Studio status panel** (the toolbar button) shows connection state, the host it's
polling, commands handled, recent activity, the **Allow writes** and **Activity bar**
toggles, the bridge token, and pause / connect / disconnect.

The **activity bar** sits at the top centre of the viewport and says what the AI is
doing in one word (`Scripting`, `Building`, `Thinking`, `Idle`) and on what, with an
edge glow while it is active. **Your view is put back** when the AI finishes: any
camera move, field of view, camera type, selection or camera-speed change it made
returns to how it was, unless you changed it yourself since.

**Writes are gated.** *Allow writes* in the Studio panel starts on; turn it off and
the agent is read-only. The plugin reports that toggle on every poll, and a poll that
omits it counts as off. Destructive batches (deleting instances, overwriting script
source) additionally need an explicit `confirm: true`. When your MCP client supports
elicitation the server asks you directly; otherwise `mutate` returns a
`needs_confirmation` error carrying the exact retry payload.

**The bridge requires a token.** It is created on first run and saved to
`~/.cubesmcp/token` (mode 0600), and `npm run setup` bakes it into the installed
plugin, so there is nothing to paste. `CUBES_MCP_TOKEN` overrides it and is never
written to disk. Every route also refuses requests that carry an `Origin` header,
that address a non-loopback `Host`, or that aren't `application/json`, which is what
stops a web page or another local process from driving your Studio.

## Testing

```bash
npm test             # build + unit tests, no Studio needed
npm run ci           # exactly what CI runs
npm run test:e2e     # scripted end-to-end suite, run with Studio open
npm run test:repl    # interactive prompt for poking individual calls
```

The end-to-end harness spawns the server (so the Studio plugin connects to it),
completes the MCP handshake, then walks reads, writes, inline lint, search, resources
and viewport grounding, printing PASS / FAIL while the place changes in Studio.

## Project layout

```
src/                    the MCP server (TypeScript / Node)
  index.ts              entry: stdio transport, HTTP bridge, setup and doctor
  bridge.ts             HTTP long-poll bridge to the Studio plugin
  protocol.ts           wire-protocol version (server <-> plugin handshake)
  transport.ts          the StudioTransport seam every tool depends on
  server.ts             MCP server, core tool handlers, resource handlers
  tools/                one file per category, assembled by tools/index.ts
  registry.ts           specialist tool registry + BM25 search
  vision.ts             screenshot + viewport-capture tools
  mesh.ts               OBJ and GLB reading and writing
  activity.ts           the one-word activity label for each tool
  session.ts            visible tool set (grow-only), sticky context, place cache
  memory.ts             tool-call history log + macro + snapshot store
  profile.ts            per-place persistent profile (~/.cubesmcp/profiles/)
  lint.ts               Selene lint of script writes
  safety.ts             destructiveness classification
  suggest.ts            suggested-next-call ranker
  sourcemap.ts          Rojo source-map lookup

plugin/                 the Studio plugin (Luau)
  src/                  plugin source; init.server.luau is the entry script
  plugin.project.json   Rojo project for the model
  CubesMCP.rbxmx        the built model `npm run setup` installs

test/                   unit tests + end-to-end harness
docs/DESIGN.md          the design doc this is built to
```

After editing `plugin/src`, rebuild the model:
`rojo build plugin/plugin.project.json -o plugin/CubesMCP.rbxmx`. A unit test fails if
the model and the source drift apart.

