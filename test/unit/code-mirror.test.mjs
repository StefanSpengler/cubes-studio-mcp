/**
 * Code mirror: scripts pushed from Studio land as files, laid out like the
 * Explorer, and only inside a folder the mirror was given.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolates on-disk state (CUBES_MCP_HOME). Import for the side effect.
import { TEST_STATE_DIR } from "./_fixtures.mjs";
import { CodeMirror, MARKER, commitMessage, relPathOf, watcherLuau } from "../../dist/code-mirror.js";
import { buildSourcemap, freshProblems, parseOutput } from "../../dist/typecheck.js";
import { StudioBridge } from "../../dist/bridge.js";
import { rpcReadOnlyCommands } from "../../dist/rpc-policy.js";

const HAS_GIT = spawnSync("git", ["--version"]).status === 0;
let nextPlace = 100;

/** A mirror for a fresh place and folder, with a transport that records evals. */
function setup({ marker = true, git = false } = {}) {
  const placeId = nextPlace++;
  const root = mkdtempSync(join(tmpdir(), "cubes-mirror-"));
  const dir = join(root, "game");
  mkdirSync(dir);
  if (marker) writeFileSync(join(dir, MARKER), "");
  if (git) {
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"]]) {
      spawnSync("git", args, { cwd: root });
    }
  }
  const file = join(TEST_STATE_DIR, "mirror.json");
  const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { places: {} };
  config.places[`place-${placeId}`] = { dir };
  writeFileSync(file, JSON.stringify(config));
  const transport = {
    connected: true,
    writeEnabled: false,
    sent: [],
    async send(tool, args) {
      this.sent.push({ tool, args });
      return { session: "s", scripts: 0 };
    },
    listInstances: () => [{ id: "w", placeId, placeName: "P", transport: "long-poll", writeEnabled: false, lastSeen: 0, protocol: 4 }],
    pushEndpoint: () => ({ url: "http://127.0.0.1:1/mirror", token: "tok" }),
    onPush() {},
  };
  const mirror = new CodeMirror(transport, { quietMs: 3_600_000 });
  const push = (body) => mirror.onPush({ session: "s1", placeId, placeName: "P", changed: [], ...body });
  const git_ = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
  return { mirror, transport, dir, root, push, placeId, git: git_ };
}

const entry = (id, path, ext = "luau", dir = false) => ({ id, segs: path.split("."), cls: [], ext, dir });
const read = (dir, rel) => readFileSync(join(dir, rel), "utf8");

describe("mirror paths", () => {
  test("a script is a file and a script holding scripts is a folder with an init file", () => {
    assert.equal(relPathOf(entry(1, "ServerScriptService.Shop.Buy", "server.luau")), "ServerScriptService/Shop/Buy.server.luau");
    assert.equal(relPathOf(entry(1, "StarterGui.Shop.Controller", "local.luau", true)), "StarterGui/Shop/Controller/init.local.luau");
  });

  test("names that are not legal file names are made legal, and cannot leave the folder", () => {
    assert.equal(relPathOf(entry(1, "Workspace.a/b:c.X")), "Workspace/a_b_c/X.luau");
    assert.equal(relPathOf({ segs: ["Workspace", "..", "X"], ext: "luau", dir: false }), "Workspace/_/X.luau");
    assert.equal(relPathOf({ segs: ["Workspace", "con", "nul"], ext: "luau", dir: false }), "Workspace/_con/_nul.luau");
    // Windows reserves `con.anything` too, and git will not add a path through `.git`.
    assert.equal(relPathOf({ segs: ["Workspace", "con.foo", ".git", "X"], ext: "luau", dir: false }), "Workspace/_con.foo/_.git/X.luau");
  });

  test("a second script with the same path gets a numbered name", () => {
    assert.equal(relPathOf(entry(1, "Workspace.X"), 2), "Workspace/X~2.luau");
    assert.equal(relPathOf(entry(1, "Workspace.X", "luau", true), 2), "Workspace/X~2/init.luau");
  });
});

