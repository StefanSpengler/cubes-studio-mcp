<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/banner-dark.svg">
    <img src="docs/img/banner-light.svg" alt="cubes-studio-mcp" width="100%">
  </picture>
</h1>

cubes-studio-mcp lets AI agents work inside Roblox Studio on their own. They can read your place, build, write scripts, playtest and look at what they made. It's an [MCP](https://modelcontextprotocol.io) server, so it works with Claude, Cursor and other MCP clients.

With it, an agent can:

- build parts, models, terrain and lighting, where a whole batch of changes is one undo step
- edit your scripts, keep the old versions, and lint what it wrote if you have Selene
- start a playtest, move the character, read the logs and change values while the game runs
- take screenshots, so it sees what it built
- find the slow code: which functions and which frames cost the most time
- test on fake bad internet and other screen sizes, and record a short video (Windows only)
- open Studio, and close it after asking you
- list your game passes and developer products, and change them after asking you
- save a model as `.obj` or `.glb`, and load one back in

When it's done, your camera and selection go back to where you had them.

## Quick start

You need Node.js 20 or newer, git and Roblox Studio, on Windows or macOS. If you already have it, also under its old name `cubes-roblox`, use the update steps in [docs/SETUP.md](docs/SETUP.md).

```bash
git clone https://github.com/StefanSpengler/cubes-studio-mcp.git
cd cubes-studio-mcp
npm install
npm run setup
```

`npm run setup` installs the Studio plugin and prints the command that adds the server to your client. For Claude Code it looks like this:

```bash
claude mcp add cubes-studio-mcp -s user -- node "/absolute/path/to/cubes-studio-mcp/dist/index.js"
```

Then restart Studio, open a place, start a new session in your client, and check it:

```bash
npm run doctor
```

Other clients and errors are in [docs/SETUP.md](docs/SETUP.md) too. If you're an AI agent setting this up, follow that file from top to bottom.

For Claude Code there's also a one-command way that needs no download step:

```bash
claude mcp add cubes-studio-mcp -s user -- npx -y github:StefanSpengler/cubes-studio-mcp --auto-install-plugin
```

You can work on two games at once: open both in Studio and tell each chat which window is its own.

## A real run

In August 2026 I asked Claude to design a hypercar from real references, step by step, with parts that don't overlap or flicker. It took 35 minutes and 33 tool calls.

1. It read the place and measured the character standing there, so the seats and the steering wheel would fit it.
2. It looked up real cars and used the Koenigsegg Jesko for the size.
3. It built the car in ten sections: frame, suspension, wheels, sides, top, windows, engine, interior, wing and details. The finished model has 1,696 objects in it.
4. Then it tested its own work with a script. Among the 321 straight blocks in the car, 52 pairs shared a face, and that flickers in game. After three rounds of fixes there were 0.

Three of its scripts crashed on the way. Each time it read the error, fixed the script and went on.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/how-dark.svg">
  <img src="docs/img/how-light.svg" alt="An MCP client sends a tool call to the server. The plugin inside Roblox Studio asks the server for work over HTTP on 127.0.0.1, port 44820, runs it in your place and sends the result back." width="100%">
</picture>

This is one call from start to end:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/call-dark.svg">
  <img src="docs/img/call-light.svg" alt="The plugin asks for work and the server holds the question open for up to 25 seconds. The agent sends 28 changes, the plugin runs them as one undo step, and the agent gets back what changed." width="100%">
</picture>

## 102 tools, 5 at the start

Every tool an agent can see costs tokens. So a session starts with five, about 1,900 tokens, and the agent searches for the other 97 when it needs them.

| Area | Tools |
|---|---|
| Playtest | 30 |
| Building: instances, terrain, physics, lighting, animation, sound | 18 |
| Scripts, debugging and speed | 19 |
| Session, Studio windows, view and camera | 15 |
| Assets, API docs, game passes and cloud | 15 |

There's more on the tools in [docs/REFERENCE.md](docs/REFERENCE.md).

## What keeps your place safe

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/write-dark.svg">
  <img src="docs/img/write-light.svg" alt="A batch of changes first has to pass the Allow writes switch in Studio, which the AI can't turn on. If it deletes something or overwrites code, you get asked first. Then it runs as one undo step." width="100%">
</picture>

Two limits: if your client can't ask you, the agent has to confirm the batch itself. And `run_code` runs whatever the agent writes, so it only has to pass the switch.

The server only listens on your own computer and needs a token. There's also a read-only version where the write tools don't exist at all. The details, and what this does not protect you from, are in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
