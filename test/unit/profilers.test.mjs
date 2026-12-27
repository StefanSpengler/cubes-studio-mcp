/**
 * profile_scripts and profile_frames: reading a capture, and the road it takes
 * from a playtest to the tool. The recording itself needs Studio.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import "./_fixtures.mjs";
import { StudioBridge } from "../../dist/bridge.js";
import { analyzeCapture, analyzeSession, CaptureError } from "../../dist/micro-profiler.js";
import { capabilities } from "../../dist/registry.js";
import { rpcReadOnlyCommands } from "../../dist/rpc-policy.js";
import { formatFrameReport, formatScriptProfile, PROFILER_TOOLS } from "../../dist/tools/profilers.js";
import { UploadStore } from "../../dist/uploads.js";

const tool = (name) => PROFILER_TOOLS.find((t) => t.name === name);

const TIMERS = { 1: ["Heartbeat", 1], 2: ["Pets", 2], 3: ["Sleep", 1], 4: ["Present", 3] };
const GROUPS = { 1: "Jobs", 2: "Script", 3: "Render" };
const TICKS = 4000; // per ms, so a wrong unit is obvious

/** A LibMP session over plain data. events: [frame, thread, timer, ms, enter]. */
function fakeSession(frames, events, segments) {
  return {
    IsValid: () => true,
    Dispose() {},
    GetTrackCount: () => (segments ? 1 : 0),
    SelectTrack: () => true,
    FetchSegments: () => (segments ?? []).map(([frameIdBegin, frameIdEnd]) => ({ frameIdBegin, frameIdEnd })),
    SelectSegment: () => true,
    FetchGlobalDesc: () => ({ tickToMsCpu: 1 / TICKS }),
    GetFrameIdMin: () => frames[0].id,
    GetFrameIdMax: () => frames.at(-1).id,
    FetchFrameDesc: (id) => {
      const f = frames.find((x) => x.id === id);
      return f
        ? { frameAbsoluteId: id + 100, tickStartCpu: BigInt(f.from * TICKS), tickEndCpu: BigInt(f.to * TICKS), isPaused: !!f.paused }
        : null;
    },
    FetchTimerDesc: (id) => ({ timerName: TIMERS[id][0], groupId: TIMERS[id][1] }),
    FetchGroupDesc: (id) => ({ groupName: GROUPS[id] }),
    FetchThreadDesc: (id) => ({ threadName: ` Thread ${id}` }),
    CreateLogIterator() {
      let queue = [];
      let now;
      return {
        Configure: () => true,
        RewindTo: (a, b) => (queue = events.filter(([f]) => f >= a && f <= b)),
        Step: () => (now = queue.shift()) !== undefined,
        GetState: () => ({
          frameId: () => now[0],
          threadId: () => now[1],
          timerId: () => now[2],
          timestamp: () => BigInt(now[3] * TICKS),
          isEnter: () => now[4],
          isExit: () => !now[4],
        }),
        Dispose() {},
      };
    },
  };
}

// Frame 2 is the slow one: Pets takes 30 of its 40 ms.
const FRAMES = [
  { id: 1, from: 0, to: 10 },
  { id: 2, from: 10, to: 50 },
  { id: 3, from: 50, to: 60 },
];
const EVENTS = [
  [1, 1, 1, 1, true], [1, 1, 2, 2, true], [1, 1, 2, 4, false], [1, 1, 1, 5, false],
  [2, 1, 1, 11, true], [2, 1, 2, 12, true], [2, 1, 2, 42, false], [2, 1, 1, 44, false],
  [2, 2, 3, 10, true], [2, 2, 3, 50, false],
];

