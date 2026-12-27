/**
 * Two Studio windows, two agents, at the same time.
 *
 * Studio has one playtest per window, so ownership, "someone else is here" and
 * "I have read this script" are all per window, and the check and the command
 * must hit the same one. On screen the window is found by its title, and never
 * guessed.
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { TEST_STATE_DIR } from "./_fixtures.mjs";
import { AGENT_ID, claimPlaytest, markScriptRead, otherActiveAgents, scriptReadAt, touch } from "../../dist/agents.js";
import { currentWindow, samePlaceWindows } from "../../dist/transport.js";
import { PLAYTEST_TOOLS } from "../../dist/tools/playtest.js";
import { StudioBridge } from "../../dist/bridge.js";
import { __resetStudioCaptureMemo, parseWindowList, pickStudioWindow, screenshotTool } from "../../dist/vision.js";

const STATE = join(TEST_STATE_DIR, "agents.json");
const WINDOWS = join(TEST_STATE_DIR, "agent-windows.json");
const OTHER = "other-ag";
const X = { id: "win-x", placeId: 1, placeName: "Game X" };
const Y = { id: "win-y", placeId: 2, placeName: "Game Y" };
const X2 = { id: "win-x2", placeId: 1, placeName: "Game X" };
const tool = (name) => PLAYTEST_TOOLS.find((t) => t.name === name);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const seen = (quietMs = 1000) => ({ at: Date.now() - quietMs, pid: process.pid });

/** Another agent of this version, playing in `win`. */
function otherPlays(win) {
  const startedAt = Date.now() - 5000;
  writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seen() }, playtest: { owner: OTHER, startedAt } }));
  writeFileSync(
    WINDOWS,
    JSON.stringify({ playtests: { [win]: { owner: OTHER, startedAt } }, used: { [OTHER]: { [win]: Date.now() } } }),
  );
}

/** An agent on a server copy from before windows were told apart. */
function oldCopyPlays() {
  writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seen() }, playtest: { owner: OTHER, startedAt: Date.now() - 5000 } }));
}

function bridge(windows, chosen, { running = [], reply } = {}) {
  const sent = [];
  return {
    sent,
    connected: true,
    writeEnabled: true,
    chosenInstance: chosen,
    listInstances: () => windows,
    resolveWindow: () => chosen ?? windows[0]?.id,
    async send(cmd, args, _timeout, target) {
      sent.push({ cmd, args, target });
      if (reply) return reply(cmd);
      if (cmd === "playtest_result") return { running: running.includes(target), busLive: running.includes(target) };
      return { ok: true };
    },
  };
}

beforeEach(() => {
  rmSync(STATE, { force: true });
  rmSync(WINDOWS, { force: true });
});

describe("one playtest per window", () => {
  test("another agent's playtest in game X does not stop one in game Y", async () => {
    otherPlays(X.id);
    const b = bridge([X, Y], Y.id, { running: [X.id] });
    const res = await tool("playtest_play").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    assert.equal(res.freshSave, false, "another game's save is not shared");
    assert.equal(b.sent.find((c) => c.cmd === "playtest_play").target, Y.id);
    const { playtests } = read(WINDOWS);
    assert.equal(playtests[X.id].owner, OTHER);
    assert.equal(playtests[Y.id].owner, AGENT_ID);
    // Stopping ours leaves theirs alone.
    assert.equal((await tool("playtest_stop").handler({}, { bridge: b })).ok, true);
    assert.deepEqual(Object.keys(read(WINDOWS).playtests), [X.id]);
    assert.equal(read(STATE).playtest.owner, OTHER, "old copies still see the claim that is left");
  });

  test("in the same window it is still refused, and asked about that window", async () => {
    otherPlays(X.id);
    const b = bridge([X, Y], X.id, { running: [X.id] });
    for (const name of ["playtest_play", "playtest_run_mode", "playtest_stop"]) {
      assert.equal((await tool(name).handler({}, { bridge: b })).error, "playtest_owned", name);
    }
    assert.ok(b.sent.every((c) => c.cmd === "playtest_result" && c.target === X.id));
  });

  test("the same place open twice is two playtests on one save", async () => {
    otherPlays(X.id);
    const b = bridge([X, X2], X2.id, { running: [X.id] });
    const res = await tool("playtest_play").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    assert.equal(res.freshSave, true);
  });

  test("the window is resolved once, so choosing another mid-call changes nothing", async () => {
    otherPlays(X.id);
    const b = bridge([X, Y], X.id, { running: [] });
    let resolved = 0;
    b.resolveWindow = () => (resolved++ === 0 ? X.id : Y.id);
    await tool("playtest_play").handler({}, { bridge: b });
    assert.deepEqual([...new Set(b.sent.map((c) => c.target))], [X.id]);
    assert.equal(read(WINDOWS).playtests[X.id].owner, AGENT_ID);
  });
});

