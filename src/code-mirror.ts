/**
 * Code mirror: a folder on disk that follows every script in Studio.
 *
 * Code in these places is written in Studio, so there is nothing to grep, no
 * history and no backup. The mirror keeps a read-only copy of every script as a
 * file, laid out like the Explorer, and commits it to git when the folder is in
 * a repository. Studio stays the only place code is written: the mirror never
 * sends a file back.
 *
 * How it stays current without polling: the server evals a small watcher into
 * the plugin once (`watcherLuau`). The watcher listens for script changes and
 * POSTs them to `/mirror` on the bridge itself, about a second after they
 * happen. A poll would run a command every few seconds, and every command shows
 * in the Studio HUD.
 *
 * Opt-in per place (`code_mirror start`), stored in CUBES_MCP_HOME/mirror.json.
 * See docs/CODE-MIRROR.md.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { stateDir } from "./paths.js";
import { atomicWrite } from "./profile.js";
import { luaJson } from "./registry.js";
import { placeKeyOf } from "./script-history.js";
import { mainWindows, type StudioTransport } from "./transport.js";
import { typecheck, type Problem, type SourcemapEntry } from "./typecheck.js";

/** Dropped in a mirror folder so the sweep only ever deletes inside a folder it was given. */
export const MARKER = ".cubes-mirror";

const EXTENSIONS = new Set(["luau", "local.luau", "server.luau", "client.luau", "legacy.luau"]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export interface MirrorPlace {
  dir: string;
  /** Dotted Studio paths to leave out, with everything under them. */
  ignore?: string[];
  /** Push after each commit. Off unless asked for: it sends code to a remote. */
  push?: boolean;
}

interface MirrorConfig {
  places: Record<string, MirrorPlace>;
}

interface IndexEntry {
  id: number;
  segs: string[];
  cls: string[];
  ext: string;
  dir: boolean;
}

interface PushBody {
  session: string;
  placeId: number;
  placeName: string;
  full?: boolean;
  more?: boolean;
  index?: IndexEntry[];
  changed: { id: number; source: string }[];
}

export type PushReply = { ok: true } | { ok: false; reset?: true; stop?: true; error?: string };

type ChangeKind = "add" | "update" | "remove";

interface PlaceState {
  key: string;
  session: string | null;
  /** Watcher id -> where that script lives on disk, relative to the mirror folder. */
  files: Map<number, string>;
  entries: IndexEntry[];
  lastBeat: number;
  lastSync: number;
  pending: Map<string, ChangeKind>;
  firstPendingAt: number;
  commitTimer: ReturnType<typeof setTimeout> | null;
  chain: Promise<unknown>;
  lastCommit?: { at: string; message: string; pushed?: boolean | string };
  lastError?: string;
  /** New type problems found since they were last handed to a caller. */
  problems: Problem[];
  typecheck?: string;
  checking: Promise<void>;
  /** Set when the folder stopped being a mirror; cleared by `start`. */
  stopped?: boolean;
  resynced?: boolean;
}

export function mirrorConfigFile(): string {
  return join(stateDir(), "mirror.json");
}

async function loadConfig(): Promise<MirrorConfig> {
  try {
    const parsed = JSON.parse(await readFile(mirrorConfigFile(), "utf8"));
    if (parsed && typeof parsed.places === "object" && parsed.places) return { places: parsed.places };
  } catch {
    // Missing or unreadable: nothing is mirrored.
  }
  return { places: {} };
}

/** A file or folder name that is legal on Windows, macOS and Linux. */
function cleanName(name: string): string {
  let out = "";
  for (const ch of name) out += '<>:"/\\|?*'.includes(ch) || ch.charCodeAt(0) < 32 ? "_" : ch;
  out = out.replace(/[. ]+$/, "");
  // Windows reserves `con` and `con.anything` alike, and git will not add a path through `.git`.
  if (out === "" || WINDOWS_RESERVED.test(out.split(".")[0]) || out.toLowerCase() === ".git") out = `_${out}`;
  return out;
}

/** Where a script goes, relative to the mirror folder, with `/` separators. */
export function relPathOf(entry: Pick<IndexEntry, "segs" | "ext" | "dir">, clash = 1): string {
  const parts = entry.segs.map(cleanName);
  const suffix = clash > 1 ? `~${clash}` : "";
  if (entry.dir) return [...parts.slice(0, -1), parts[parts.length - 1] + suffix, `init.${entry.ext}`].join("/");
  return [...parts.slice(0, -1), `${parts[parts.length - 1]}${suffix}.${entry.ext}`].join("/");
}

function validIndex(raw: unknown): IndexEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: IndexEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e.id !== "number" || !Array.isArray(e.segs) || e.segs.length < 2) return null;
    if (!e.segs.every((s: unknown) => typeof s === "string") || !EXTENSIONS.has(e.ext)) return null;
    out.push({ id: e.id, segs: e.segs, cls: Array.isArray(e.cls) ? e.cls.map(String) : [], ext: e.ext, dir: e.dir === true });
  }
  return out;
}

