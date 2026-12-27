/** studio_open / studio_close against a fake machine. No real process is ever touched. */
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./_fixtures.mjs";
import { ALL_TOOLS } from "../../dist/tools/index.js";
import { __resetLaunchesForTest } from "../../dist/tools/studio.js";
import { __setStudioHostForTest, parseMacList, parseWindowsList, placeFile } from "../../dist/studio-process.js";
import { capabilities } from "../../dist/registry.js";

const tool = (name) => ALL_TOOLS.find((t) => t.name === name);
const win = (id, placeName, extra = {}) => ({ id, placeName, placeId: 0, transport: "long-poll", writeEnabled: true, lastSeen: Date.now(), protocol: 1, ...extra });
const proc = (pid, title = "", startedAt = `1${pid}`) => ({ pid, title, startedAt });

function machine({ platform = "win32", processes = [], windows = [], onLaunch, onClose } = {}) {
  const m = { platform, processes, windows, launched: [], closed: [], asked: [], answer: true };
  __setStudioHostForTest({
    platform,
    list: async () => [...m.processes],
    launch: async (args) => {
      m.launched.push(args);
      m.processes.push(proc(900));
      onLaunch?.(m, args);
      return 900;
    },
    requestClose: async (p) => {
      m.closed.push(p.pid);
      if (onClose) return onClose(m, p);
      m.processes = m.processes.filter((x) => x.pid !== p.pid);
      return true;
    },
  });
  m.ctx = {
    bridge: {
      listInstances: () => [...m.windows],
      send: async (_t, _a, _ms, target) => {
        if (m.silent === target) throw new Error("timeout");
        return { running: false };
      },
    },
    confirmWithUser: async (q, detail) => {
      m.asked.push([q, ...detail].join("\n"));
      m.whileAsking?.();
      return m.answer;
    },
  };
  m.open = (args) => tool("studio_open").handler({ waitSeconds: 0.05, ...args }, m.ctx);
  m.close = (window, args = {}) => tool("studio_close").handler({ window, ...args }, m.ctx);
  return m;
}

beforeEach(() => __resetLaunchesForTest());
after(() => __setStudioHostForTest(null));

const nameOf = (args) => args.at(-1).split(/[\\/]/).at(-1);

describe("studio_open", () => {
  test("nothing asked for, or two things at once, starts nothing", async () => {
    const m = machine();
    for (const args of [{}, { new: false }, { new: true, placeId: 5 }]) assert.equal((await m.open(args)).error, "bad_args");
    assert.deepEqual(m.launched, []);
  });

  test("a new place returns the window that shows it, not another that appeared", async () => {
    const m = machine({
      onLaunch: (m, args) => m.windows.push(win("stranger", "Other.rbxl"), win("mine", nameOf(args))),
    });
    const r = await m.open({ new: true });
    assert.equal(r.window.id, "mine");
    assert.match(readFileSync(r.file, "utf8"), /<roblox version="4">.*Baseplate/s);
    assert.deepEqual(m.launched[0].slice(0, 3), ["--task", "EditFile", "--localPlaceFile"]);
  });

  test("a plugin that never connects is reported, with what did appear", async () => {
    const m = machine({ onLaunch: (m) => m.windows.push(win("stranger", "Other")) });
    const r = await m.open({ new: true });
    assert.equal(r.opened, true);
    assert.equal(r.connected, false);
    assert.equal(r.otherNewWindows[0].id, "stranger");
  });

  test("an open place is not opened twice", async () => {
    const m = machine({ windows: [win("a", "Game", { placeId: 77 })] });
    const r = await m.open({ placeId: 77, universeId: 1 });
    assert.equal(r.error, "already_open");
    assert.deepEqual(m.launched, []);
  });

  test("a published place is started with whole ids only", async () => {
    const m = machine({ onLaunch: (m) => m.windows.push(win("p", "Game", { placeId: 77 })) });
    assert.equal((await m.open({ placeId: 1.5, universeId: 1 })).error, "bad_args");
    assert.equal((await m.open({ placeId: 77, universeId: 8 })).window.id, "p");
    assert.deepEqual(m.launched[0], ["--task", "EditPlace", "--placeId", "77", "--universeId", "8"]);
  });

  test("files are checked: extension, existence, no network paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "cubes-place-"));
    writeFileSync(join(dir, "a.rbxl"), "x");
    writeFileSync(join(dir, "a.exe"), "x");
    assert.equal(placeFile(join(dir, "a.rbxl")), join(dir, "a.rbxl"));
    assert.throws(() => placeFile(join(dir, "a.exe")), /Only \.rbxl/);
    assert.throws(() => placeFile(join(dir, "b.rbxl")), /No such file/);
    assert.throws(() => placeFile("\\\\evil\\share\\a.rbxl"), /Network paths/);
  });

  test("Linux is refused", async () => {
    assert.equal((await machine({ platform: "linux" }).open({ new: true })).error, "unsupported_platform");
  });
});

