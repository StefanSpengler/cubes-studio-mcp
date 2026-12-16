/**
 * Several agents on one Studio (agents.ts).
 *
 * Each agent is its own server copy, so "another agent" here is a second id
 * written into the shared state file by hand. What is pinned: nobody ends a
 * playtest someone else is in the middle of, a dead owner cannot hold one
 * forever, two agents do not share the user's save, and a whole-script write
 * cannot wipe a change its author never saw.
 */
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { TEST_STATE_DIR } from "./_fixtures.mjs";
import { AGENT_ID, PLAYTEST_LEASE_MS, markScriptRead, scriptReadAt, touch } from "../../dist/agents.js";
import { PLAYTEST_TOOLS } from "../../dist/tools/playtest.js";
import { recordVersions, writtenByAnother } from "../../dist/script-history.js";
import { createMcpServer } from "../../dist/server.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const STATE = join(TEST_STATE_DIR, "agents.json");
const OTHER = "other-ag";
const tool = (name) => PLAYTEST_TOOLS.find((t) => t.name === name);

/** A live agent as the state file holds it. This process stands in for the other one's. */
const seenAt = (at) => ({ at, pid: process.pid });
const OTHERS = new Set([OTHER]);

function shared() {
  return JSON.parse(readFileSync(STATE, "utf8"));
}

/** Pretend another agent started the playtest, and last made a call `quietMs` ago. */
function otherOwns(quietMs = 1000) {
  const now = Date.now();
  writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seenAt(now - quietMs) }, playtest: { owner: OTHER, startedAt: now - quietMs - 5000 } }));
}

function bridge({ running = true } = {}) {
  const sent = [];
  return {
    sent,
    connected: true,
    writeEnabled: true,
    async send(cmd, args) {
      sent.push({ cmd, args });
      if (cmd === "playtest_result") return { running, busLive: running };
      return { ok: true };
    },
  };
}

beforeEach(() => rmSync(STATE, { force: true }));

describe("playtest owner", () => {
  test("starting one makes this agent its owner", async () => {
    const b = bridge();
    await tool("playtest_play").handler({}, { bridge: b });
    assert.equal(shared().playtest.owner, AGENT_ID);
  });

  test("another agent's live playtest cannot be stopped", async () => {
    otherOwns();
    const b = bridge({ running: true });
    const res = await tool("playtest_stop").handler({}, { bridge: b });
    assert.equal(res.error, "playtest_owned");
    assert.ok(!b.sent.some((c) => c.cmd === "playtest_stop"), "the stop must never reach Studio");
  });

  test("nor restarted, by play or by run mode", async () => {
    for (const name of ["playtest_play", "playtest_run_mode"]) {
      otherOwns();
      const b = bridge({ running: true });
      const res = await tool(name).handler({}, { bridge: b });
      assert.equal(res.error, "playtest_owned", name);
      assert.ok(!b.sent.some((c) => c.cmd === name), `${name} must never reach Studio`);
    }
  });

  test("the owner stops its own, and that frees it", async () => {
    const b = bridge();
    await tool("playtest_play").handler({}, { bridge: b });
    const res = await tool("playtest_stop").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    assert.equal(shared().playtest, undefined);
  });

  test("an owner quiet for the whole lease loses it", async () => {
    otherOwns(PLAYTEST_LEASE_MS + 1000);
    const b = bridge({ running: true });
    const res = await tool("playtest_stop").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    assert.ok(b.sent.some((c) => c.cmd === "playtest_stop"));
  });

  test("a playtest Studio says is over belongs to nobody", async () => {
    // The user pressed Stop by hand, or it crashed: the claim is stale.
    otherOwns();
    const b = bridge({ running: false });
    const res = await tool("playtest_play").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    assert.equal(shared().playtest.owner, AGENT_ID);
  });

  test("a failed start claims nothing", async () => {
    const b = { connected: true, writeEnabled: true, async send() { return { error: "already_running" }; } };
    await tool("playtest_play").handler({}, { bridge: b });
    assert.equal(shared().playtest, undefined);
  });

  test("a start that throws claims nothing, and a failed restart keeps the owner's claim", async () => {
    const boom = { connected: true, writeEnabled: true, async send() { throw new Error("studio_timeout"); } };
    await assert.rejects(tool("playtest_play").handler({}, { bridge: boom }));
    assert.equal(shared().playtest, undefined);
    await tool("playtest_play").handler({}, { bridge: bridge() });
    const again = { connected: true, writeEnabled: true, async send() { return { error: "already_running" }; } };
    await tool("playtest_play").handler({}, { bridge: again });
    assert.equal(shared().playtest.owner, AGENT_ID);
  });

  test("a lock left by a dead process is broken at once", async () => {
    writeFileSync(`${STATE}.lock`, String(2 ** 22 + 12345));
    const started = Date.now();
    await tool("playtest_play").handler({}, { bridge: bridge() });
    assert.equal(shared().playtest.owner, AGENT_ID);
    assert.ok(Date.now() - started < 1000);
  });
});