/** Short name for a commit message: the last three levels, no extension. */
function shortName(rel: string): string {
  const parts = rel.replace(/\.(local|server|client|legacy)?\.?luau$/, "").split("/");
  if (parts[parts.length - 1] === "init") parts.pop();
  return parts.slice(-3).join("/");
}

export function commitMessage(pending: Map<string, ChangeKind>): string {
  const groups: Record<ChangeKind, string[]> = { update: [], add: [], remove: [] };
  for (const [rel, kind] of pending) groups[kind].push(shortName(rel));
  const part = (verb: string, names: string[]) => {
    if (names.length === 0) return null;
    const shown = names.slice(0, 3).join(", ");
    return `${verb} ${shown}${names.length > 3 ? ` (+${names.length - 3} more)` : ""}`;
  };
  const parts = [part("Update", groups.update), part("add", groups.add), part("remove", groups.remove)].filter(Boolean) as string[];
  const text = parts.join("; ");
  return text ? text[0].toUpperCase() + text.slice(1) : "Code snapshot";
}

/**
 * git as an absolute path. Spawning the bare name lets Windows run a `git.exe`
 * planted in the working directory before it looks at PATH (see lint.ts).
 */
function resolveGit(): string | null {
  const explicit = process.env.CUBES_MCP_GIT;
  if (explicit) return isAbsolute(explicit) && existsSync(explicit) ? explicit : null;
  const bin = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, bin);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function run(bin: string, args: string[], cwd: string, timeoutMs = 30_000): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    let out = "";
    const child = spawn(bin, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // Never wait on a person: a credential or passphrase prompt would hang the mirror.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    });
    // Resolved by the timer itself: on Windows a killed git can leave a helper
    // holding the pipes, and `close` then never comes.
    const timer = setTimeout(() => {
      child.kill();
      done({ code: -1, out: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      done({ code: -1, out: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, out: out.trim() });
    });
  });
}

/**
 * The watcher the server evals into the plugin. Rebuilt from scratch on every
 * injection, so an injection is also a full resync.
 */