describe("mirror writes", () => {
  test("a place that was never opted in is told to stop", async () => {
    const { mirror } = setup();
    assert.deepEqual(await mirror.onPush({ session: "x", placeId: 1, placeName: "Other", changed: [] }), { ok: false, stop: true });
  });

  test("a watcher this server has not seen from the start is asked to resend everything", async () => {
    const { push, dir } = setup();
    assert.deepEqual(await push({ changed: [{ id: 1, source: "x" }] }), { ok: false, reset: true });
    assert.equal(existsSync(join(dir, "Workspace")), false);
  });

  test("a full batch writes every script where the Explorer has it", async () => {
    const { push, dir } = setup();
    const reply = await push({
      full: true,
      index: [entry(1, "ServerScriptService.Shop.Buy", "server.luau"), entry(2, "StarterGui.Shop.Controller", "local.luau", true), entry(3, "StarterGui.Shop.Controller.Tiles")],
      changed: [{ id: 1, source: "a\r\nb" }, { id: 2, source: "c" }, { id: 3, source: "d" }],
    });
    assert.deepEqual(reply, { ok: true });
    assert.equal(read(dir, "ServerScriptService/Shop/Buy.server.luau"), "a\nb");
    assert.equal(read(dir, "StarterGui/Shop/Controller/init.local.luau"), "c");
    assert.equal(read(dir, "StarterGui/Shop/Controller/Tiles.luau"), "d");
  });

  test("a later edit rewrites one file", async () => {
    const { push, dir } = setup();
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    assert.deepEqual(await push({ changed: [{ id: 1, source: "2" }] }), { ok: true });
    assert.equal(read(dir, "Workspace/A.luau"), "2");
  });

  test("a rename moves the file even when its source is not resent", async () => {
    const { push, dir } = setup();
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "kept" }] });
    await push({ index: [entry(1, "Workspace.Folder.B")] });
    assert.equal(existsSync(join(dir, "Workspace/A.luau")), false);
    assert.equal(read(dir, "Workspace/Folder/B.luau"), "kept");
  });

  test("a deleted script's file goes, with the folder it leaves empty, and nothing else does", async () => {
    const { push, dir } = setup();
    writeFileSync(join(dir, "README.md"), "mine");
    await push({ full: true, index: [entry(1, "Workspace.Old.A"), entry(2, "Workspace.B")], changed: [{ id: 1, source: "a" }, { id: 2, source: "b" }] });
    await push({ index: [entry(2, "Workspace.B")] });
    assert.equal(existsSync(join(dir, "Workspace/Old")), false);
    assert.equal(read(dir, "Workspace/B.luau"), "b");
    assert.equal(read(dir, "README.md"), "mine");
  });

  test("a folder without the marker is never written to", async () => {
    const { push, dir } = setup({ marker: false });
    const reply = await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    assert.deepEqual(reply, { ok: false, stop: true });
    assert.equal(existsSync(join(dir, "Workspace")), false);
  });

  test("an index that does not parse is refused rather than swept against", async () => {
    const { push, dir } = setup();
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    const reply = await push({ index: [{ id: 1, segs: ["Workspace", "A"], ext: "exe", dir: false }] });
    assert.equal(reply.ok, false);
    assert.equal(read(dir, "Workspace/A.luau"), "1");
  });
});

