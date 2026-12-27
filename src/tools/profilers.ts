import { randomUUID } from "node:crypto";
import { analyzeCapture, CaptureError, type FrameReport, type FrameWindow } from "../micro-profiler.js";
import { type ToolEntry, commandTool } from "../registry.js";
import { objectResult } from "../output-schema.js";

/**
 * Which code is slow, in a running playtest.
 *
 * The recording is plugin/src/Profilers.luau. Both are read-class: they switch an
 * engine profiler on, put it back, and never touch the place. `"transient"` and
 * not `true`, because something in Studio does change for the length of the call.
 *
 * Results are ranked lines rather than objects: they are read, not computed on,
 * and one line costs a fraction of the same row as JSON.
 */

const OLD_PLUGIN = "The installed Studio plugin is older than this tool: run `npm run setup`, then restart Studio.";

const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Number(value ?? fallback);
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback));
};

/** Send, but let an old plugin's "unknown_tool" say what to do about it. */
async function send(ctx: Parameters<ToolEntry["handler"]>[1], command: string, args: Record<string, unknown>, timeoutMs: number) {
  try {
    return { ok: true as const, value: (await ctx.bridge.send(command, args, timeoutMs)) as any };
  } catch (err: any) {
    if (err?.code !== "unknown_tool") throw err;
    return { ok: false as const, error: { error: "plugin_too_old", hint: OLD_PLUGIN } };
  }
}

const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** `profile_scripts`' answer, from what the plugin summed up. */
export function formatScriptProfile(raw: any, target: string): Record<string, unknown> {
  const seconds = Number(raw?.seconds) || 0;
  const percent = (ms: number) => (seconds > 0 ? `${(ms / (seconds * 10)).toFixed(1)}%` : "?");
  const functions = list(raw?.functions).map((f, i) => {
    const where = f.source && f.source !== "[C]" ? ` ${f.source}${f.line ? `:${f.line}` : ""}` : f.source === "[C]" ? " (engine call)" : "";
    return `${i + 1}. ${f.ms} ms ${percent(f.ms)} (own ${f.selfMs} ms) ${f.name}${where}`;
  });
  const out: Record<string, unknown> = {
    target,
    seconds,
    functions,
    scripts: list(raw?.scripts).map((s, i) => `${i + 1}. ${s.ms} ms ${percent(s.ms)} ${s.name}`),
    phases: list(raw?.phases).map((p) => `${p.name} ${p.ms} ms`),
    reading: "ms of CPU over the recording. A function's ms include what it calls; own does not. A script's ms are its own code plus the engine calls it makes.",
  };
  if (functions.length === 0) {
    out.hint = "No script used measurable CPU. Make the slow thing happen while recording, or profile the other target.";
  } else if (Number(raw?.functionCount) > functions.length) {
    out.more = `${raw.functionCount - functions.length} more functions; raise limit or use filter.`;
  }
  return out;
}

