import { stat } from "node:fs/promises";

import { objectResult } from "../output-schema.js";
import { readTool, type ToolContext, type ToolEntry } from "../registry.js";
import { mainWindows } from "../transport.js";
import { viewportPixels } from "../vision.js";
import { VideoError, findFfmpeg, newVideoPath, pickEncoder, recordTo, storyboard, videoInfo, windowInputs } from "../video.js";
import { listStudioWindows, pickStudioWindow, viewportCrop } from "../video-window.js";

const MAX_SECONDS = 30;
const MAX_FRAMES = 16;
/** Same ceiling as an inline screenshot. */
const MAX_INLINE_CHARS = 1_400_000;

const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const v = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, v));
};

/** The place name of the Studio window a call goes to, or undefined when nothing says. */
function targetPlace(bridge: ToolContext["bridge"]): string | undefined {
  const open = bridge.listInstances?.() ?? [];
  const chosen = open.find((i) => i.id === bridge.chosenInstance);
  if (chosen) return chosen.placeName;
  const main = mainWindows(open);
  return main.length === 1 ? main[0].placeName : undefined;
}

let recording = false;

async function record(args: any, ctx: ToolContext): Promise<unknown> {
  if (process.platform !== "win32") {
    return {
      error: "unsupported_platform",
      platform: process.platform,
      hint: "Video recording is Windows only: there is no reliable way here to record just the Studio window and not what is around it. Use screenshot instead.",
    };
  }
  if (recording) return { error: "recording_in_progress", hint: "One recording at a time. Wait for the other call to return." };
  recording = true;
  try {
    const seconds = clamp(args?.seconds, 5, 1, MAX_SECONDS);
    const fps = Math.round(clamp(args?.fps, 30, 5, 60));
    const frames = Math.round(clamp(args?.frames, 9, 1, MAX_FRAMES));
    const ffmpeg = findFfmpeg();

    const pick = pickStudioWindow(await listStudioWindows(), targetPlace(ctx.bridge));
    if ("error" in pick) return pick;
    let crop = null;
    if (args?.region !== "studio") {
      const size = await viewportPixels(ctx.bridge);
      crop = size && viewportCrop(pick.window, size);
    }

    const encoder = await pickEncoder(ffmpeg);
    const inputs = await windowInputs(ffmpeg, pick.window.hwnd, fps);
    const path = await newVideoPath();
    let source = "";
    let failure: unknown;
    for (const input of inputs) {
      try {
        await recordTo(ffmpeg, input, encoder, { path, seconds, fps, crop });
        source = input.name;
        break;
      } catch (err) {
        failure ??= err;
      }
    }
    if (!source) throw failure;

    const info = await videoInfo(ffmpeg, path);
    const meta: Record<string, unknown> = {
      path,
      ...info,
      sizeBytes: (await stat(path)).size,
      region: crop ? "viewport" : "studio",
      window: pick.window.title,
      source,
    };
    const notes: string[] = [];
    if (!crop && args?.region !== "studio") notes.push("The 3D view could not be located, so the whole Studio window was recorded.");
    if (source === "gdigrab") notes.push("Recorded through the gdigrab fallback; if the 3D view is black, update to FFmpeg 8 or newer.");
    if (info.seconds < seconds - 1) notes.push(`Stopped after ${info.seconds} s: the window closed or the file reached its size limit.`);

    // The recording is good whatever happens to its preview.
    let image: string | undefined;
    try {
      const board = await storyboard(ffmpeg, path, info, frames);
      image = board.jpeg.toString("base64");
      if (image.length > MAX_INLINE_CHARS) {
        image = undefined;
        notes.push("The storyboard was too big to show. Ask for fewer frames.");
      } else {
        meta.storyboard = { columns: board.columns, rows: board.rows, times: board.times };
      }
    } catch (err) {
      notes.push(`No storyboard: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (notes.length) meta.note = notes.join(" ");
    return {
      __mcpContent: [
        ...(image ? [{ type: "image", data: image, mimeType: "image/jpeg" }] : []),
        { type: "text", text: JSON.stringify(meta) },
      ],
      __structured: meta,
    };
  } catch (err) {
    if (err instanceof VideoError) return { error: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) };
    return { error: "recording_failed", message: err instanceof Error ? err.message : String(err) };
  } finally {
    recording = false;
  }
}

export const VIDEO_TOOLS: ToolEntry[] = [
  readTool(
    {
      name: "video_record",
      // Reads Studio only, but runs ffmpeg and leaves an MP4 under CUBES_MCP_HOME.
      effects: { state: true, process: true },
      category: "viewport",
      subcategories: ["vision", "video"],
      keywords: ["video", "record", "recording", "mp4", "motion", "movement", "animation", "storyboard", "frames", "clip", "ffmpeg"],
      description:
        "Record the Studio window to an MP4 and see it as a storyboard of evenly spaced frames. For motion a screenshot cannot show. Records only Studio, never the desktop. Windows only; needs FFmpeg.",
      inputSchema: {
        type: "object",
        properties: {
          seconds: { type: "number", description: "1-30, default 5. The call waits this long." },
          region: { type: "string", enum: ["viewport", "studio"], description: "Default 'viewport', the 3D view. 'studio' is the whole window." },
          frames: { type: "number", description: "Storyboard tiles, 1-16. Default 9." },
          fps: { type: "number", description: "5-60, default 30." },
        },
      },
      outputSchema: objectResult({ path: { type: "string" }, seconds: { type: "number" }, storyboard: { type: "object" } }),
    },
    "read",
    record,
  ),
];