export function watcherLuau(args: { url: string; token: string; ignore: string[]; budget: number }): string {
  return `
local HttpService = game:GetService("HttpService")
local a = HttpService:JSONDecode(${luaJson(args)})

local old = shared.__cubesMirror
if old then
	old.dead = true
	for _, c in old.conns do c:Disconnect() end
	for _, t in old.tracked do t.conn:Disconnect() end
end

local S = { id = HttpService:GenerateGUID(false), conns = {}, tracked = {}, dirty = {}, structure = true, full = true, nextId = 0 }
shared.__cubesMirror = S

local SEP = string.char(0)
local SERVICES = {
	"ServerScriptService", "ReplicatedStorage", "ReplicatedFirst", "StarterGui", "StarterPlayer",
	"ServerStorage", "Workspace", "StarterPack", "Lighting", "SoundService", "Teams", "Chat",
}

local function track(inst)
	if S.tracked[inst] then return end
	S.nextId += 1
	S.tracked[inst] = {
		id = S.nextId,
		key = "",
		conn = inst:GetPropertyChangedSignal("Source"):Connect(function() S.dirty[inst] = true end),
	}
	S.dirty[inst] = true
	S.structure = true
end

local function untrack(inst)
	local t = S.tracked[inst]
	if not t then return end
	t.conn:Disconnect()
	S.tracked[inst] = nil
	S.dirty[inst] = nil
	S.structure = true
end

for _, name in SERVICES do
	local ok, service = pcall(game.GetService, game, name)
	if ok and service then
		for _, d in service:GetDescendants() do
			if d:IsA("LuaSourceContainer") then track(d) end
		end
		table.insert(S.conns, service.DescendantAdded:Connect(function(d)
			if d:IsA("LuaSourceContainer") then track(d) end
		end))
		table.insert(S.conns, service.DescendantRemoving:Connect(untrack))
	end
end

local function extOf(inst)
	if inst:IsA("ModuleScript") then return "luau" end
	if inst:IsA("LocalScript") then return "local.luau" end
	local context = inst.RunContext
	if context == Enum.RunContext.Client then return "client.luau" end
	if context == Enum.RunContext.Server then return "server.luau" end
	return "legacy.luau"
end

-- Recomputed every pass rather than listening for renames: a rename of any
-- ancestor moves the file, and that ancestor can be any instance at all.
local function describe()
	local holds, info = {}, {}
	for inst in S.tracked do
		local segs, cls, at = {}, {}, inst
		while at and at ~= game do
			table.insert(segs, 1, at.Name)
			table.insert(cls, 1, at.ClassName)
			at = at.Parent
			if at and S.tracked[at] then holds[at] = true end
		end
		if at == nil then untrack(inst) else info[inst] = { segs = segs, cls = cls } end
	end
	for inst, d in info do
		local t = S.tracked[inst]
		local full, skip = table.concat(d.segs, "."), false
		for _, p in a.ignore do
			if full == p or string.sub(full, 1, #p + 1) == p .. "." then skip = true break end
		end
		local ext, dir = extOf(inst), holds[inst] == true
		local key = skip and "-" or (table.concat(d.segs, SEP) .. SEP .. ext .. (dir and "/" or ""))
		if key ~= t.key then
			t.key = key
			S.structure = true
			S.dirty[inst] = true
		end
		t.segs, t.cls, t.ext, t.dir, t.skip = d.segs, d.cls, ext, dir, skip
	end
end

local function stop()
	S.dead = true
	for _, c in S.conns do c:Disconnect() end
	for _, t in S.tracked do t.conn:Disconnect() end
	if shared.__cubesMirror == S then shared.__cubesMirror = nil end
end

local function post(payload)
	local headers = { ["Content-Type"] = "application/json" }
	if a.token ~= "" then headers["Authorization"] = "Bearer " .. a.token end
	local ok, res = pcall(HttpService.RequestAsync, HttpService, {
		Url = a.url, Method = "POST", Headers = headers, Body = payload,
	})
	if not ok or not res.Success then return nil end
	local decoded, reply = pcall(HttpService.JSONDecode, HttpService, res.Body)
	if not decoded or type(reply) ~= "table" then return nil end
	if reply.stop then
		stop()
	elseif reply.reset then
		for inst in S.tracked do S.dirty[inst] = true end
		S.structure, S.full = true, true
	end
	return reply
end

local function flush()
	describe()
	if not S.structure and not next(S.dirty) then return "idle" end
	local body = { session = S.id, placeId = game.PlaceId, placeName = game.Name, changed = {} }
	local hadStructure = S.structure
	if hadStructure then
		body.index = {}
		for _, t in S.tracked do
			if not t.skip then
				table.insert(body.index, { id = t.id, segs = t.segs, cls = t.cls, ext = t.ext, dir = t.dir })
			end
		end
	end
	if S.full then body.full = true end
	local sent, used = {}, 0
	for inst in S.dirty do
		local t = S.tracked[inst]
		if t and not t.skip then
			if used > a.budget then body.more = true break end
			local source = inst.Source
			if not utf8.len(source) then source = "-- Not mirrored: this script's text is not valid UTF-8.\\n" end
			used += #source
			table.insert(body.changed, { id = t.id, source = source })
		end
		table.insert(sent, inst)
	end
	-- Encoded first: if that fails, nothing has been marked as sent.
	local payload = HttpService:JSONEncode(body)
	-- Cleared before the request, so an edit made while it is in flight counts as new.
	for _, inst in sent do S.dirty[inst] = nil end
	S.structure = false
	local reply = post(payload)
	if S.dead then return "dead" end
	if not reply or reply.ok ~= true then
		for _, inst in sent do
			if S.tracked[inst] then S.dirty[inst] = true end
		end
		S.structure = S.structure or hadStructure
		return "retry"
	end
	S.full = false
	return body.more and "more" or "sent"
end

task.spawn(function()
	local idle, failures = 0, 0
	while not S.dead do
		local ok, state = pcall(flush)
		if not ok or state == "retry" then
			-- Two minutes with nobody answering: the server is gone. The next one
			-- sends a new watcher and resyncs, so this one need not wait for it.
			failures += 1
			if failures >= 24 then stop() break end
			task.wait(5)
		else
			if state ~= "idle" then failures = 0 end
			idle = state == "idle" and idle + 1 or 0
			if idle >= 20 then
				idle = 0
				local beat = HttpService:JSONEncode({ session = S.id, placeId = game.PlaceId, placeName = game.Name, changed = {} })
				if post(beat) then
					failures = 0
				else
					failures += 1
					if failures >= 6 then stop() break end
				end
			end
			if state ~= "more" then task.wait(1) end
		end
	end
end)

return { session = S.id, scripts = S.nextId }
`;
}