/** `profile_frames`' answer. */
export function formatFrameReport(r: FrameReport): Record<string, unknown> {
  const notes: string[] = [];
  const fps = r.frames / (r.capturedMs / 1000);
  // Studio draws about 15 fps while its window is in the background, and says so nowhere.
  if ((r.frameMs.median >= 63 && r.frameMs.median <= 70) || (r.drawnFps !== undefined && r.frames >= 10 && r.drawnFps < fps * 0.75)) {
    notes.push(
      `Studio drew ${Math.round(r.drawnFps ?? fps)} fps, as it does when its window is in the background. Bring it to the front for real render times.`,
    );
  }
  return {
    frames: `${r.frames} in ${Math.round(r.capturedMs)} ms: average ${r.frameMs.average} ms, median ${r.frameMs.median}, p95 ${r.frameMs.p95}, worst ${r.frameMs.worst}; ${r.over16ms} over 16.7 ms, ${r.over33ms} over 33 ms`,
    timers: r.timers.map(
      (t, i) =>
        `${i + 1}. ${t.msPerFrame} ms/frame ${t.percent}% ${t.group}/${t.name} (worst ${t.worstMs} ms, ${t.callsPerFrame} calls/frame, ${t.totalMsPerFrame} ms with children)`,
    ),
    groups: r.groups.map((g) => `${g.group} ${g.msPerFrame} ms/frame ${g.percent}%`),
    slowestFrames: r.slowFrames.map((f) => ({
      frame: `${f.ms} ms, ${Math.round(f.atMs)} ms in`,
      top: f.top.map((t) => `${t.ms} ms ${t.group}/${t.name}`),
      path: `${f.thread ? `${f.thread}: ` : ""}${f.path.map((p) => `${p.name} ${p.ms}`).join(" > ")}`,
    })),
    reading: "ms are a timer's own time, without timers inside it, over all threads, so percents can add up to more than 100. Waiting is left out.",
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/** The last capture, so another look at it needs no new recording. */
let lastCapture: { bytes: Buffer; window: FrameWindow; notes: string[] } | null = null;
const KEEP_MAX_BYTES = 64 * 1024 * 1024;

export const PROFILER_TOOLS: ToolEntry[] = [
  {
    ...commandTool(
      {
        name: "profile_scripts",
        category: "perf",
        subcategories: ["profile", "live", "measure"],
        keywords: ["slow", "lag", "cpu", "profiler", "script", "function", "hotspot", "performance", "expensive", "optimise"],
        description:
          "Find which functions and scripts use the CPU in a running playtest: records for a few seconds, returns them ranked with ms, percent and line. Make the slow thing happen meanwhile.",
        inputSchema: {
          type: "object",
          properties: {
            target: { type: "string", enum: ["server", "client"], description: "Default server." },
            player: { type: "string", description: "Which client in a multi-player test. Default: the first." },
            seconds: { type: "number", description: "Default 3, max 15." },
            filter: { type: "string", description: "Only functions or scripts whose name or path contains this." },
            limit: { type: "number", description: "Functions listed. Default 15, max 50." },
          },
        },
        outputSchema: objectResult({ functions: { type: "array" }, scripts: { type: "array" } }),
      },
      "script_profile",
      async (args, ctx) => {
        const a = (args ?? {}) as Record<string, any>;
        const seconds = clamp(a.seconds, 3, 0.1, 15);
        const target = a.target === "client" || (a.target === undefined && a.player) ? "client" : "server";
        const reply = await send(
          ctx,
          "script_profile",
          {
            target,
            ...(target === "client" && a.player ? { player: a.player } : {}),
            seconds,
            limit: clamp(a.limit, 15, 1, 50),
            ...(a.filter ? { filter: String(a.filter) } : {}),
          },
          (seconds + 20) * 1000,
        );
        return reply.ok ? formatScriptProfile(reply.value, target) : reply.error;
      },
    ),
    readOnly: "transient",
  },
  {
    ...commandTool(
      {
        name: "profile_frames",
        category: "perf",
        subcategories: ["profile", "live", "measure"],
        keywords: ["microprofiler", "slow", "lag", "fps", "frame", "stutter", "spike", "render", "physics", "hitch", "performance"],
        description:
          "Find where frame time goes in a running playtest (MicroProfiler): engine and script timers ranked by ms per frame, and what ran in the slowest frames. For stutter, low fps, render or physics cost; use profile_scripts for exact functions.",
        inputSchema: {
          type: "object",
          properties: {
            seconds: { type: "number", description: "Default 2, max 10." },
            filter: { type: "string", description: "Only timers whose group/name contains this, e.g. 'physics'." },
            limit: { type: "number", description: "Timers listed. Default 12, max 50." },
            last: { type: "boolean", description: "Look at the previous capture again instead of recording." },
          },
        },
        outputSchema: objectResult({ timers: { type: "array" }, slowestFrames: { type: "array" } }),
      },
      "frame_capture",
      async (args, ctx) => {
        const a = (args ?? {}) as Record<string, any>;
        const seconds = clamp(a.seconds, 2, 0.2, 10);
        let capture = lastCapture;
        if (a.last !== true) {
          const uploadId = randomUUID();
          const reply = await send(ctx, "frame_capture", { seconds, uploadId }, (seconds + 70) * 1000);
          if (!reply.ok) return reply.error;
          const meta = reply.value ?? {};
          const bytes = await ctx.bridge.takeUpload?.(uploadId);
          if (!bytes) {
            return { error: "capture_not_received", hint: "Studio recorded a capture but it did not arrive. Try a shorter one (seconds: 1)." };
          }
          const notes = list(meta.notes).map(String);
          if (Number(meta.players) > 1) {
            notes.push("Only the server is covered: in a multi-player test each client is its own process. Use profile_scripts with player for a client.");
          } else if (Number(meta.players) === 1) {
            notes.push("Server and client share one process here, so both are in these numbers.");
          }
          const window =
            typeof meta.startFrame === "number" ? { startFrame: meta.startFrame, stopFrame: meta.stopFrame } : { seconds: Number(meta.seconds) || seconds };
          capture = { bytes, window, notes };
          lastCapture = bytes.length <= KEEP_MAX_BYTES ? capture : null;
        }
        if (!capture) return { error: "no_capture", hint: "Nothing has been captured yet. Call again without last." };
        try {
          const report = formatFrameReport(
            await analyzeCapture(capture.bytes, capture.window, a.filter ? String(a.filter) : undefined, clamp(a.limit, 12, 1, 50)),
          );
          const notes = [...capture.notes, ...list(report.notes)];
          return notes.length > 0 ? { ...report, notes } : report;
        } catch (err) {
          if (!(err instanceof CaptureError)) throw err;
          return { error: "capture_unreadable", message: err.message };
        }
      },
    ),
    readOnly: "transient",
  },
];