describe("mirror watcher", () => {
  test("it is injected once for a mirrored place, with the push address, and not again while it reports in", async () => {
    const { mirror, transport, push } = setup();
    await mirror.tick();
    assert.equal(transport.sent.length, 1);
    assert.equal(transport.sent[0].tool, "eval");
    assert.match(transport.sent[0].args.luau, /shared\.__cubesMirror/);
    assert.match(transport.sent[0].args.luau, /127\.0\.0\.1:1\/mirror/);
    await push({});
    await mirror.tick();
    assert.equal(transport.sent.length, 1);
  });

  test("a session that does not hold the bridge port leaves the mirror to the one that does", async () => {
    const { mirror, transport } = setup();
    transport.pushEndpoint = () => ({ url: "http://127.0.0.1:1/mirror", token: "tok", owner: false });
    await mirror.tick();
    assert.equal(transport.sent.length, 0);
  });

  test("once a folder stops being a mirror, no new watcher is sent into it", async () => {
    const { mirror, transport, push } = setup({ marker: false });
    await mirror.tick();
    assert.equal(transport.sent.length, 1);
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    // Make the mirror as eager as it can be: it still must not inject again.
    mirror.staleMs = 0;
    mirror.lastInject = 0;
    await mirror.tick();
    assert.equal(transport.sent.length, 1);
  });

  test("an unpublished place is refused: they are only told apart by name", async () => {
    const { mirror } = setup();
    const file = join(TEST_STATE_DIR, "mirror.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.places["unsaved-Baseplate"] = { dir: join(tmpdir(), "never-written") };
    writeFileSync(file, JSON.stringify(config));
    const reply = await mirror.onPush({ session: "s", placeId: 0, placeName: "Baseplate", full: true, index: [], changed: [] });
    assert.deepEqual(reply, { ok: false, stop: true });
  });

  test("a place opted in by another session is picked up without a restart", async () => {
    const first = setup();
    await first.push({});
    // `setup` writes the config file again; `first.mirror` loaded it before this place existed.
    const second = setup();
    const reply = await first.mirror.onPush({
      session: "s2", placeId: second.placeId, placeName: "P", full: true,
      index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "late" }],
    });
    assert.deepEqual(reply, { ok: true });
    assert.equal(read(second.dir, "Workspace/A.luau"), "late");
  });

  test("the generated Luau carries its arguments as a byte-exact literal", () => {
    const luau = watcherLuau({ url: "http://127.0.0.1:1/mirror", token: 'a"b', ignore: ["ServerStorage.Backups"], budget: 5 });
    assert.match(luau, /ServerStorage\.Backups/);
    assert.equal(luau.includes("\\u"), false);
  });
});

describe("mirror history", { skip: !HAS_GIT && "git is not installed" }, () => {
  test("a named save commits the mirror folder with that name, and only that folder", async () => {
    const { mirror, push, root, git } = setup({ git: true });
    writeFileSync(join(root, "notes.txt"), "not the mirror's business");
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    const saved = await mirror.save("Fixed the shop button");
    assert.equal(saved.committed, true);
    assert.equal(git("log", "-1", "--format=%s"), "Fixed the shop button");
    assert.match(git("show", "--stat", "--format=", "HEAD"), /A\.luau/);
    assert.match(git("status", "--short"), /\?\? notes\.txt/);
  });

  test("a named save with nothing new still lands, and leaves other staged work alone", async () => {
    const { mirror, push, root, git } = setup({ git: true });
    await push({ full: true, index: [entry(1, "Workspace.A")], changed: [{ id: 1, source: "1" }] });
    await mirror.save("first");
    writeFileSync(join(root, "staged.txt"), "x");
    git("add", "staged.txt");
    const saved = await mirror.save("second, nothing changed");
    assert.equal(saved.committed, true);
    assert.equal(git("log", "-1", "--format=%s"), "second, nothing changed");
    assert.equal(git("show", "--stat", "--format=", "HEAD"), "");
    assert.match(git("status", "--short"), /A {2}staged\.txt/);
  });
});

describe("mirror commit names", () => {
  test("they say what changed, in Explorer terms", () => {
    const pending = new Map([
      ["StarterGui/Shop/Controller/init.local.luau", "update"],
      ["ServerScriptService/Shop/Buy.server.luau", "add"],
      ["Workspace/Old.luau", "remove"],
    ]);
    assert.equal(commitMessage(pending), "Update StarterGui/Shop/Controller; add ServerScriptService/Shop/Buy; remove Workspace/Old");
  });

  test("a long list is cut short", () => {
    const pending = new Map(["A", "B", "C", "D", "E"].map((n) => [`Workspace/${n}.luau`, "update"]));
    assert.equal(commitMessage(pending), "Update Workspace/A, Workspace/B, Workspace/C (+2 more)");
  });
});