describe("fresh save", () => {
  const playArgs = async (args) => {
    const b = bridge();
    const res = await tool("playtest_play").handler(args, { bridge: b });
    return { res, args: b.sent.find((c) => c.cmd === "playtest_play").args };
  };

  test("alone, the user's own save is used", async () => {
    const { res, args } = await playArgs({});
    assert.equal(args.testArgs, undefined);
    assert.equal(res.freshSave, false);
  });

  test("with another agent active, a fresh save is asked for", async () => {
    writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seenAt(Date.now()) } }));
    const { res, args } = await playArgs({ testArgs: { level: 3 } });
    assert.deepEqual(args.testArgs, { level: 3, freshSave: true });
    assert.equal(res.freshSave, true);
  });

  test("an agent not heard from for ten minutes does not count", async () => {
    writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seenAt(Date.now() - 11 * 60_000) } }));
    const { args } = await playArgs({});
    assert.equal(args.testArgs, undefined);
  });

  test("fresh can be asked for, and refused, by hand", async () => {
    assert.deepEqual((await playArgs({ fresh: true })).args.testArgs, { freshSave: true });
    writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seenAt(Date.now()) } }));
    assert.equal((await playArgs({ fresh: false })).args.testArgs, undefined);
  });

  test("the flag itself never reaches the plugin, and odd testArgs are left alone", async () => {
    const { args } = await playArgs({ fresh: true, testArgs: "raw" });
    assert.equal("fresh" in args, false);
    assert.equal(args.testArgs, "raw");
  });
});

describe("heartbeat", () => {
  test("touch records this agent and forgets ones long gone", async () => {
    writeFileSync(STATE, JSON.stringify({ seen: { gone: seenAt(Date.now() - 11 * 60_000), [OTHER]: seenAt(Date.now()) } }));
    await touch(Date.now(), true);
    const seen = shared().seen;
    assert.ok(seen[AGENT_ID]);
    assert.ok(seen[OTHER]);
    assert.equal(seen.gone, undefined);
  });

  test("an agent whose process is gone stops counting at once", async () => {
    // A killed server never says goodbye. Its playtest claim goes with it.
    const now = Date.now();
    const dead = { at: now, pid: 2 ** 22 + 12345 };
    writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: dead }, playtest: { owner: OTHER, startedAt: now } }));
    const b = bridge({ running: true });
    const res = await tool("playtest_stop").handler({}, { bridge: b });
    assert.equal(res.ok, true);
    const { args } = { args: (await (async () => { const b2 = bridge(); await tool("playtest_play").handler({}, { bridge: b2 }); return b2.sent.find((c) => c.cmd === "playtest_play"); })()).args };
    assert.equal(args.testArgs, undefined);
  });

  test("many writers at once lose nothing", async () => {
    const { claimPlaytest } = await import("../../dist/agents.js");
    await Promise.all([claimPlaytest(), ...Array.from({ length: 20 }, (_, i) => touch(Date.now() + i, true))]);
    assert.equal(shared().playtest.owner, AGENT_ID);
  });

  test("a corrupt state file is treated as empty", async () => {
    writeFileSync(STATE, "{not json");
    await touch(Date.now(), true);
    assert.ok(shared().seen[AGENT_ID]);
  });
});