export interface MirrorOptions {
  /** How often to check the watcher is alive. */
  tickMs?: number;
  /** How long changes must be quiet before they are committed. */
  quietMs?: number;
  /** A batch of changes is committed after this long even if edits keep coming. */
  maxWaitMs?: number;
  /** No heartbeat for this long means the watcher is gone and gets injected again. */
  staleMs?: number;
}

export class CodeMirror {
  private config: MirrorConfig = { places: {} };
  private loaded = false;
  private states = new Map<string, PlaceState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private lastInject = 0;
  private lastTickError = "";
  private readonly tickMs: number;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly staleMs: number;

  constructor(
    private readonly bridge: StudioTransport,
    opts: MirrorOptions = {},
  ) {
    this.tickMs = opts.tickMs ?? 5_000;
    this.quietMs = opts.quietMs ?? 60_000;
    this.maxWaitMs = opts.maxWaitMs ?? 300_000;
    this.staleMs = opts.staleMs ?? 45_000;
  }

  /** Begin receiving pushes and keeping the watcher alive. Safe to call when nothing is configured. */
  start(): void {
    this.bridge.onPush?.((body) => this.onPush(body));
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    // Never the reason the process stays up.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.bridge.onPush?.(null);
    for (const st of this.states.values()) if (st.commitTimer) clearTimeout(st.commitTimer);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.config = await loadConfig();
    this.loaded = true;
  }

  private state(key: string): PlaceState {
    let st = this.states.get(key);
    if (!st) {
      st = {
        key,
        session: null,
        files: new Map(),
        entries: [],
        lastBeat: 0,
        lastSync: 0,
        pending: new Map(),
        firstPendingAt: 0,
        commitTimer: null,
        chain: Promise.resolve(),
        problems: [],
        checking: Promise.resolve(),
      };
      this.states.set(key, st);
    }
    return st;
  }

  /** The open place, from what the plugin reports on every poll; an eval only as a fallback. */
  private async openPlace(): Promise<{ key: string; placeId: number; placeName: string } | null> {
    // The photo booth is never the place being mirrored.
    const windows = mainWindows(this.bridge.listInstances?.() ?? []);
    const chosen = this.bridge.chosenInstance;
    const win = windows.find((w) => w.id === chosen) ?? (windows.length === 1 ? windows[0] : undefined);
    if (win && typeof win.placeId === "number") {
      const placeName = win.placeName ?? "";
      return { key: placeKeyOf(win.placeId, placeName), placeId: win.placeId, placeName };
    }
    if (windows.length > 1) return null;
    try {
      const raw = (await this.bridge.send("eval", { luau: "return { placeId = game.PlaceId, placeName = game.Name }" }, 10_000)) as any;
      const placeId = Number(raw?.placeId ?? 0) || 0;
      const placeName = String(raw?.placeName ?? "");
      return { key: placeKeyOf(placeId, placeName), placeId, placeName };
    } catch {
      return null;
    }
  }

