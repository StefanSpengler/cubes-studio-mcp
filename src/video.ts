/**
 * Recording the Studio window to an MP4 with FFmpeg.
 *
 * Adapted from chrrxs/robloxstudio-mcp (MIT).
 *
 * Roblox has no engine API that hands a plugin the bytes of a video, and
 * repeated screenshots are far too slow to show motion. So the server records
 * the window itself, by handle, and never the desktop:
 *
 *   gfxcapture  Windows Graphics Capture, FFmpeg 8+. Reads the window's own
 *               composited surface, so windows on top of Studio are not in it.
 *   gdigrab     the fallback for older builds, and for sessions with no capture
 *               service (0x80070424). Also reads by handle, through GDI.
 *
 * macOS is refused rather than approximated: avfoundation records a whole
 * display, and cropping that to Studio's rectangle still records whatever
 * window is in front of it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

import { stateDir } from "./paths.js";
import type { Crop } from "./video-window.js";

const PROBE_TIMEOUT_MS = 15_000;
const STORYBOARD_TIMEOUT_MS = 60_000;
/** Allowed past the requested length, for start-up and writing the index. */
const RECORD_SLACK_MS = 20_000;
/** Longest edge of the video. */
const MAX_EDGE = 1280;
/** FFmpeg stops here even if the time is not up. */
const MAX_FILE_BYTES = 200_000_000;
const STORYBOARD_WIDTH = 1200;
const STORYBOARD_PADDING = 4;
const MAX_STDOUT_BYTES = 8_000_000;

const VIDEO_PREFIX = "studio-";
const KEPT_VIDEOS = 20;
/** Another server sharing the directory may still be writing a young file. */
const PRUNE_GRACE_MS = 10 * 60_000;

export class VideoError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function installHint(platform: NodeJS.Platform = process.platform): string {
  const command =
    platform === "win32" ? "winget install Gyan.FFmpeg" : platform === "darwin" ? "brew install ffmpeg" : "sudo apt install ffmpeg";
  return `Ask the user to run \`${command}\` (FFmpeg 8 or newer is best) and restart the MCP client, or set CUBES_MCP_FFMPEG to the absolute path of ffmpeg.`;
}

/**
 * ffmpeg as an absolute path: CUBES_MCP_FFMPEG if set, else the first absolute
 * PATH entry that has it. Never the bare name, which Windows would look up in
 * the working directory first.
 */
export function findFfmpeg(): string {
  const explicit = process.env.CUBES_MCP_FFMPEG;
  if (explicit) {
    if (isAbsolute(explicit) && existsSync(explicit)) return explicit;
    throw new VideoError("ffmpeg_not_found", "CUBES_MCP_FFMPEG is not the absolute path of an existing file.", installHint());
  }
  const win = process.platform === "win32";
  const dirs = (process.env.PATH ?? "").split(delimiter);
  // winget puts its links here, and a client started before the install does not have it on PATH yet.
  if (win && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  for (const dir of dirs) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, win ? "ffmpeg.exe" : "ffmpeg");
    if (existsSync(candidate)) return candidate;
  }
  throw new VideoError("ffmpeg_not_found", "Recording video needs FFmpeg, and it is not installed.", installHint());
}

const live = new Set<ChildProcess>();
let exitHook = false;

