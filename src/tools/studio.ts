import { basename, extname } from "node:path";
import { otherActiveAgents } from "../agents.js";
import { objectResult } from "../output-schema.js";
import { type ToolContext, type ToolEntry, localTool, pipelineTool } from "../registry.js";
import {
  type StudioHost,
  type StudioProcess,
  newPlaceFile,
  openFileArgs,
  openPlaceArgs,
  placeFile,
  sameProcess,
  studioHost,
} from "../studio-process.js";
import type { StudioInstance } from "../transport.js";

/**
 * Opening and closing Studio windows.
 *
 * The bridge knows windows by the id their plugin made up, the system knows them
 * by pid, and nothing links the two. Closing the wrong one loses someone's work,
 * so every link made here needs evidence that leaves one answer, and anything
 * less is a refusal.
 */

const DEFAULT_WAIT_S = 45;
const POLL_MS = 500;
const CLOSE_WAIT_MS = 12_000;

/** A Studio this server started. `windowId` stays unset until exactly one window can be it. */
interface Launch {
  process: StudioProcess;
  windowId?: string;
  placeId?: number;
  /** What the window calls itself when it was opened from a file. */
  file?: string;
  /** The file name is random, so the name alone identifies the window. */
  unique: boolean;
  windowsBefore: Set<string>;
  processesBefore: StudioProcess[];
}

const launches: Launch[] = [];
export function __resetLaunchesForTest(): void {
  launches.length = 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const windows = (ctx: ToolContext): StudioInstance[] => ctx.bridge.listInstances?.() ?? [];
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 80);

function unsupported(host: StudioHost): Record<string, unknown> | null {
  if (host.platform === "win32" || host.platform === "darwin") return null;
  return { error: "unsupported_platform", hint: "Studio windows can only be opened and closed on Windows and macOS." };
}

function shows(w: StudioInstance, want: { placeId?: number; file?: string }): boolean {
  if (want.placeId !== undefined) return w.placeId === want.placeId;
  if (want.file === undefined) return false;
  const name = (w.placeName ?? "").toLowerCase();
  const file = want.file.toLowerCase();
  return name === file || name === file.slice(0, -extname(file).length);
}

/** Link a launch to its window, if the evidence leaves exactly one. */
function bind(launch: Launch, open: StudioInstance[], running: StudioProcess[]): StudioInstance | undefined {
  if (!running.some((p) => sameProcess(p, launch.process))) return undefined;
  const known = open.find((w) => w.id === launch.windowId);
  // A plugin that reloads takes a new id. Only a name nobody else has can be found again.
  if (known || (launch.windowId && !launch.unique)) return known;
  const taken = new Set(launches.map((l) => l.windowId));
  const fits = open.filter((w) => !launch.windowsBefore.has(w.id) && !taken.has(w.id) && shows(w, launch));
  if (fits.length !== 1) return undefined;
  if (!launch.unique) {
    // Someone else may have opened the same place meanwhile, or an older Studio
    // may only now have connected. Either makes the match a guess.
    const others = running.filter((p) => !sameProcess(p, launch.process));
    if (others.some((p) => !launch.processesBefore.some((b) => sameProcess(b, p)))) return undefined;
    if (launch.processesBefore.length > launch.windowsBefore.size) return undefined;
  }
  launch.windowId = fits[0].id;
  return fits[0];
}

/** The one process behind a window, or why that cannot be said. */
function processFor(host: StudioHost, w: StudioInstance, open: StudioInstance[], running: StudioProcess[]): StudioProcess | string {
  for (const l of launches) bind(l, open, running);
  const own = launches.find((l) => l.windowId === w.id);
  if (own && running.some((p) => sameProcess(p, own.process))) return own.process;
  // Never a process already known to be another window.
  const free = running.filter((p) => !launches.some((l) => sameProcess(l.process, p)));
  if (host.platform !== "win32") {
    if (running.length === 1 && free.length === 1 && open.length === 1) return free[0];
    return "macOS does not say which Studio is which, and this server did not open that one.";
  }
  const name = w.placeName?.trim();
  if (!name) return "That window has no place name to recognise it by.";
  if (open.filter((o) => o.placeName?.trim() === name).length > 1) return "Two connected windows have the same place name.";
  const exact = running.filter((p) => p.title === `${name} - Roblox Studio`);
  if (exact.length > 1) return "More than one Studio window has that title.";
  if (exact.length === 1) return free.includes(exact[0]) ? exact[0] : "The Studio with that title belongs to another window.";
  if (running.length === 1 && free.length === 1 && open.length === 1 && free[0].title.includes(name)) return free[0];
  return "No Studio window has a title that matches that place.";
}

async function universeOf(placeId: number): Promise<number> {
  const res = await fetch(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, { signal: AbortSignal.timeout(15_000) });
  const id = res.ok ? ((await res.json()) as { universeId?: unknown }).universeId : undefined;
  if (typeof id !== "number") throw new Error(`Roblox does not know place ${placeId} (${res.status}).`);
  return id;
}