describe("studio_close", () => {
  test("closes exactly the window this server opened, on macOS too", async () => {
    const m = machine({
      platform: "darwin",
      processes: [proc(1), proc(2)],
      windows: [win("a", "Game"), win("b", "Lobby")],
      onLaunch: (m, args) => m.windows.push(win("mine", nameOf(args))),
    });
    await m.open({ new: true });
    const r = await m.close("mine");
    assert.equal(r.closed, true);
    assert.deepEqual(m.closed, [900]);
    assert.match(m.asked[0], /This chat opened it/);
  });

  test("a window opened elsewhere is matched by its exact title, and the user is told", async () => {
    const m = machine({
      processes: [proc(1, "Game - Roblox Studio"), proc(2, "Game - Extra - Roblox Studio")],
      windows: [win("a", "Game"), win("b", "Game - Extra")],
    });
    assert.equal((await m.close("a")).closed, true);
    assert.deepEqual(m.closed, [1]);
    assert.match(m.asked[0], /did NOT open it/);
  });

  test("every ambiguity is refused before anyone is asked", async () => {
    const cases = {
      "same title twice": { processes: [proc(1, "G - Roblox Studio"), proc(2, "G - Roblox Studio")], windows: [win("a", "G")] },
      "same place name twice": { processes: [proc(1, "G - Roblox Studio")], windows: [win("a", "G"), win("b", "G")] },
      "only a similar title": { processes: [proc(1, "G - Extra - Roblox Studio"), proc(2, "Loading")], windows: [win("a", "G")] },
      "two on macOS": { platform: "darwin", processes: [proc(1), proc(2)], windows: [win("a", "G")] },
      "one process, two windows": { platform: "darwin", processes: [proc(1)], windows: [win("a", "G"), win("b", "H")] },
    };
    for (const [why, setup] of Object.entries(cases)) {
      const m = machine(setup);
      assert.equal((await m.close("a")).error, "ambiguous_window", why);
      assert.deepEqual([m.asked, m.closed], [[], []], why);
    }
  });

  test("someone opening the same place at the same moment leaves no guess", async () => {
    // Two new processes, one window so far: it may be theirs.
    const m = machine({
      platform: "darwin",
      onLaunch: (m) => {
        m.processes.push(proc(901));
        m.windows.push(win("p", "Game", { placeId: 77 }));
      },
    });
    assert.equal((await m.open({ placeId: 77, universeId: 8 })).connected, true);
    assert.equal((await m.close("p")).error, "ambiguous_window");
    assert.deepEqual(m.closed, []);
  });

  test("a window that no longer answers, or has writes off, is left alone", async () => {
    const m = machine({ processes: [proc(1, "G - Roblox Studio")], windows: [win("a", "G"), win("b", "H", { writeEnabled: false })] });
    m.silent = "a";
    assert.equal((await m.close("a")).error, "window_not_answering");
    assert.equal((await m.close("b")).error, "write_mode_disabled");
    assert.equal((await m.close("nope")).error, "unknown_window");
    assert.deepEqual(m.closed, []);
  });

  test("only a yes closes; confirm: true does not replace an answer", async () => {
    for (const [answer, args, want] of [
      [false, { confirm: true }, "declined_by_user"],
      ["no_answer", { confirm: true }, "confirmation_unanswered"],
      [null, {}, "needs_confirmation"],
    ]) {
      const m = machine({ processes: [proc(1, "G - Roblox Studio")], windows: [win("a", "G")] });
      m.answer = answer;
      assert.equal((await m.close("a", args)).error, want);
      assert.deepEqual(m.closed, []);
    }
  });

  test("a pid reused while the user was thinking is not closed", async () => {
    const m = machine({ processes: [proc(1, "G - Roblox Studio")], windows: [win("a", "G")] });
    m.whileAsking = () => (m.processes = [proc(1, "G - Roblox Studio", "999")]);
    assert.equal((await m.close("a")).error, "window_changed");
    assert.deepEqual(m.closed, []);
  });

  test("a save prompt is reported as still open", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const m = machine({
      processes: [proc(1, "G - Roblox Studio")],
      windows: [win("a", "G")],
      onClose: () => (t.mock.timers.tick(60_000), true),
    });
    // The wait runs out at once: time moved while Studio was asked.
    const pending = m.close("a");
    const tick = setInterval(() => t.mock.timers.tick(5_000), 100);
    const r = await pending;
    clearInterval(tick);
    assert.equal(r.closed, false);
    assert.equal(r.stillOpen, true);
  });
});

describe("process lists", () => {
  test("Windows", () => {
    assert.deepEqual(parseWindowsList('[{"pid":4,"title":" G - Roblox Studio","startedAt":"133"}]'), [proc(4, "G - Roblox Studio", "133")]);
    assert.deepEqual(parseWindowsList("[]\r\n"), []);
    assert.throws(() => parseWindowsList('[{"pid":0,"startedAt":"1"}]'));
  });

  test("macOS, without mistaking this server for Studio", () => {
    const out = [
      "  501 Sun Dec 27 06:54:00 2026 /Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio",
      "  502 Sun Dec  7 06:54:00 2026 /usr/local/RobloxStudioMCP/node",
    ].join("\n");
    assert.deepEqual(parseMacList(out), [proc(501, "", "Sun Dec 27 06:54:00 2026")]);
  });
});

test("neither tool is in the read-only build", () => {
  for (const name of ["studio_open", "studio_close"]) assert.equal(capabilities(tool(name)).inspectorSafe, false);
});
