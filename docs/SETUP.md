# Setup

You need Node.js 20 or newer, git and Roblox Studio, on Windows or macOS.

If you're an AI agent, do the steps in order. When a command prints `FAIL` or `!!`, fix that line before you go on. The fixes are under [Errors](#errors).

## The short way

For Claude Code, this one command does steps 1 and 2:

```bash
claude mcp add cubes-studio-mcp -s user -- npx -y github:StefanSpengler/cubes-studio-mcp --auto-install-plugin
```

Then start a new session in your client, wait until the server shows as connected, and restart Studio. The first start downloads and builds the server, so it can take a minute or two. If your client gives up waiting, start one more session.

For other clients, use `"command": "npx"` and `"args": ["-y", "github:StefanSpengler/cubes-studio-mcp", "--auto-install-plugin"]` in the config file from step 2.

Remove an older `cubes-studio-mcp` or `cubes-roblox` entry first, or your client gets every tool twice. If you want to change the code or use `npm run doctor`, do the steps below instead.

## 1. Download and install

```bash
git clone https://github.com/StefanSpengler/cubes-studio-mcp.git
cd cubes-studio-mcp
npm install
npm run setup
```

`npm run setup` builds the server and puts the plugin into Studio's plugins folder. It removes older copies of the plugin and writes the server's token into the new one, so there's nothing to paste. At the end it prints the command for step 2 with your real path in it.

To update, run this in the folder you cloned. Older clones are called `cubes-roblox-mcp`, that's fine.

```bash
git pull
npm install
npm run setup
```

Then go on with step 2. Your client and Studio keep the old version until you restart them in step 3.

## 2. Add it to your client

### Claude Code

Check first if it's already there. Older installs are called `cubes-roblox`, so look for both names.

```bash
claude mcp get cubes-studio-mcp
claude mcp get cubes-roblox
```

| What you see | What to do |
|---|---|
| `No MCP server named ...` for both | Add it with the command below. |
| One has the path that setup printed | Nothing. The old name works the same. |
| One has another path | That's an older copy. Run `claude mcp remove` with its name, then the command below with that same name, so the permissions you gave it still count. |

```bash
claude mcp add cubes-studio-mcp -s user -- node "/absolute/path/to/cubes-studio-mcp/dist/index.js"
```

Keep only one of the two names. With both, your client gets every tool twice.

### Claude Desktop, Cursor and other clients

Add this to the client's config file. If it already has a `cubes-roblox` entry, keep that name and only change the path.

```json
{
  "mcpServers": {
    "cubes-studio-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/cubes-studio-mcp/dist/index.js"]
    }
  }
}
```

| Client | Config file |
|---|---|
| Claude Desktop on Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Desktop on macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json` |

## 3. Restart

1. Restart Studio and open a place. Plugins only load when Studio starts.
2. Start a new session in your client. That's when it starts the server.

## 4. Check it

```bash
npm run doctor
```

If nothing says `FAIL` or `WARN`, you're done. Otherwise that line says what to do.

## 5. Choose if it may change things

The agent can change your place right away. If you only want it to look, open the **Plugins** tab in Studio, then **Status**, then **Controls**, and turn off **Allow writes**. The agent can't turn it back on. It can still read the place and take screenshots.

## Errors

| What it says | What to do |
|---|---|
| `No CubesMCP plugin` | Run `npm run setup`. |
| `N copies of the Cubes MCP plugin` | Run `npm run setup`. It removes the extra copies. |
| `Nothing is listening on 127.0.0.1:44820` | Your client starts the server, so do step 2 and open a new session. |
| `Studio is not connected` | Open a place in Studio. If you just installed the plugin, restart Studio. |
| `missing or wrong bearer token` | Run `npm run setup`, then restart Studio. |
| `Token NOT baked` | Open `~/.cubesmcp/token`, copy what's in it, and paste it in Studio under Status, Controls, Bridge token. |

You can have several sessions open at once. The first one holds the port and shares it with the others. When it closes, another one takes over within seconds.

## Other ways to run it

**Read-only.** `dist/inspector.js` is the same server without any tool that can change your place. Use it instead of the normal one. If both run at the same time, the one that started first holds the port, and when that's the read-only one, the other can't change anything either.

```bash
claude mcp add cubes-studio-mcp-ro -s user -- node "/absolute/path/to/cubes-studio-mcp/dist/inspector.js"
```

**Another port.** Set `CUBES_MCP_PORT` for the server, for example `"env": { "CUBES_MCP_PORT": "44821" }` in the config file, and the same port in the Studio panel.

**Rojo.** The server looks for `sourcemap.json` in the folder it was started in and the one above. If yours is somewhere else, set `CUBES_MCP_SOURCEMAP` to its path. Then every script the agent reads also says which file it came from.

All settings are in [CONFIGURATION.md](CONFIGURATION.md). What it protects you from, and what it doesn't, is in [SECURITY.md](../SECURITY.md).
