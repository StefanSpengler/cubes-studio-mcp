/** network_simulate, device_simulate and device_screenshots: where they apply and how they clean up. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import "./_fixtures.mjs";
import { ALL_TOOLS } from "../../dist/tools/index.js";
import { BridgeError } from "../../dist/transport.js";

const call = (name, args, ctx) => ALL_TOOLS.find((t) => t.name === name).handler(args, ctx);

/** Read a `JSONDecode("...")` argument back out of generated Luau. */
const decoded = (luau, name) => {
  const m = new RegExp(`local ${name} = HttpService:JSONDecode\\((".*")\\)`).exec(luau);
  return JSON.parse(JSON.parse(m[1]));
};

function studio({ players, running = !!players, fail = {}, state = { device: "default", simulating: false }, capture } = {}) {
  const sent = [];
  const bridge = {
    connected: true,
    async send(tool, args) {
      if (tool === "playtest_result") return { running, players };
      if (tool === "capture") return capture ?? { png: "aGk=" };
      sent.push({ where: tool === "eval" ? "edit" : args.player, luau: args.luau });
      const bad = fail[args.player ?? "edit"]?.(args.luau);
      if (bad) throw new BridgeError("runtime_error", bad);
      return { state, __via: "loadstring" };
    },
  };
  return { sent, ctx: { bridge } };
}

describe("network_simulate", () => {
  test("a preset reaches every client, both ways, and says how to turn it off", async () => {
    const s = studio({ players: ["Player1", "Player2"] });
    const r = await call("network_simulate", { action: "set", profile: "poor", latencyMs: 200 }, s.ctx);
    assert.deepEqual(s.sent.map((c) => c.where), ["Player1", "Player2"]);
    assert.deepEqual(decoded(s.sent[0].luau, "desired"), {
      InboundNetworkMinDelayMs: 200,
      InboundNetworkJitterMs: 100,
      InboundNetworkLossPercent: 0.5,
      OutboundNetworkMinDelayMs: 200,
      OutboundNetworkJitterMs: 100,
      OutboundNetworkLossPercent: 0.5,
    });
    assert.match(r.note, /reset/);
    assert.equal("__via" in r.targets.Player1, false);
  });

  test("with no test running it applies to the edit place, and one direction is one direction", async () => {
    const s = studio();
    await call("network_simulate", { action: "set", latencyMs: 80, direction: "download" }, s.ctx);
    assert.equal(s.sent[0].where, "edit");
    assert.deepEqual(decoded(s.sent[0].luau, "desired"), { InboundNetworkMinDelayMs: 80 });
  });

  test("reset clears the edit place and every client; get changes nothing", async () => {
    const s = studio({ players: ["P"] });
    await call("network_simulate", { action: "reset" }, s.ctx);
    assert.deepEqual(s.sent.map((c) => c.where), ["edit", "P"]);
    assert.deepEqual(Object.values(decoded(s.sent[0].luau, "desired")), [0, 0, 0, 0, 0, 0]);
    s.sent.length = 0;
    await call("network_simulate", { action: "get" }, s.ctx);
    assert.deepEqual(decoded(s.sent[0].luau, "desired"), {});
  });

  test("impossible values are refused before Studio hears of them", async () => {
    const s = studio();
    for (const args of [{}, { lossPercent: 5 }, { latencyMs: -1 }]) {
      assert.equal((await call("network_simulate", { action: "set", ...args }, s.ctx)).error, "bad_args");
    }
    assert.equal((await call("network_simulate", { action: "set", profile: "good", player: "P" }, s.ctx)).error, "bad_args");
    assert.deepEqual(s.sent, []);
  });

  test("a partial failure names who failed and that the rest is on", async () => {
    const s = studio({ players: ["A", "B"], fail: { B: () => "gone" } });
    const r = await call("network_simulate", { action: "set", profile: "good" }, s.ctx);
    assert.equal(r.error, "set_failed");
    assert.match(r.hint, /B.*others.*reset/);
  });
});

describe("device_simulate", () => {
  test("list asks once, in the edit place", async () => {
    const s = studio({ players: ["P"] });
    await call("device_simulate", { action: "list" }, s.ctx);
    assert.deepEqual(s.sent.map((c) => c.where), ["edit"]);
  });

  test("set needs something to set, and both sides of a size", async () => {
    const s = studio();
    assert.equal((await call("device_simulate", { action: "set" }, s.ctx)).error, "bad_args");
    assert.equal((await call("device_simulate", { action: "set", width: 5 }, s.ctx)).error, "bad_args");
  });
});

describe("device_screenshots", () => {
  const devices = [{ device: "phone" }, { device: "bad" }];
  const ops = (s) => s.sent.map((c) => [decoded(c.luau, "op"), decoded(c.luau, "want").device]);
  const fail = { edit: (luau) => (luau.includes("bad") ? "no such device" : null) };

  test("one bad device does not stop the rest or the restore", async () => {
    const s = studio({ fail });
    const r = await call("device_screenshots", { devices, settleSeconds: 0 }, s.ctx);
    assert.equal(r.__mcpContent.filter((c) => c.type === "image").length, 1);
    assert.equal(r.__structured.shots[1].error, "runtime_error");
    assert.equal(r.__structured.restored, true);
    assert.deepEqual(ops(s), [["get", undefined], ["set", "phone"], ["set", "bad"], ["reset", undefined]]);
  });

  test("the user's own device comes back; a custom one is not risked", async () => {
    const state = { device: "tablet", simulating: true, builtIn: true, orientation: "Portrait", resolution: { width: 10, height: 20 } };
    const s = studio({ state });
    await call("device_screenshots", { devices: [devices[0]], settleSeconds: 0 }, s.ctx);
    assert.deepEqual(decoded(s.sent.at(-1).luau, "want"), { device: "tablet", orientation: "Portrait", width: 10, height: 20 });
    const custom = studio({ state: { ...state, builtIn: false } });
    assert.equal((await call("device_screenshots", { devices }, custom.ctx)).error, "custom_device_active");
    assert.equal(custom.sent.length, 1);
  });
});