/** Run ffmpeg to the end. Settles only once the process is gone, so its files can be deleted. */
function runFfmpeg(ffmpeg: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  if (!exitHook) {
    exitHook = true;
    // An orphaned encoder would keep recording after the server is gone.
    process.once("exit", () => live.forEach((child) => child.kill("SIGKILL")));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-nostdin", ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    live.add(child);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let killed = "";
    const stop = (why: string) => {
      killed ||= why;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(`ffmpeg did not finish within ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      if (bytes > MAX_STDOUT_BYTES) stop("ffmpeg returned too much data");
      else chunks.push(d);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      if (stderr.length < 65_536) stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      live.delete(child);
      reject(new VideoError("ffmpeg_failed", `could not start ffmpeg: ${err.message}`, installHint()));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      live.delete(child);
      if (killed) reject(new VideoError("ffmpeg_failed", killed));
      else resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
  });
}

/** The first few distinct messages: ffmpeg prints the cause first and shutdown noise after it. */
function stderrSummary(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.replace(/^(?:\[[^\]]*@\s*[0-9a-fA-Fx]+\]\s*)+/, "").trim());
  return [...new Set(lines.filter(Boolean))].slice(0, 3).join(" | ").slice(0, 600);
}

/** Where frames come from: input arguments, and the head of the filter chain. */
export interface VideoInput {
  name: string;
  args: string[];
  filter: string;
}

/** The ways this ffmpeg can record one window by handle, best first. */
export async function windowInputs(ffmpeg: string, hwnd: number, fps: number): Promise<VideoInput[]> {
  const has = async (what: string, marker: string) =>
    (await runFfmpeg(ffmpeg, ["-h", what], PROBE_TIMEOUT_MS)).stdout.toString("utf8").includes(marker);
  const inputs: VideoInput[] = [];
  if (await has("filter=gfxcapture", "Filter gfxcapture")) {
    inputs.push({
      name: "gfxcapture",
      args: [],
      filter: `gfxcapture=hwnd=${hwnd}:capture_cursor=0:max_framerate=${fps},hwdownload,format=bgra`,
    });
  }
  if (await has("demuxer=gdigrab", "Demuxer gdigrab")) {
    inputs.push({
      name: "gdigrab",
      args: ["-f", "gdigrab", "-framerate", String(fps), "-draw_mouse", "0", "-i", `hwnd=${hwnd}`],
      filter: "[0:v]null",
    });
  }
  if (inputs.length === 0) {
    throw new VideoError("ffmpeg_unsupported", "This ffmpeg can record a window through neither gfxcapture nor gdigrab.", installHint());
  }
  return inputs;
}

const ENCODERS: Array<[string, string[]]> = [
  ["libx264", ["-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]],
  ["h264_mf", ["-b:v", "8M", "-pix_fmt", "nv12"]],
  ["mpeg4", ["-q:v", "4", "-pix_fmt", "yuv420p"]],
];

/** Encoder arguments for the best H.264 encoder this ffmpeg has. */
export async function pickEncoder(ffmpeg: string): Promise<string[]> {
  const list = (await runFfmpeg(ffmpeg, ["-encoders"], PROBE_TIMEOUT_MS)).stdout.toString("utf8");
  for (const [name, args] of ENCODERS) {
    if (new RegExp(`^\\s*V\\S*\\s+${name}\\s`, "m").test(list)) return ["-c:v", name, ...args];
  }
  throw new VideoError("ffmpeg_unsupported", "This ffmpeg has no H.264 or MPEG-4 encoder.", installHint());
}

const n = (value: number) => value.toFixed(6);

/** Record `input` to `path`. Deletes the file again if anything goes wrong. */
export async function recordTo(
  ffmpeg: string,
  input: VideoInput,
  encoder: string[],
  opts: { path: string; seconds: number; fps: number; crop?: Crop | null },
): Promise<void> {
  const { crop } = opts;
  const filter = [
    input.filter,
    ...(crop ? [`crop=w=trunc(iw*${n(crop.w)}/2)*2:h=trunc(ih*${n(crop.h)}/2)*2:x=trunc(iw*${n(crop.x)}):y=trunc(ih*${n(crop.y)})`] : []),
    // H.264 needs even sizes, so this also rounds when nothing is scaled down.
    `scale=w='trunc(iw*min(1,${MAX_EDGE}/max(iw,ih))/2)*2':h='trunc(ih*min(1,${MAX_EDGE}/max(iw,ih))/2)*2'`,
    // A window delivers a frame only when it changes; a constant rate keeps playback at real speed.
    `fps=${opts.fps}[v]`,
  ].join(",");
  try {
    const { code, stderr } = await runFfmpeg(
      ffmpeg,
      [
        "-nostats", "-loglevel", "error", "-n", ...input.args, "-filter_complex", filter, "-map", "[v]",
        "-t", String(opts.seconds), "-fs", String(MAX_FILE_BYTES), ...encoder, "-movflags", "+faststart", opts.path,
      ],
      opts.seconds * 1000 + RECORD_SLACK_MS,
    );
    if (code !== 0) throw new VideoError("recording_failed", stderrSummary(stderr) || `ffmpeg exited with code ${code}`);
  } catch (err) {
    await rm(opts.path, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function videoInfo(ffmpeg: string, path: string): Promise<{ seconds: number; width: number; height: number }> {
  // Without an output ffmpeg exits non-zero, but it prints the header first.
  const { stderr } = await runFfmpeg(ffmpeg, ["-i", path], PROBE_TIMEOUT_MS);
  const time = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const size = /Stream #\d+:\d+[^\n]*Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})/.exec(stderr);
  if (!time || !size) throw new VideoError("recording_failed", `the recording has no video in it: ${stderrSummary(stderr)}`);
  return { seconds: Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]), width: Number(size[1]), height: Number(size[2]) };
}

/** One JPEG of evenly spaced frames, left to right then down. */
export async function storyboard(
  ffmpeg: string,
  path: string,
  info: { seconds: number; width: number; height: number },
  frames: number,
): Promise<{ jpeg: Buffer; columns: number; rows: number; times: number[] }> {
  const columns = Math.ceil(Math.sqrt(frames));
  const rows = Math.ceil(frames / columns);
  const even = (v: number) => Math.max(2, Math.floor(v / 2) * 2);
  const width = even(Math.min(info.width, (STORYBOARD_WIDTH - STORYBOARD_PADDING * (columns - 1)) / columns));
  const height = even((info.height * width) / info.width);
  // The middle of each equal slice, so no tile is the very first or last frame.
  const times = Array.from({ length: frames }, (_, i) => Math.round(((i + 0.5) * info.seconds * 1000) / frames) / 1000);
  const tiles = times.map((_, i) => `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${width}:${height},setsar=1[f${i}];`).join("");
  const graph = `${tiles}${times.map((_, i) => `[f${i}]`).join("")}concat=n=${frames}:v=1:a=0,tile=${columns}x${rows}:padding=${STORYBOARD_PADDING}:color=black`;
  const { code, stdout, stderr } = await runFfmpeg(
    ffmpeg,
    [
      "-nostats", "-loglevel", "error", ...times.flatMap((t) => ["-ss", t.toFixed(3), "-i", path]),
      "-filter_complex", graph, "-frames:v", "1", "-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "-",
    ],
    STORYBOARD_TIMEOUT_MS,
  );
  if (code !== 0 || stdout.length === 0) throw new VideoError("storyboard_failed", stderrSummary(stderr) || `ffmpeg exited with code ${code}`);
  return { jpeg: stdout, columns, rows, times };
}

export function videoDir(): string {
  return join(stateDir(), "videos");
}

/** A fresh path to record to. Deletes the oldest recordings past the newest 20. */
export async function newVideoPath(): Promise<string> {
  const dir = videoDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Names start with the time, so name order is age order.
  const videos = (await readdir(dir)).filter((f) => f.startsWith(VIDEO_PREFIX) && f.endsWith(".mp4")).sort();
  for (const name of videos.slice(0, Math.max(0, videos.length - (KEPT_VIDEOS - 1)))) {
    const file = join(dir, name);
    const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > PRUNE_GRACE_MS) await rm(file, { force: true }).catch(() => undefined);
  }
  return join(dir, `${VIDEO_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.mp4`);
}