describe("two writers, one script", () => {
  const PLACE = "place-777";
  const v = (path, source, action = "after-edit") => ({ path, class: "ModuleScript", action, source });

  test("a script another agent wrote, unread since, is a clash", async () => {
    await recordVersions(PLACE, [v("SSS.A", "theirs")], "mutate", OTHER);
    const clash = await writtenByAnother(PLACE, [{ path: "SSS.A", source: "theirs" }], AGENT_ID, scriptReadAt, OTHERS);
    assert.equal(clash?.path, "SSS.A");
    assert.equal(clash?.by, OTHER);
  });

  test("reading it clears the clash", async () => {
    await recordVersions(PLACE, [v("SSS.B", "theirs")], "mutate", OTHER);
    markScriptRead("SSS.B", Date.now() + 1000);
    assert.equal(await writtenByAnother(PLACE, [{ path: "SSS.B", source: "theirs" }], AGENT_ID, scriptReadAt, OTHERS), null);
  });

  test("a read from before their write does not count", async () => {
    markScriptRead("SSS.C", Date.now() - 60_000);
    await recordVersions(PLACE, [v("SSS.C", "theirs")], "mutate", OTHER);
    assert.ok(await writtenByAnother(PLACE, [{ path: "SSS.C", source: "theirs" }], AGENT_ID, scriptReadAt, OTHERS));
  });

  test("this agent's own last write is never a clash", async () => {
    await recordVersions(PLACE, [v("SSS.D", "mine")], "mutate", AGENT_ID);
    assert.equal(await writtenByAnother(PLACE, [{ path: "SSS.D", source: "mine" }], AGENT_ID, scriptReadAt, OTHERS), null);
  });

  test("source that is no longer what they wrote has no author", async () => {
    // Changed by hand in Studio since. Nothing here knows who did that.
    await recordVersions(PLACE, [v("SSS.E", "theirs")], "mutate", OTHER);
    assert.equal(await writtenByAnother(PLACE, [{ path: "SSS.E", source: "edited by hand" }], AGENT_ID, scriptReadAt, OTHERS), null);
  });

  test("an author who has left is not a clash", async () => {
    await recordVersions(PLACE, [v("SSS.G", "theirs")], "mutate", OTHER);
    assert.equal(await writtenByAnother(PLACE, [{ path: "SSS.G", source: "theirs" }], AGENT_ID, scriptReadAt, new Set()), null);
  });

  test("finding their source again before a delete does not erase the author", async () => {
    await recordVersions(PLACE, [v("SSS.H", "theirs")], "mutate", OTHER);
    await recordVersions(PLACE, [v("SSS.H", "theirs", "before-delete")], "mutate", AGENT_ID);
    assert.ok(await writtenByAnother(PLACE, [{ path: "SSS.H", source: "theirs" }], AGENT_ID, scriptReadAt, OTHERS));
  });

  test("a 'before' version carries no author", async () => {
    await recordVersions(PLACE, [v("SSS.F", "found", "before-edit")], "mutate", OTHER);
    assert.equal(await writtenByAnother(PLACE, [{ path: "SSS.F", source: "found" }], AGENT_ID, scriptReadAt, OTHERS), null);
  });

  test("end to end: the write is refused, then goes through after script_read", async () => {
    const path = "ServerScriptService.Shared.Money";
    let source = "return 1 -- theirs";
    const sent = [];
    const transport = {
      connected: true,
      writeEnabled: true,
      async send(cmd, args) {
        sent.push(cmd);
        if (cmd === "mutate") return { applied: true, changes: [] };
        const luau = String(args?.luau ?? "");
        // captureScriptHistory's snapshot of what the batch is about to replace.
        if (luau.includes("placeId = game.PlaceId")) {
          return { placeId: 778, placeName: "T", items: [{ i: 0, kind: "set", path, class: "ModuleScript", source }] };
        }
        // script_edit's own read of the source.
        if (luau.includes("source = inst.Source }")) return { path, ref: "s1", source };
        // script_read: three lines, of which the caller may ask for fewer.
        const endLine = /endLine\\*":1/.test(luau) ? 1 : 3;
        return { ref: "s1", path, class: "ModuleScript", totalLines: 3, startLine: 1, endLine, lines: [] };
      },
    };
    await recordVersions("place-778", [v(path, source)], "mutate", OTHER);
    writeFileSync(STATE, JSON.stringify({ seen: { [OTHER]: seenAt(Date.now()) } }));

    const server = createMcpServer(transport);
    const call = async (name, args) => {
      const res = await server._requestHandlers.get(CallToolRequestSchema.shape.method.value)(
        { method: "tools/call", params: { name, arguments: args } },
        {},
      );
      return res.structuredContent ?? JSON.parse(res.content[0].text);
    };
    const write = { ops: [{ op: "set", target: path, props: { Source: "return 2 -- mine, from a stale read" } }], confirm: true };

    const refused = await call("mutate", write);
    assert.equal(refused.error, "script_changed_by_another_agent", JSON.stringify(refused).slice(0, 300));
    assert.ok(!sent.includes("mutate"), "the stale write must never reach Studio");

    await call("search_tools", { query: "script_read source" });
    await call("search_tools", { query: "script_edit patch" });
    await new Promise((r) => setTimeout(r, 5));

    // Neither a failed edit nor a look at one line counts as having read it.
    const edit = await call("script_edit", { target: path, edits: [{ find: "not in there", replace: "x" }], confirm: true });
    assert.equal(edit.error, "find_not_found");
    await call("script_read", { target: path, startLine: 1, endLine: 1 });
    assert.equal((await call("mutate", write)).error, "script_changed_by_another_agent");
    assert.ok(!sent.includes("mutate"));

    await call("script_read", { target: path });
    const ok = await call("mutate", write);
    assert.equal(ok.error, undefined, JSON.stringify(ok).slice(0, 300));
    assert.ok(sent.includes("mutate"));
  });
});
