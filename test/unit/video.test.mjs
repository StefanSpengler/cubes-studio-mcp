/**
 * Choosing the window, and the ffmpeg half against a generated test picture.
 * Capturing a real Studio window needs Windows and is a manual check.
 */
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseWindowList, pickStudioWindow, titleMatches, viewportCrop } from "../../dist/video-window.js";
import { findFfmpeg, installHint, pickEncoder, recordTo, storyboard, videoInfo } from "../../dist/video.js";
import { ALL_TOOLS } from "../../dist/tools/index.js";
import { capabilities } from "../../dist/registry.js";

const win = (title, over = {}) => ({ hwnd: 1, title: `${title} - Roblox Studio`, minimized: false, w: 1000, h: 800, children: [], ...over });

describe("choosing the Studio window", () => {
  test("titles name the place, or a local file's path", () => {
    assert.ok(titleMatches("Shop - Roblox Studio", "Shop"));
    assert.ok(titleMatches("C:\\games\\Shop.rbxl - Roblox Studio", "Shop.rbxl"));
    assert.ok(titleMatches("C:\\games\\Shop.rbxl - Roblox Studio", "Shop"));
    assert.ok(!titleMatches("Shop 2 - Roblox Studio", "Shop"));
    assert.ok(!titleMatches("Shop - Notepad", "Shop"));
  });

  test("one window is used; several need exactly one match", () => {
    const [a, b] = [win("Shop"), win("Obby")];
    assert.equal(pickStudioWindow([a], undefined).window, a);
    assert.equal(pickStudioWindow([a, b], "Obby").window, b);
    assert.equal(pickStudioWindow([a, b], undefined).error, "studio_window_ambiguous");
    assert.equal(pickStudioWindow([a, b], "Other").error, "studio_window_ambiguous");
    assert.equal(pickStudioWindow([a, win("Shop")], "Shop").error, "studio_window_ambiguous");
    assert.equal(pickStudioWindow([], "Shop").error, "studio_window_not_found");
    assert.equal(pickStudioWindow([win("Shop", { minimized: true })], "Shop").error, "studio_minimized");
  });

  test("the window list survives non-ASCII titles", () => {
    const title = Buffer.from("Läden ⚡ - Roblox Studio").toString("base64");
    assert.equal(parseWindowList(JSON.stringify([win("x", { title })]))[0].title, "Läden ⚡ - Roblox Studio");
  });

  test("the 3D view is the child of the camera's size, at any display scale", () => {
    const w = win("Shop", { children: [[0, 0, 1000, 800], [100, 200, 600, 400]] });
    assert.deepEqual(viewportCrop(w, { w: 600, h: 400 }), { x: 0.1, y: 0.25, w: 0.6, h: 0.5 });
    assert.deepEqual(viewportCrop(w, { w: 400, h: 267 }), { x: 0.1, y: 0.25, w: 0.6, h: 0.5 });
    assert.equal(viewportCrop(w, { w: 333, h: 111 }), null);
  });
});

describe("video_record", () => {
  const tool = ALL_TOOLS.find((t) => t.name === "video_record");

  test("declares the process and the file, and needs no writes toggle", () => {
    const cap = capabilities(tool);
    assert.deepEqual([cap.write, cap.writesDisk, cap.spawnsProcess, cap.inspectorSafe], [false, true, true, false]);
  });

  test("says so where it cannot record only Studio", { skip: process.platform === "win32" }, async () => {
    assert.equal((await tool.handler({}, { bridge: { connected: false } })).error, "unsupported_platform");
  });

  test("a missing ffmpeg names the install command", () => {
    const saved = process.env.CUBES_MCP_FFMPEG;
    process.env.CUBES_MCP_FFMPEG = join(tmpdir(), "no-such-ffmpeg");
    try {
      assert.throws(findFfmpeg, (err) => err.code === "ffmpeg_not_found" && /install/.test(err.hint));
    } finally {
      if (saved === undefined) delete process.env.CUBES_MCP_FFMPEG;
      else process.env.CUBES_MCP_FFMPEG = saved;
    }
    assert.match(installHint("win32"), /winget install Gyan\.FFmpeg/);
    assert.match(installHint("darwin"), /brew install ffmpeg/);
  });
});

let ffmpeg = null;
try {
  ffmpeg = findFfmpeg();
} catch {
  // Not installed here; the encoding tests are skipped.
}

describe("encoding with ffmpeg", { skip: ffmpeg ? false : "ffmpeg is not installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "cubes video's-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const source = { name: "test", args: ["-f", "lavfi", "-i", "testsrc2=size=1921x1081:rate=30"], filter: "[0:v]null" };

  test("crops, bounds the size and makes a storyboard", async () => {
    const path = join(dir, "a.mp4");
    const encoder = await pickEncoder(ffmpeg);
    await recordTo(ffmpeg, source, encoder, { path, seconds: 2, fps: 10, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } });
    const info = await videoInfo(ffmpeg, path);
    assert.ok(Math.abs(info.seconds - 2) < 0.2, `${info.seconds} s`);
    assert.equal(info.width, 1280);
    assert.ok(Math.abs(info.height - 720) <= 2);

    const board = await storyboard(ffmpeg, path, info, 5);
    assert.deepEqual([board.columns, board.rows, board.times], [3, 2, [0.2, 0.6, 1, 1.4, 1.8]]);
    assert.equal(board.jpeg.subarray(0, 2).toString("hex"), "ffd8");
    assert.ok(board.jpeg.length < 1_000_000);
  });

  test("a failed recording leaves no file, and touches no other", async () => {
    const path = join(dir, "b.mp4");
    const bad = { name: "test", args: [], filter: "nosuchfilter" };
    await assert.rejects(recordTo(ffmpeg, bad, ["-c:v", "mpeg4"], { path, seconds: 1, fps: 10 }), { code: "recording_failed" });
    assert.ok(!existsSync(path));
    assert.ok(statSync(join(dir, "a.mp4")).size > 0);
  });
});