describe("older server copies on the same state dir", () => {
  test("their claim names no window, so it holds wherever a playtest runs", async () => {
    oldCopyPlays();
    const b = bridge([X, Y], Y.id, { running: [Y.id] });
    assert.equal((await tool("playtest_stop").handler({}, { bridge: b })).error, "playtest_owned");
  });

  test("a playtest started in an idle window leaves their claim standing", async () => {
    oldCopyPlays();
    const b = bridge([X, Y], Y.id, { running: [X.id] });
    assert.equal((await tool("playtest_play").handler({}, { bridge: b })).ok, true);
    assert.equal(read(STATE).playtest.owner, OTHER);
    assert.equal(read(WINDOWS).playtests[Y.id].owner, AGENT_ID);
    // Ours is known to be ours, so theirs does not get in the way of stopping it.
    const live = bridge([X, Y], Y.id, { running: [X.id, Y.id] });
    assert.equal((await tool("playtest_stop").handler({}, { bridge: live })).ok, true);
  });

  test("one saving agents.json in its own shape loses no window's claim", async () => {
    await claimPlaytest(X.id, false);
    const { seen: s, playtest } = read(STATE);
    writeFileSync(STATE, JSON.stringify({ seen: s, playtest }));
    await touch(Date.now(), true, X.id);
    assert.equal(read(WINDOWS).playtests[X.id].owner, AGENT_ID);
    assert.deepEqual(Object.keys(read(STATE)).sort(), ["playtest", "seen"]);
  });
});

describe("who else is here", () => {
  test("counts agents in the given windows, and old copies everywhere", async () => {
    otherPlays(X.id);
    assert.deepEqual([...(await otherActiveAgents([Y.id]))], []);
    assert.deepEqual([...(await otherActiveAgents([X.id]))], [OTHER]);
    assert.deepEqual([...(await otherActiveAgents())], [OTHER]);
    oldCopyPlays();
    rmSync(WINDOWS, { force: true });
    assert.deepEqual([...(await otherActiveAgents([Y.id]))], [OTHER]);
  });

  test("windows of one place go together; unpublished places go by name", () => {
    assert.deepEqual(samePlaceWindows(bridge([X, Y, X2]), X.id), [X.id, X2.id]);
    const a = { id: "a", placeId: 0, placeName: "a.rbxl" };
    const b = { id: "b", placeId: 0, placeName: "b.rbxl" };
    assert.deepEqual(samePlaceWindows(bridge([a, b]), "a"), ["a"]);
    assert.deepEqual(samePlaceWindows({ connected: true }, undefined), []);
  });

  test("the current window is only known when it is not a guess", () => {
    assert.equal(currentWindow(bridge([X, Y])), undefined);
    assert.equal(currentWindow(bridge([X, Y], Y.id)), Y.id);
    assert.equal(currentWindow(bridge([X])), X.id);
    assert.equal(currentWindow(bridge([X], "gone")), undefined);
  });

  test("a script read in one window does not count in another", () => {
    markScriptRead("SSS.Main", 123, X.id);
    assert.equal(scriptReadAt("SSS.Main", X.id), 123);
    assert.equal(scriptReadAt("SSS.Main", Y.id), 0);
  });
});