const wholeId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

async function open(args: Record<string, any>, ctx: ToolContext): Promise<unknown> {
  const wants = [args.new === true, typeof args.file === "string", args.placeId !== undefined].filter(Boolean).length;
  if (wants !== 1) return { error: "bad_args", hint: "Pass exactly one of new: true, file or placeId." };
  const host = studioHost();
  const refusal = unsupported(host);
  if (refusal) return refusal;

  let path: string | undefined;
  let launchArgs: string[];
  try {
    if (args.placeId !== undefined) {
      if (!wholeId(args.placeId) || (args.universeId !== undefined && !wholeId(args.universeId))) {
        return { error: "bad_args", hint: "placeId and universeId are positive whole numbers." };
      }
      launchArgs = openPlaceArgs(args.placeId, args.universeId ?? (await universeOf(args.placeId)));
    } else {
      path = args.new === true ? newPlaceFile() : placeFile(args.file);
      launchArgs = openFileArgs(path);
    }
  } catch (err) {
    return { error: "cannot_open", message: messageOf(err) };
  }

  const want = { placeId: args.placeId as number | undefined, file: path && basename(path) };
  const already = windows(ctx).find((w) => shows(w, want));
  if (already) {
    return {
      error: "already_open",
      window: already,
      hint: `That place, or one with the same name, is already open. Use it: studio_instances { use: "${already.id}" }.`,
    };
  }

  let pid: number;
  let launch: Launch | undefined;
  const windowsBefore = new Set(windows(ctx).map((w) => w.id));
  try {
    const processesBefore = await host.list();
    pid = await host.launch(launchArgs);
    // Not listed when Studio handed over to an updated copy of itself.
    const started = (await host.list().catch(() => [])).find((p) => p.pid === pid);
    if (started) {
      launch = { process: started, ...want, unique: args.new === true, windowsBefore, processesBefore };
      launches.push(launch);
    }
  } catch (err) {
    return { error: "studio_did_not_start", message: messageOf(err) };
  }

  const asked = Number(args.waitSeconds ?? DEFAULT_WAIT_S);
  const waitMs = Math.min(110, Math.max(0, Number.isFinite(asked) ? asked : DEFAULT_WAIT_S)) * 1000;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const found = windows(ctx).filter((w) => !windowsBefore.has(w.id) && shows(w, want));
    if (found.length === 1) {
      if (launch) bind(launch, windows(ctx), await host.list().catch(() => []));
      return {
        opened: true,
        connected: true,
        window: found[0],
        pid,
        ...(path ? { file: path } : {}),
        hint:
          `Nothing is pointed at it yet: call studio_instances { use: "${found[0].id}" } to work in it.` +
          (found[0].writeEnabled ? "" : " Its 'Allow writes' is off; the user turns it on in the Cubes MCP panel.") +
          (args.new === true ? " It is saved in the server's own folder; the user can save it elsewhere to keep it." : ""),
      };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
  const strangers = windows(ctx).filter((w) => !windowsBefore.has(w.id));
  return {
    opened: true,
    connected: false,
    pid,
    ...(path ? { file: path } : {}),
    ...(strangers.length > 0 ? { otherNewWindows: strangers } : {}),
    hint:
      `Studio was started but its plugin did not connect within ${Math.round(waitMs / 1000)}s. Do not open it again. ` +
      "It may still be loading, updating or waiting for a sign-in: look at studio_instances in a moment. " +
      "If it never appears, the plugin is missing or has no token: npm run setup, then restart Studio.",
  };
}

async function close(args: Record<string, any>, ctx: ToolContext): Promise<unknown> {
  const id = String(args.window ?? "");
  const host = studioHost();

  /** Everything that must hold, checked before asking and again after the answer. */
  const resolveTarget = async (): Promise<{ w: StudioInstance; target: StudioProcess; playing: boolean } | { error: string; hint: string }> => {
    const w = windows(ctx).find((i) => i.id === id);
    if (!w) return { error: "unknown_window", hint: "No connected Studio window has that id. studio_instances lists them." };
    if (!w.writeEnabled) {
      return { error: "write_mode_disabled", hint: "'Allow writes' is off in that window, so it is not closed. The user can turn it on, or close it by hand." };
    }
    let state: { running?: boolean; busLive?: boolean } | undefined;
    try {
      // The list lags behind a window that just closed; a reply does not.
      state = (await ctx.bridge.send("playtest_result", {}, 8_000, id)) as typeof state;
    } catch (err) {
      return { error: "window_not_answering", hint: `That window did not answer (${messageOf(err)}), so nothing was closed.` };
    }
    let running: StudioProcess[];
    try {
      running = await host.list();
    } catch (err) {
      return { error: "cannot_list_studio", hint: `${messageOf(err)} Nothing was closed.` };
    }
    const target = processFor(host, w, windows(ctx), running);
    if (typeof target === "string") {
      return { error: "ambiguous_window", hint: `${target} Nothing was closed. Ask the user to close it by hand.` };
    }
    return { w, target, playing: !!(state?.running || state?.busLive) };
  };

  if (!windows(ctx).some((i) => i.id === id)) return resolveTarget();
  const refusal = unsupported(host);
  if (refusal) return refusal;
  const first = await resolveTarget();
  if ("error" in first) return first;

  const ours = launches.some((l) => l.windowId === id);
  const others = await otherActiveAgents().then((s) => s.size, () => 0);
  const approved = await ctx.confirmWithUser?.(`Close the Roblox Studio window "${plain(first.w.placeName ?? "unnamed place")}"?`, [
    `Window: ${plain(first.target.title || first.w.id)} (process ${first.target.pid})`,
    ours ? "This chat opened it." : "This chat did NOT open it. You or another chat may be using it.",
    ...(others > 0 ? [`${others} other chat(s) are working with Studio right now.`] : []),
    ...(first.playing ? ["A playtest is running in it and will end."] : []),
    "Unsaved changes are lost unless you save them when Studio asks.",
  ]);
  if (approved === false) return { error: "declined_by_user", hint: "The user wants it open. Do not retry without new instructions." };
  if (approved === "no_answer") return { error: "confirmation_unanswered", hint: "The user did not answer, so nothing was closed." };
  if (approved !== true && args.confirm !== true) {
    return { error: "needs_confirmation", hint: "This client cannot show a prompt. Ask the user about this exact window, then retry with confirm: true." };
  }

  // The prompt can sit open for a minute, long enough for windows to come and go.
  const now = await resolveTarget();
  if ("error" in now) return now;
  if (!sameProcess(now.target, first.target)) return { error: "window_changed", hint: "The open windows changed while the user was asked. Nothing was closed." };

  try {
    if (!(await host.requestClose(now.target))) {
      return { error: "close_refused", hint: "Studio could not be asked to close, often because it has a dialog open. The user can close it by hand." };
    }
  } catch (err) {
    return { error: "close_failed", message: messageOf(err) };
  }
  const deadline = Date.now() + CLOSE_WAIT_MS;
  for (;;) {
    const running = await host.list().catch(() => null);
    if (running && !running.some((p) => sameProcess(p, now.target))) {
      const at = launches.findIndex((l) => sameProcess(l.process, now.target));
      if (at >= 0) launches.splice(at, 1);
      return { closed: true, window: id, placeName: now.w.placeName };
    }
    if (Date.now() >= deadline) break;
    await sleep(POLL_MS);
  }
  return {
    closed: false,
    stillOpen: true,
    window: id,
    hint: "Studio was asked to close and is still open, most likely with a save prompt. The user has to answer it; it is never force-closed.",
  };
}

export const STUDIO_TOOLS: ToolEntry[] = [
  localTool(
    {
      name: "studio_open",
      category: "session",
      subcategories: ["window", "launch"],
      keywords: ["open", "launch", "start", "studio", "place", "file", "rbxl", "baseplate", "new", "published"],
      description:
        "Open a new Roblox Studio window: an empty baseplate, a local place file or a published place. Waits for its plugin to connect and returns the window id. Windows and macOS.",
      inputSchema: {
        type: "object",
        properties: {
          new: { type: "boolean", description: "true for a new baseplate." },
          file: { type: "string", description: "Path of a .rbxl or .rbxlx file." },
          placeId: { type: "number", description: "A published place the user can edit." },
          universeId: { type: "number", description: "Looked up from placeId when omitted." },
          waitSeconds: { type: "number", description: "How long to wait for the plugin. Default 45, max 110." },
        },
      },
      outputSchema: objectResult({ opened: { type: "boolean" }, connected: { type: "boolean" }, window: { type: "object" } }),
      effects: { process: true, state: true, network: "read" },
    },
    (args, ctx) => open(args ?? {}, ctx),
  ),
  // Not a mutate batch, but it is gated like one: it can end unsaved work.
  pipelineTool(
    {
      name: "studio_close",
      category: "session",
      subcategories: ["window", "quit"],
      keywords: ["close", "quit", "exit", "studio", "window"],
      description:
        "Close one Studio window after asking the user. Refuses when it cannot tell exactly which window that is. Never forced: with unsaved changes Studio shows its save prompt and stays open.",
      inputSchema: {
        type: "object",
        properties: {
          window: { type: "string", description: "Window id from studio_instances or studio_open." },
          confirm: { type: "boolean", description: "Only honoured when the client cannot show a prompt." },
        },
        required: ["window"],
      },
      outputSchema: objectResult({ closed: { type: "boolean" }, stillOpen: { type: "boolean" } }),
      effects: { process: true },
    },
    (args, ctx) => close(args ?? {}, ctx),
  ),
];