describe("reading a MicroProfiler capture", () => {
  test("timers are ranked by their own time, and waiting is left out", () => {
    const r = analyzeSession(fakeSession(FRAMES, EVENTS));
    assert.equal(r.frames, 3);
    assert.equal(r.capturedMs, 60);
    assert.deepEqual(r.frameMs, { average: 20, median: 10, p95: 40, worst: 40 });
    assert.deepEqual(r.timers.map((t) => t.name), ["Pets", "Heartbeat"]);
    const [pets, beat] = r.timers;
    assert.equal(pets.msPerFrame, 10.67);
    assert.equal(pets.percent, 53.33);
    assert.equal(pets.worstMs, 30);
    assert.equal(beat.msPerFrame, 1.67, "Heartbeat must not be charged for Pets");
    assert.equal(beat.totalMsPerFrame, 12.33);
  });

  test("the slowest frame says what ran in it", () => {
    const [worst] = analyzeSession(fakeSession(FRAMES, EVENTS)).slowFrames;
    assert.equal(worst.ms, 40);
    assert.equal(worst.atMs, 10);
    assert.equal(worst.frame, 102);
    assert.deepEqual(worst.top[0], { name: "Pets", group: "Script", ms: 30 });
    assert.equal(worst.thread, "Thread 1");
    assert.deepEqual(worst.path.map((p) => p.name), ["Heartbeat", "Pets"]);
  });

  test("a timer that crosses into a frame only counts the part inside", () => {
    const crossing = [[1, 1, 2, 5, true], [2, 1, 2, 20, false]];
    const slow = analyzeSession(fakeSession(FRAMES, crossing)).slowFrames;
    assert.equal(slow.find((f) => f.ms === 40).top[0].ms, 10);
  });

  test("only the frames of this recording count", () => {
    const s = () => fakeSession(FRAMES, EVENTS);
    assert.equal(analyzeSession(s(), { startFrame: 102, stopFrame: 102 }).frames, 1);
    assert.equal(analyzeSession(s(), { seconds: 0.05 }).frames, 2, "without ids, counted back from the end");
    const paused = [{ id: 1, from: 0, to: 9000, paused: true }, { id: 2, from: 9000, to: 9010 }];
    assert.equal(analyzeSession(fakeSession(paused, [])).capturedMs, 10);
    assert.throws(() => analyzeSession(s(), { startFrame: 900 }), CaptureError);
  });

  test("timers that span two segments keep their start", () => {
    const events = [[1, 1, 2, 5, true], [2, 1, 2, 20, false]];
    const r = analyzeSession(fakeSession(FRAMES, events, [[1, 1], [2, 3]]));
    assert.equal(r.timers[0].totalMsPerFrame, 5);
  });

  test("filter matches group and name", () => {
    assert.deepEqual(analyzeSession(fakeSession(FRAMES, EVENTS), {}, "script/").timers.map((t) => t.name), ["Pets"]);
  });

  test("the vendored decoder loads, and refuses what is not a capture", async () => {
    await assert.rejects(analyzeCapture(Buffer.from("not a capture"), {}), CaptureError);
  });

  test("a background window is called out", () => {
    const at15 = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, from: i * 67, to: (i + 1) * 67 }));
    assert.match(formatFrameReport(analyzeSession(fakeSession(at15, []))).notes[0], /background/);
    assert.equal(formatFrameReport(analyzeSession(fakeSession(FRAMES, EVENTS))).notes, undefined);
  });
});

describe("uploads from a playtest", () => {
  const b64 = (s) => Buffer.from(s).toString("base64");

  test("chunks are joined in order, once, and only when complete", () => {
    const store = new UploadStore();
    assert.equal(store.add({ id: "a", index: 1, count: 2, data: b64("world") }), null);
    assert.equal(store.take("a"), null);
    assert.equal(store.add({ id: "a", index: 0, count: 2, data: b64("hello ") }), null);
    assert.equal(store.add({ id: "a", index: 0, count: 2, data: b64("hello ") }), null, "a resent chunk is fine");
    assert.equal(store.take("a").toString(), "hello world");
    assert.equal(store.take("a"), null);
    for (const bad of [null, {}, { id: "a", index: 2, count: 2, data: "" }, { id: "a", index: 0, count: 1e9, data: "" }]) {
      assert.equal(typeof store.add(bad), "string");
    }
  });

  test("over HTTP: token needed, and a second server collects from the one with the port", async () => {
    const owner = new StudioBridge(0, { readOnlyCommands: rpcReadOnlyCommands() });
    await owner.start();
    const guest = new StudioBridge(owner.boundPort, { readOnlyCommands: rpcReadOnlyCommands() });
    await guest.start().catch(() => {});
    try {
      const token = owner.pushEndpoint().token;
      const post = (body, auth) =>
        fetch(`http://127.0.0.1:${owner.boundPort}/upload`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
          body: JSON.stringify(body),
        });
      assert.equal((await post({ id: "x", index: 0, count: 1, data: b64("hi") })).status, 401);
      for (const id of ["x", "y"]) assert.equal((await post({ id, index: 0, count: 1, data: b64("hi") }, token)).status, 200);
      assert.equal((await post({ id: "z" }, token)).status, 400);
      assert.equal((await owner.takeUpload("x")).toString(), "hi");
      assert.equal((await guest.takeUpload("y")).toString(), "hi");
      assert.equal(await guest.takeUpload("y"), null);
    } finally {
      await guest.stop();
      await owner.stop();
    }
  });
});

