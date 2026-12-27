/**
 * tune and client_eval run in the game's own script VM unless told otherwise,
 * and always say which VM a chunk ran in. The chunks this server writes itself
 * need plugin-level APIs, so they must ask for the plugin's.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { PLAYTEST_TOOLS } from "../../dist/tools/playtest.js";
import "./_fixtures.mjs";

async function run(name, args, reply) {
  const sent = [];
  const out = await PLAYTEST_TOOLS.find((t) => t.name === name).handler(args, {
    bridge: {
      connected: true,
      writeEnabled: true,
      async send(command, payload) {
        sent.push({ command, payload });
        return reply;
      },
    },
  });
  return { out, sent };
}

describe("eval context", () => {
  for (const name of ["tune", "client_eval"]) {
    test(`${name} asks for the game's VM by default and unwraps the answer`, async () => {
      for (const value of [5, false, { __void: true }, { a: [1] }]) {
        const { out, sent } = await run(name, { luau: "return 1" }, { __evalContext: "game", value });
        assert.equal(sent[0].payload.context, "game");
        assert.deepEqual(out, { result: value, context: "game" });
      }
    });

    test(`${name} says so when it fell back`, async () => {
      const { out } = await run(name, { luau: "return 1" }, { __evalContext: "plugin", value: 1, fellBack: "no bridge" });
      assert.equal(out.result, 1);
      assert.equal(out.context, "plugin");
      assert.match(out.warning, /no bridge/);
    });

    test(`${name} against an older plugin says the VM was the plugin's`, async () => {
      for (const reply of [7, { hp: 1, __via: "loadstring" }, null]) {
        const { out } = await run(name, { luau: "return 1" }, reply);
        assert.deepEqual(out.result, reply);
        assert.equal(out.context, "plugin");
        assert.match(out.warning, /npm run setup/);
      }
    });

    test(`${name} with context plugin gets the bare value and no warning`, async () => {
      const { out, sent } = await run(name, { luau: "return 1", context: "plugin" }, 1);
      assert.equal(sent[0].payload.context, "plugin");
      assert.deepEqual(out, { result: 1, context: "plugin" });
    });
  }

  test("the server's own chunks stay in the plugin's VM", async () => {
    for (const [name, args] of [
      ["character_goto", { to: "1,2,3" }],
      ["player_input", { actions: [{ do: "wait", seconds: 1 }] }],
      ["ui_inspect", { player: "Player2" }],
    ]) {
      const { sent } = await run(name, args, {});
      assert.equal(sent[0].payload.context, "plugin", name);
    }
  });
});

describe("the game-VM bridge", () => {
  const read = (file) => readFile(new URL(`../../plugin/src/${file}`, import.meta.url), "utf8");

  test("Transport passes context on for both commands", async () => {
    const text = await read("Transport.luau");
    assert.equal((text.match(/luau = args\.luau, context = args\.context/g) ?? []).length, 2);
  });

  test("only the play DataModel's bus loads it, and only while running", async () => {
    const text = await read("GameEval.luau");
    const ensure = text.slice(text.indexOf("local function ensureBridge"));
    assert.ok(ensure.indexOf("RunService:IsRunning()") < ensure.indexOf("Instance.new"));
    assert.doesNotMatch(await read("init.server.luau"), /GameEval/);
  });

  test("a chunk the bridge picked up is never handed back to run again", async () => {
    const text = await read("GameEval.luau");
    const bridge = text.slice(text.indexOf("bridge.OnInvoke"), text.indexOf("bridge.Parent = script"));
    assert.ok(bridge.indexOf('"Cancelled"') < bridge.indexOf('"Started"'));
    assert.ok(bridge.indexOf('"Started"') < bridge.indexOf("require"));
  });
});