  /** Inject the watcher when a mirrored place is open and nothing has been heard from one. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // Read every time: another session may have opted a place in or out.
      this.config = await loadConfig();
      this.loaded = true;
      if (Object.keys(this.config.places).length === 0 || !this.bridge.connected) return;
      // Pushes go to whichever server holds the port, so that one runs the mirror.
      if (this.bridge.pushEndpoint?.()?.owner === false) return;
      const now = Date.now();
      if (now - this.lastInject < this.staleMs) return;
      const place = await this.openPlace();
      if (!place || place.placeId === 0 || !this.config.places[place.key]) return;
      const st = this.state(place.key);
      if (st.stopped || now - st.lastBeat < this.staleMs) return;
      await this.inject(place.key);
      this.lastTickError = "";
    } catch (err) {
      // A tick must never take the server down; the next one tries again.
      const text = err instanceof Error ? err.message : String(err);
      if (text !== this.lastTickError) console.error(`[cubes-mcp] code mirror: ${text}`);
      this.lastTickError = text;
    } finally {
      this.ticking = false;
    }
  }

  private async inject(key: string): Promise<unknown> {
    const endpoint = this.bridge.pushEndpoint?.();
    if (!endpoint) throw new Error("this transport cannot receive pushes");
    this.lastInject = Date.now();
    const cfg = this.config.places[key];
    return this.bridge.send(
      "eval",
      { luau: watcherLuau({ url: endpoint.url, token: endpoint.token, ignore: cfg.ignore ?? [], budget: 600_000 }) },
      30_000,
    );
  }

  /** One batch from the watcher. Batches for a place are applied strictly in order. */
  async onPush(raw: unknown): Promise<PushReply> {
    await this.ensureLoaded();
    const body = raw as PushBody;
    if (!body || typeof body.session !== "string" || !Array.isArray(body.changed)) {
      return { ok: false, error: "bad_request" };
    }
    const placeId = Number(body.placeId) || 0;
    const key = placeKeyOf(placeId, String(body.placeName ?? ""));
    // An unknown place may have been opted in by another session since the last read.
    if (!this.config.places[key]) this.config = await loadConfig();
    const cfg = this.config.places[key];
    // Unpublished places share a key by name, so one would sweep another's files.
    if (!cfg || placeId === 0) return { ok: false, stop: true };
    const st = this.state(key);
    if (st.stopped) return { ok: false, stop: true };
    st.lastBeat = Date.now();
    const result = st.chain.then(() => this.apply(st, cfg, body));
    st.chain = result.catch(() => {});
    try {
      return await result;
    } catch (err) {
      st.lastError = err instanceof Error ? err.message : String(err);
      return { ok: false, error: st.lastError };
    }
  }

