/**
 * A failed edit takes back only its own work.
 *
 * Cancelling a recording rewinds to the last waypoint, so every recording has to
 * open on a fresh one. Studio's own behaviour can't run here; it was checked by
 * hand in a throwaway place. This pins that no path opens a recording unsealed.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import "./_fixtures.mjs";

const srcDir = new URL("../../plugin/src/", import.meta.url);
const read = (file) => readFile(new URL(file, srcDir), "utf8");

describe("undo scope", () => {
  test("the plugin opens recordings only through Undo.begin", async () => {
    const files = (await readdir(srcDir)).filter((f) => f.endsWith(".luau") && f !== "Undo.luau");
    const direct = [];
    for (const file of files) {
      if (/:TryBeginRecording\(/.test(await read(file))) direct.push(file);
    }
    assert.deepEqual(direct, [], "these would undo earlier edits when they fail");
  });

  test("Undo.begin seals earlier edits before it records", async () => {
    const body = (await read("Undo.luau")).split("function Undo.begin")[1];
    const seal = body.indexOf("Undo.seal()");
    assert.ok(seal >= 0 && seal < body.indexOf(":TryBeginRecording("), "seal must come first");
  });

  test("an eval that records is sealed before it runs, and other evals keep Redo", async () => {
    const evalBranch = (await read("Transport.luau")).split('if tool == "eval" then')[1];
    const seal = evalBranch.search(/if string\.find\(src, "TryBeginRecording", 1, true\) then\s+Undo\.seal\(\)\s+end/);
    assert.ok(seal >= 0, "sealing must be there, and only for chunks that record");
    assert.ok(seal < evalBranch.indexOf("pcall(fn)"), "sealing after the chunk ran is too late");
  });

  test("every tool that records hands the recording over, so a crash can close it", async () => {
    // Left open, it blocks every later recording and the seal before it.
    const toolsDir = new URL("../../src/tools/", import.meta.url);
    const leaky = [];
    for (const file of (await readdir(toolsDir)).filter((f) => f.endsWith(".ts"))) {
      const source = await readFile(new URL(file, toolsDir), "utf8");
      for (const match of source.matchAll(/local (\w+) = CHS:TryBeginRecording\(.*\)\r?\n([\s\S]{0,160})/g)) {
        if (!match[2].includes(`_G.__CUBES_MCP_UNDO = ${match[1]}`)) leaky.push(`${file}: ${match[0].split("\n")[0]}`);
      }
    }
    assert.deepEqual(leaky, []);
  });
});
