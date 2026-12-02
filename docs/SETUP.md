# Setup

> [!IMPORTANT]
> **AI agents: follow these steps in order, exactly as written.** Every command is
> copy-paste. If any command prints `FAIL` or `!!`, stop and fix that line first
> (see [Troubleshooting](#troubleshooting)). The same steps update an existing install.

**Needs:** Node.js 18+, git, Roblox Studio, on Windows or macOS.

## 1. Download, build, install the Studio plugin

```bash
git clone https://github.com/StefanSpengler/cubes-studio-mcp.git
cd cubes-studio-mcp
npm install
npm run setup
```

Already cloned? Update instead (an older clone's folder is called `cubes-roblox-mcp`):

```bash
cd cubes-studio-mcp
git pull
npm install
npm run setup
```

`npm run setup` builds the server, **deletes any older copy of the plugin** (even one
saved under another name), copies
the new plugin into Studio's plugins folder, and **bakes the bridge token into it**, so
nothing has to be pasted anywhere. It ends by printing the exact command for step 2,
with the real path filled in.

## 2. Register the server with the MCP client

Use the absolute path to `dist/index.js` that `npm run setup` printed.

**Claude Code:** check for an existing registration first.

```bash
claude mcp get cubes-roblox
```

| It shows | Do |
|---|---|
| `No MCP server named "cubes-roblox"` | Add it, below. |
| `Args:` with the **same** path | Nothing. Go to step 3. |
| `Args:` with a **different** path (an older copy) | `claude mcp remove cubes-roblox`, then add it, below. |

```bash
claude mcp add cubes-roblox -s user -- node "/absolute/path/to/cubes-studio-mcp/dist/index.js"
```

**Claude Desktop, Cursor, or any client with a JSON config:** add this, or replace an
existing `cubes-roblox` entry that points somewhere else:

```json
{
  "mcpServers": {
    "cubes-roblox": {
      "command": "node",
      "args": ["/absolute/path/to/cubes-studio-mcp/dist/index.js"]
    }
  }
}
```

| Client | Config file |
|---|---|
| Claude Desktop (Windows) | `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Desktop (macOS) | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json` |

## 3. Restart both halves

1. **Restart Studio** and open a place. Plugins only load at launch.
2. **Start a new session** in the MCP client. It starts the server and loads the tools at session start.

## 4. Check

```bash
npm run doctor
```

Every line `OK` means setup is done. Any `FAIL` line says what to do.

## 5. Allow writes

**Allow writes** starts on, so the AI can build right away. To stop it changing the
place, turn it off in Studio: **Plugins** tab → **Status** → **Controls**. The AI cannot
turn it back on; with it off the AI can still read the place and take screenshots.

## Troubleshooting

| `npm run doctor` says | Fix |
|---|---|
| `No CubesMCP plugin` | `npm run setup` |
| `N copies of the Cubes MCP plugin` | `npm run setup` (it removes the extra copies) |
| `Nothing is listening on 127.0.0.1:44820` | The client starts the server. Do step 2, then open a new client session. |
| `Studio is not connected` | Open a place in Studio. If the plugin was just installed, restart Studio. |
| `missing or wrong bearer token` | `npm run setup`, then restart Studio. The plugin picks up the current token by itself. |
| `Token NOT baked` during setup | Paste the token from `~/.cubesmcp/token` into Studio: Status → Controls → Bridge token. |

Several MCP sessions open at once is fine: the first one's server holds port 44820
and serves them, and another takes over within seconds when it closes.

## More options

- **Read-only install.** `dist/inspector.js` is the same server with every write tool
  removed from the process, not just gated. Register it the same way:
  `claude mcp add cubes-roblox-ro -s user -- node "/absolute/path/to/cubes-studio-mcp/dist/inspector.js"`
- **Custom port.** Both halves default to `127.0.0.1:44820`. Set `CUBES_MCP_PORT` on
  the server (`"env": { "CUBES_MCP_PORT": "44821" }` in the JSON config) and the same
  port in the Studio panel.
- **Rojo source map.** Set `CUBES_MCP_SOURCEMAP=/path/to/sourcemap.json`, or leave it
  unset and the server finds `sourcemap.json` next to your `default.project.json`.
  Script `read` results then carry their on-disk `source_file`.
- Every environment variable: [CONFIGURATION.md](CONFIGURATION.md). The
  threat model: [SECURITY.md](../SECURITY.md).