  private async apply(st: PlaceState, cfg: MirrorPlace, body: PushBody): Promise<PushReply> {
    if (!existsSync(join(cfg.dir, MARKER))) {
      // Remembered, so the tick does not send a new watcher every minute into a folder that is gone.
      st.lastError = `${cfg.dir} has no ${MARKER} file, so nothing is written there. Run code_mirror start again.`;
      st.stopped = true;
      return { ok: false, stop: true };
    }
    if (body.session !== st.session) {
      // A watcher this server has not seen from its first batch: its ids mean nothing here.
      if (!body.full || !body.index) return { ok: false, reset: true };
      st.session = body.session;
      st.files.clear();
      // Whatever an earlier run wrote but never committed gets picked up after this resync.
      st.resynced = true;
    }
    if (body.changed.length === 0 && !body.index) return { ok: true };

    const incoming = new Set(body.changed.map((c) => c.id));
    if (body.index) {
      const index = validIndex(body.index);
      if (!index) return { ok: false, error: "bad_index" };
      index.sort((x, y) => x.id - y.id);
      const next = new Map<number, string>();
      const taken = new Set<string>();
      for (const entry of index) {
        let clash = 1;
        let rel = relPathOf(entry);
        while (taken.has(rel.toLowerCase())) rel = relPathOf(entry, ++clash);
        taken.add(rel.toLowerCase());
        next.set(entry.id, rel);
      }
      // A script whose path changed but whose source is not in this batch keeps its file.
      for (const [id, rel] of next) {
        const before = st.files.get(id);
        if (!before || before === rel || incoming.has(id)) continue;
        const from = join(cfg.dir, before);
        if (!existsSync(from)) continue;
        await mkdir(dirname(join(cfg.dir, rel)), { recursive: true });
        await rename(from, join(cfg.dir, rel));
        st.pending.set(rel, "add");
      }
      st.files = next;
      st.entries = index;
    }

    for (const change of body.changed) {
      const rel = st.files.get(change.id);
      if (!rel || typeof change.source !== "string") return { ok: false, reset: true };
      const file = join(cfg.dir, rel);
      const data = change.source.replace(/\r\n/g, "\n");
      let before: string | null = null;
      try {
        before = await readFile(file, "utf8");
      } catch {
        // New file.
      }
      if (before === data) continue;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data, "utf8");
      st.pending.set(rel, before === null ? "add" : "update");
    }