test("the bridge resolves the same window send() uses, and refuses the same way", async () => {
  const b = new StudioBridge(0);
  await b.start();
  try {
    assert.equal(b.resolveWindow(), undefined);
    const poll = (instanceId, extra) =>
      fetch(`http://127.0.0.1:${b.boundPort}/poll`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${b.token}` },
        body: JSON.stringify({ protocol: 5, writeEnabled: true, instanceId, ...extra }),
      }).catch(() => {});
    void poll("one", { placeName: "Place1", placeTitle: "Shop" });
    while (b.listInstances().length < 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(b.resolveWindow(), "one");
    assert.equal(b.listInstances()[0].placeTitle, "Shop");
    void poll("two", { placeName: "Other" });
    while (b.listInstances().length < 2) await new Promise((r) => setTimeout(r, 5));
    assert.throws(() => b.resolveWindow(), { code: "choose_window" });
    b.chooseInstance("two");
    assert.equal(b.resolveWindow(), "two");
  } finally {
    await b.stop();
  }
});

describe("screenshots", () => {
  beforeEach(() => __resetStudioCaptureMemo());
  const win = (handle, title) => ({ handle, title });
  const pick = (windows, names, only = false) => pickStudioWindow(windows, { names, only }).handle;

  test("Studio's own capture is sent to the resolved window, and one old plugin does not speak for the other", async () => {
    const b = bridge([X, Y], X.id);
    const png = "iVBORw0KGgo=";
    b.send = async (cmd, _args, _timeout, target) => {
      b.sent.push({ cmd, target });
      if (cmd === "capture" && target === Y.id) return { png };
      throw new Error("unknown_tool");
    };
    const first = await screenshotTool.handler({ source: "studio" }, { bridge: b });
    assert.equal(first.error, "studio_capture_unavailable");
    b.chosenInstance = Y.id;
    b.resolveWindow = () => Y.id;
    const second = await screenshotTool.handler({}, { bridge: b });
    assert.equal(second.__structured.source, "studio");
    assert.deepEqual(b.sent.map((c) => c.target), [X.id, Y.id]);
  });

  test("with several windows and none chosen it says so instead of capturing one", async () => {
    const b = bridge([X, Y]);
    b.resolveWindow = () => {
      throw Object.assign(new Error("2 windows"), { code: "choose_window" });
    };
    await assert.rejects(screenshotTool.handler({}, { bridge: b }), { code: "choose_window" });
    assert.deepEqual(b.sent, []);
  });

  test("picks the window by title, an exact name before a longer one", () => {
    const windows = [win("1", "Shop 2 - Roblox Studio"), win("2", "Shop - Roblox Studio")];
    assert.equal(pick(windows, ["Shop"]), "2");
    assert.equal(pick(windows, ["Shop 2"]), "1");
    assert.equal(pick(windows, ["Shop", "Place1"]), "2", "the published name, then game.Name");
  });

  test("a local file's title holds its whole path", () => {
    const windows = [win("1", "C:\\Users\\me\\Tower.rbxl - Roblox Studio"), win("2", "D:/maps/Arena.rbxlx - Roblox Studio")];
    assert.equal(pick(windows, ["Tower.rbxl"]), "1");
    assert.equal(pick(windows, ["Arena"]), "2");
  });

  test("two that fit, or none, is an error with the titles", () => {
    const twice = [win("1", "Shop - Roblox Studio"), win("2", "Shop - Roblox Studio")];
    assert.throws(() => pick(twice, ["Shop"]), (e) => e.code === "studio_window_ambiguous" && e.windows.length === 2);
    assert.throws(() => pick(twice, []), { code: "studio_window_ambiguous" });
    assert.throws(() => pick(twice, ["Arena"], true), { code: "studio_window_not_matched" });
    assert.throws(() => pick([win("1", "Arena - Roblox Studio")], ["Shop"]), { code: "studio_window_not_matched" });
    assert.throws(() => pick([], ["Shop"]), { code: "studio_window_not_found" });
  });

  test("a single window is used whatever its title", () => {
    assert.equal(pick([win("7", "Some Other Name - Roblox Studio")], ["Place1"], true), "7");
    assert.equal(pick([win("7", "")], [], true), "7");
  });

  test("the window list survives any title", () => {
    const title = "Café \"$(x)\" 店 - Roblox Studio";
    const line = `123 ${Buffer.from(title, "utf8").toString("base64")}`;
    assert.deepEqual(parseWindowList(`noise\r\n${line}\r\n45 \r\n`), [win("123", title), win("45", "")]);
  });
});