describe("the tools", () => {
  test("both work with writes off, here and in the plugin", async () => {
    const plugin = await readFile(new URL("../../plugin/src/Transport.luau", import.meta.url), "utf8");
    const list = plugin.slice(plugin.indexOf("local READ_ONLY_COMMANDS"), plugin.indexOf("local FALLBACK_ACTIVITY"));
    for (const t of PROFILER_TOOLS) {
      assert.equal(capabilities(t).write, false);
      assert.match(list, new RegExp(`\\b${t.pluginCommand} = true`));
    }
  });

  test("profile_scripts asks for the client when a player is named, within limits", async () => {
    let sent;
    const bridge = { send: async (command, args, timeout) => ((sent = { command, args, timeout }), { seconds: 15, functions: [] }) };
    const out = await tool("profile_scripts").handler({ player: "Player2", seconds: 99 }, { bridge });
    assert.equal(sent.command, "script_profile");
    assert.equal(sent.args.target, "client");
    assert.equal(sent.args.player, "Player2");
    assert.equal(sent.args.seconds, 15);
    assert.ok(sent.timeout > 27_000, "longer than the plugin's own wait");
    assert.match(out.hint, /No script/);
  });

  test("its answer is a ranked list with ms and percent", () => {
    const out = formatScriptProfile(
      {
        seconds: 2,
        functionCount: 5,
        functions: [
          { name: "updatePets", source: "ServerScriptService.Pets", line: 12, ms: 500, selfMs: 100 },
          { name: "GetDescendants", source: "[C]", ms: 400, selfMs: 400 },
        ],
        scripts: [{ name: "ServerScriptService.Pets", ms: 500 }],
      },
      "server",
    );
    assert.equal(out.functions[0], "1. 500 ms 25.0% (own 100 ms) updatePets ServerScriptService.Pets:12");
    assert.match(out.functions[1], /GetDescendants \(engine call\)$/);
    assert.match(out.more, /^3 more/);
  });

  test("an old plugin gets told how to update", async () => {
    const bridge = { send: async () => { throw Object.assign(new Error("?"), { code: "unknown_tool" }); } };
    for (const t of PROFILER_TOOLS) assert.match((await t.handler({}, { bridge })).hint, /npm run setup/);
  });

  test("a capture that never arrived, or cannot be read, is an answer and not a crash", async () => {
    const bridge = { send: async () => ({ seconds: 2 }), takeUpload: async () => null };
    assert.equal((await tool("profile_frames").handler({ last: true }, { bridge })).error, "no_capture");
    assert.equal((await tool("profile_frames").handler({}, { bridge })).error, "capture_not_received");
    bridge.takeUpload = async () => Buffer.from("junk");
    assert.equal((await tool("profile_frames").handler({}, { bridge })).error, "capture_unreadable");
  });

  test("the vendored library ships with its notices", async () => {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    assert.ok(pkg.files.includes("THIRD-PARTY-NOTICES.txt"));
    const notices = await readFile(new URL("../../THIRD-PARTY-NOTICES.txt", import.meta.url), "utf8");
    for (const name of ["robloxstudio-mcp", "LibMP", "LZ4", "FlatBuffers"]) assert.ok(notices.includes(name));
    assert.match(await readFile(new URL("../../dist/vendor/libmp.js", import.meta.url), "utf8"), /MIT License/);
  });
});