    if (body.index) await this.sweep(st, cfg.dir);
    st.lastSync = Date.now();
    st.lastError = undefined;
    if ((st.pending.size > 0 || st.resynced) && !body.more) {
      st.resynced = false;
      this.scheduleCommit(st);
    }
    return { ok: true };
  }

  /** Delete mirrored files whose script is gone, then any folder left empty. */
  private async sweep(st: PlaceState, root: string): Promise<void> {
    const keep = new Set([...st.files.values()].map((rel) => rel.toLowerCase()));
    const walk = async (dir: string, rel: string): Promise<boolean> => {
      let empty = true;
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${item.name}` : item.name;
        if (item.isDirectory()) {
          if (item.name === ".git") {
            empty = false;
          } else if (await walk(join(dir, item.name), childRel)) {
            await rmdir(join(dir, item.name)).catch(() => {});
          } else {
            empty = false;
          }
        } else if (item.name.endsWith(".luau") && !keep.has(childRel.toLowerCase())) {
          await rm(join(dir, item.name));
          st.pending.set(childRel, "remove");
        } else {
          empty = false;
        }
      }
      return empty;
    };
    await walk(root, "");
  }

  private scheduleCommit(st: PlaceState): void {
    const now = Date.now();
    if (st.firstPendingAt === 0) st.firstPendingAt = now;
    if (st.commitTimer) clearTimeout(st.commitTimer);
    const wait = Math.max(0, Math.min(this.quietMs, st.firstPendingAt + this.maxWaitMs - now));
    st.commitTimer = setTimeout(() => {
      st.commitTimer = null;
      st.chain = st.chain
        .then(() => this.commit(st))
        .then((outcome) => {
          if (outcome.committed) void this.queueCheck(st);
        })
        .catch(() => {});
    }, wait);
    st.commitTimer.unref();
  }

  /**
   * Commit the mirror folder, and only the mirror folder. With `message`, commits
   * even when nothing changed, so a named save always lands in the history.
   */
  private async commit(st: PlaceState, message?: string): Promise<{ committed: boolean; message?: string; pushed?: boolean | string; note?: string }> {
    if (st.commitTimer) clearTimeout(st.commitTimer);
    st.commitTimer = null;
    const cfg = this.config.places[st.key];
    const pending = st.pending;
    st.pending = new Map();
    st.firstPendingAt = 0;
    if (!cfg) return { committed: false, note: "not mirrored" };

    const git = resolveGit();
    const inRepo = git ? (await run(git, ["rev-parse", "--show-toplevel"], cfg.dir)).code === 0 : false;
    let outcome: { committed: boolean; message?: string; pushed?: boolean | string; note?: string };
    if (!git || !inRepo) {
      outcome = { committed: false, note: git ? "the folder is not in a git repository" : "git not found" };
    } else {
      // A failure here (a locked index, a hook) must not lose the batch: it goes
      // back to pending and is tried again after the next quiet spell.
      const failed = (step: string, out: string) => {
        for (const [rel, kind] of pending) if (!st.pending.has(rel)) st.pending.set(rel, kind);
        st.lastError = `git ${step} failed: ${out.slice(0, 300)}`;
        this.scheduleCommit(st);
        return { committed: false, note: st.lastError };
      };
      const added = await run(git, ["add", "-A", "--", "."], cfg.dir);
      if (added.code !== 0) return failed("add", added.out);
      const dirty = (await run(git, ["diff", "--cached", "--quiet", "--", "."], cfg.dir)).code !== 0;
      if (!dirty && !message) {
        outcome = { committed: false, note: "no changes" };
      } else {
        const text = message?.trim() || commitMessage(pending);
        // `--only` with no paths: an empty commit that leaves whatever else is staged alone.
        const args = dirty ? ["commit", "-m", text, "--", "."] : ["commit", "--only", "--allow-empty", "-m", text];
        const res = await run(git, args, cfg.dir);
        if (res.code !== 0) return failed("commit", res.out);
        outcome = { committed: true, message: text };
        if (cfg.push) {
          const pushed = await run(git, ["push"], cfg.dir, 60_000);
          outcome.pushed = pushed.code === 0 ? true : pushed.out.slice(0, 200);
        }
        st.lastCommit = { at: new Date().toISOString(), message: text, pushed: outcome.pushed };
      }
    }
    return outcome;
  }

  /**
   * Type-check after a commit, off the write chain: a check takes seconds and
   * the watcher's next push must not wait behind it.
   */
  private queueCheck(st: PlaceState): Promise<void> {
    st.checking = st.checking.then(() => this.check(st)).catch(() => {});
    return st.checking;
  }

  /** Type-check the mirror and keep whatever is new since the last check. */
  private async check(st: PlaceState): Promise<void> {
    const cfg = this.config.places[st.key];
    if (!cfg || st.entries.length === 0) return;
    const entries: SourcemapEntry[] = st.entries.map((e) => ({ ...e, rel: st.files.get(e.id) ?? relPathOf(e) }));
    const result = await typecheck({ dir: cfg.dir, stateDir: join(stateDir(), "mirror", st.key), entries });
    if ("unavailable" in result) {
      st.typecheck = result.unavailable;
      return;
    }
    st.typecheck = `${result.total} known problems`;
    st.problems.push(...result.fresh);
    if (st.problems.length > 200) st.problems = st.problems.slice(-200);
  }

  /** Hand over what is new, once. Capped: the caller is a model's context. */
  private takeProblems(st: PlaceState): Problem[] {
    const out = st.problems.slice(-50);
    st.problems = [];
    return out;
  }

  // ---- what the tool calls ------------------------------------------------

  async enable(dir: string, opts: { ignore?: string[]; push?: boolean }): Promise<Record<string, unknown>> {
    await this.ensureLoaded();
    if (!isAbsolute(dir)) return { error: "dir_not_absolute", hint: "Pass the full path of the folder." };
    const place = await this.openPlace();
    if (!place) return { error: "no_place", hint: "Open one place in Studio, or pick a window with studio_instances." };
    if (place.placeId === 0) {
      return { error: "place_not_published", hint: "Publish the place first. Unpublished places are only told apart by name, so one would overwrite another's files." };
    }
    const full = resolve(dir);
    await mkdir(full, { recursive: true });
    if (!existsSync(join(full, MARKER))) {
      if ((await readdir(full)).length > 0) {
        return {
          error: "dir_not_empty",
          hint: `The mirror deletes .luau files it does not know. Use an empty folder, or add an empty ${MARKER} file to adopt this one.`,
        };
      }
      await writeFile(join(full, MARKER), "This folder is written by cubes-roblox-mcp (code_mirror). Edit scripts in Studio, not here.\n", "utf8");
    }
    this.config = await loadConfig();
    this.config.places[place.key] = {
      dir: full,
      ...(opts.ignore && opts.ignore.length > 0 ? { ignore: opts.ignore } : {}),
      ...(opts.push ? { push: true } : {}),
    };
    await mkdir(stateDir(), { recursive: true });
    await atomicWrite(mirrorConfigFile(), JSON.stringify(this.config, null, 2));
    this.states.delete(place.key);
    this.start();
    // The place is opted in from here on, whatever happens next: the tick keeps trying.
    if (this.bridge.pushEndpoint?.()?.owner === false) {
      return { mirroring: place.key, dir: full, note: "Another session holds the Studio bridge. It starts the mirror within a minute." };
    }
    try {
      const injected = (await this.inject(place.key)) as { scripts?: number } | undefined;
      return { mirroring: place.key, dir: full, scripts: injected?.scripts ?? null };
    } catch (err) {
      return { mirroring: place.key, dir: full, note: `Saved, but the watcher could not be sent yet: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async disable(): Promise<Record<string, unknown>> {
    await this.ensureLoaded();
    const place = await this.openPlace();
    if (!place || !this.config.places[place.key]) return { error: "not_mirrored" };
    this.config = await loadConfig();
    const was = this.config.places[place.key];
    delete this.config.places[place.key];
    await atomicWrite(mirrorConfigFile(), JSON.stringify(this.config, null, 2));
    // The watcher stops itself on its next push, when the server answers `stop`.
    return { stopped: place.key, dir: was?.dir, note: "Files and history are left as they are." };
  }

  /** Name the current state: wait for the watcher's next pass, then commit with this message. */
  async save(message: string): Promise<Record<string, unknown>> {
    const st = await this.current();
    if (!st) return { error: "not_mirrored" };
    await new Promise((r) => setTimeout(r, 1_600));
    let outcome: Awaited<ReturnType<CodeMirror["commit"]>> = { committed: false };
    const done = st.chain.then(async () => {
      outcome = await this.commit(st, message);
    });
    st.chain = done.catch(() => {});
    await done;
    await this.queueCheck(st);
    return { ...outcome, newProblems: this.takeProblems(st), typecheck: st.typecheck };
  }

  async checkNow(): Promise<Record<string, unknown>> {
    const st = await this.current();
    if (!st) return { error: "not_mirrored" };
    await this.queueCheck(st);
    return { newProblems: this.takeProblems(st), typecheck: st.typecheck };
  }

  async status(): Promise<Record<string, unknown>> {
    await this.ensureLoaded();
    const place = await this.openPlace();
    const cfg = place ? this.config.places[place.key] : undefined;
    if (!place || !cfg) return { mirroring: false, place: place?.key ?? null, configured: Object.keys(this.config.places) };
    const st = this.state(place.key);
    const now = Date.now();
    return {
      mirroring: true,
      place: place.key,
      dir: cfg.dir,
      scripts: st.files.size,
      watcher: st.lastBeat === 0 ? "not heard from yet" : `heard ${Math.round((now - st.lastBeat) / 1000)}s ago`,
      lastSync: st.lastSync ? new Date(st.lastSync).toISOString() : null,
      uncommitted: st.pending.size,
      lastCommit: st.lastCommit ?? null,
      typecheck: st.typecheck ?? null,
      newProblems: this.takeProblems(st),
      ...(st.lastError ? { lastError: st.lastError } : {}),
    };
  }

  private async current(): Promise<PlaceState | null> {
    await this.ensureLoaded();
    const place = await this.openPlace();
    if (!place || !this.config.places[place.key]) return null;
    return this.state(place.key);
  }
}

const mirrors = new WeakMap<StudioTransport, CodeMirror>();

/** One mirror per transport, shared by the server's background loop and the tool. */
export function mirrorFor(bridge: StudioTransport): CodeMirror {
  let mirror = mirrors.get(bridge);
  if (!mirror) {
    mirror = new CodeMirror(bridge);
    mirrors.set(bridge, mirror);
  }
  return mirror;
}