describe("type-check results", () => {
  const out = [
    "[INFO] Loading definitions file",
    "c:\\proj\\game\\Workspace\\A.luau [game/Workspace/A](12,3): TypeError: Expected this to be",
    "\t'number', but got 'string'",
    "c:\\proj\\game\\Workspace\\B.luau(4,1): LocalUnused: Variable 'x' is never used",
  ].join("\n");

  test("each problem is read with its file, line and whole message", { skip: process.platform !== "win32" && "Windows paths" }, () => {
    assert.deepEqual(parseOutput(out, "C:\\proj\\game"), [
      { file: "Workspace/A.luau", line: 12, kind: "TypeError", message: "Expected this to be 'number', but got 'string'" },
      { file: "Workspace/B.luau", line: 4, kind: "LocalUnused", message: "Variable 'x' is never used" },
    ]);
  });

  test("only problems that were not there before count as new, wherever the line moved to", () => {
    const p = (line, message) => ({ file: "A.luau", line, kind: "TypeError", message });
    const baseline = { "a.luau\nTypeError\nold": 1 };
    assert.deepEqual(freshProblems([p(1, "old")], baseline), []);
    assert.deepEqual(freshProblems([p(40, "old")], baseline), []);
    assert.deepEqual(freshProblems([p(1, "old"), p(2, "old"), p(3, "new")], baseline), [p(2, "old"), p(3, "new")]);
  });

  test("the sourcemap nests scripts under their real parents", () => {
    const map = buildSourcemap(
      [
        { segs: ["StarterGui", "Shop", "Controller"], cls: ["StarterGui", "ScreenGui", "LocalScript"], ext: "local.luau", dir: true, rel: "StarterGui/Shop/Controller/init.local.luau" },
        { segs: ["StarterGui", "Shop", "Controller", "Tiles"], cls: ["StarterGui", "ScreenGui", "LocalScript", "ModuleScript"], ext: "luau", dir: false, rel: "StarterGui/Shop/Controller/Tiles.luau" },
      ],
      "/m",
    );
    const controller = map.children[0].children[0].children[0];
    assert.equal(map.children[0].children[0].className, "ScreenGui");
    assert.equal(controller.className, "LocalScript");
    assert.equal(controller.children[0].name, "Tiles");
    assert.match(controller.filePaths[0], /Controller\/init\.local\.luau$/);
  });
});

describe("bridge /mirror route", () => {
  async function withBridge(fn) {
    const bridge = new StudioBridge(0, { readOnlyCommands: rpcReadOnlyCommands() });
    await bridge.start();
    const post = (body, token = bridge.token) =>
      fetch(`http://127.0.0.1:${bridge.boundPort}/mirror`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
    try {
      await fn(bridge, post);
    } finally {
      await bridge.stop();
    }
  }

  test("it needs the bridge token like every other route", async () => {
    await withBridge(async (bridge, post) => {
      bridge.onPush(async () => ({ ok: true }));
      assert.equal((await post({}, "")).status, 401);
      assert.equal((await post({}, "wrong")).status, 401);
    });
  });

  test("with nothing listening, a leftover watcher is told to stop", async () => {
    await withBridge(async (_bridge, post) => {
      assert.deepEqual(await (await post({ changed: [] })).json(), { ok: false, stop: true });
    });
  });

  test("a push reaches the handler and its answer goes back", async () => {
    await withBridge(async (bridge, post) => {
      let got = null;
      bridge.onPush(async (body) => {
        got = body;
        return { ok: true };
      });
      assert.deepEqual(await (await post({ session: "s", changed: [] })).json(), { ok: true });
      assert.equal(got.session, "s");
      assert.match(bridge.pushEndpoint().url, /\/mirror$/);
    });
  });
});
