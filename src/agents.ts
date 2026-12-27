/**
 * Several agents, one Studio window.
 *
 * Every MCP client session runs its own copy of this server, and they all drive
 * the same Studio windows. A window has one playtest and one copy of each script,
 * so two agents in it collide: one stops the playtest another is in the middle of, or writes
 * a script from a stale read and silently wipes the other's change.
 *
 * Each copy gets an id for its lifetime. The shared facts (who was active
 * lately, who started the running playtest) live in one small file under the
 * state dir, because whichever copy owns the bridge port may be an older build
 * and cannot be trusted to hold them.
 *
 * Two agents in two windows do not collide, so the facts are kept per window. Old
 * copies of this server know one playtest per machine, and drop any field of
 * agents.json they do not know when they save it. So what is per window lives in
 * a file of its own, and agents.json keeps the old shape: its `playtest` mirrors
 * our newest claim, and one that is not ours was made by an old copy, in a window
 * it did not name.
 *
 * What this copy has read stays in memory:
 * no other copy needs it.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stateDir } from "./paths.js";
import { atomicWrite } from "./profile.js";

/** This server copy, for as long as it runs. */
export const AGENT_ID = randomUUID().slice(0, 8);

/** An agent that sent nothing for this long no longer holds a playtest. */
export const PLAYTEST_LEASE_MS = 5 * 60_000;
/** An agent counts as "also working here" for this long after its last call. */
export const ACTIVE_MS = 10 * 60_000;
const TOUCH_EVERY_MS = 20_000;
const LOCK_WAIT_MS = 2_000;
/** A lock this old was left by a copy that died holding it. */
const LOCK_STALE_MS = 10_000;

interface Seen {
  /** When it last made a tool call (ms). */
  at: number;
  /** Its process, so a copy that was killed stops counting at once. */
  pid: number;
}

interface Claim {
  owner: string;
  startedAt: number;
}

interface Shared {
  seen: Record<string, Seen>;
  playtest?: Claim;
}

interface Windows {
  /** Window id -> who started its playtest. */
  playtests: Record<string, Claim>;
  /** Agent -> window id -> when it last worked there (ms). Old copies have no entry. */
  used: Record<string, Record<string, number>>;
}

function file(): string {
  return join(stateDir(), "agents.json");
}

function windowsFile(): string {
  return join(stateDir(), "agent-windows.json");
}

/** The key of a window with no id: a transport or plugin that does not tell them apart. */
const keyOf = (window: string | undefined) => window ?? "";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, it just is not ours to signal.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `pid:mtime` of a lock file, or null when it is gone. */
async function lockMark(lock: string): Promise<string | null> {
  try {
    const [pid, info] = await Promise.all([readFile(lock, "utf8"), stat(lock)]);
    return `${pid.trim()}:${info.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * A shared file's contents. Only a missing or unparsable file is "empty": any other read error (Windows refuses a read
 * while another copy renames over the file) is retried, then thrown, so a
 * writer never mistakes a busy file for a blank one and saves over it.
 */
async function readJson<T>(path: string): Promise<Partial<T>> {
  let text = "";
  for (let attempt = 0; ; attempt += 1) {
    try {
      text = await readFile(path, "utf8");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      if (attempt >= 5) throw err;
      await sleep(20);
    }
  }
  try {
    return (JSON.parse(text) as Partial<T> | null) ?? {};
  } catch {
    return {};
  }
}

const isClaim = (p: Claim | undefined): p is Claim => !!p && typeof p.owner === "string" && typeof p.startedAt === "number";

/** The shared state, with agents that are gone left out. */
async function load(now = Date.now()): Promise<Shared & Windows> {
  const raw = await readJson<Shared>(file());
  const rawWindows = await readJson<Windows>(windowsFile());
  const seen: Record<string, Seen> = {};
  for (const [id, s] of Object.entries(raw.seen ?? {})) {
    if (!s || typeof s.at !== "number" || typeof s.pid !== "number") continue;
    if (now - s.at > ACTIVE_MS || !alive(s.pid)) continue;
    seen[id] = { at: s.at, pid: s.pid };
  }
  const p = raw.playtest;
  // An owner that is gone holds nothing.
  const held = isClaim(p) && seen[p.owner];
  const playtests: Windows["playtests"] = {};
  for (const [window, c] of Object.entries(rawWindows.playtests ?? {})) {
    if (isClaim(c) && seen[c.owner]) playtests[window] = { owner: c.owner, startedAt: c.startedAt };
  }
  const used: Windows["used"] = {};
  for (const [id, at] of Object.entries(rawWindows.used ?? {})) {
    if (seen[id] && at && typeof at === "object") {
      used[id] = Object.fromEntries(Object.entries(at).filter(([, t]) => typeof t === "number" && now - t <= ACTIVE_MS));
    }
  }
  return { seen, ...(held ? { playtest: { owner: p.owner, startedAt: p.startedAt } } : {}), playtests, used };
}

/**
 * Load, change, save, with the other copies kept out meanwhile. Without the
 * lock two copies load the same state and the second save drops the first's
 * change, which is how a playtest claim went missing.
 */
async function update(change: (state: Shared & Windows) => void, now = Date.now()): Promise<void> {
  await mkdir(stateDir(), { recursive: true });
  const lock = `${file()}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw err;
      // Left by a copy that died holding it: its process is gone, or it is old.
      const seenLock = await lockMark(lock);
      const holder = Number(seenLock?.split(":")[0]);
      const abandoned = seenLock !== null && ((holder > 0 && !alive(holder)) || Date.now() - Number(seenLock.split(":")[1]) > LOCK_STALE_MS);
      if (abandoned) {
        // Only the lock that was judged, not one a faster waiter has taken since.
        if ((await lockMark(lock)) === seenLock) await rm(lock, { force: true }).catch(() => {});
      } else if (Date.now() > deadline) throw new Error("agents.json is locked");
      else await sleep(15);
    }
  }
  try {
    const state = await load(now);
    change(state);
    const { playtests, used, ...shared } = state;
    await atomicWrite(windowsFile(), JSON.stringify({ playtests, used }));
    await atomicWrite(file(), JSON.stringify(shared));
  } finally {
    await rm(lock, { force: true }).catch(() => {});
  }
}

/** This agent is here, working in `window` when that is known. */
function noteSelf(state: Shared & Windows, now: number, window: string | undefined): void {
  state.seen[AGENT_ID] = { at: now, pid: process.pid };
  const mine = (state.used[AGENT_ID] ??= {});
  if (window !== undefined) mine[window] = now;
}

let lastTouch = 0;
let lastWindow: string | undefined;

/**
 * Note that this agent is alive, and which window it works in. Called on every
 * tool call, written at most every 20 s, or at once when the window changes. Never throws: losing a heartbeat must not fail the call it rode on.
 */
export async function touch(now = Date.now(), force = false, window?: string): Promise<void> {
  if (!force && now - lastTouch < TOUCH_EVERY_MS && window === lastWindow) return;
  lastTouch = now;
  lastWindow = window;
  try {
    await update((state) => noteSelf(state, now, window), now);
  } catch {
    // The state dir is unwritable. Ownership then simply does not apply.
  }
}

/**
 * The other agents that worked in one of these windows in the last ten minutes
 * and are still running. An old copy does not say where it works, so it counts
 * everywhere, and with no window known everyone counts.
 */
export async function otherActiveAgents(windows: string[] = [], now = Date.now()): Promise<Set<string>> {
  const { seen, used } = await load(now);
  const here = (id: string) => windows.length === 0 || !used[id] || windows.some((w) => used[id][w] !== undefined);
  return new Set(Object.keys(seen).filter((id) => id !== AGENT_ID && here(id)));
}

/** How many agents are working in these windows, this one included. */
export async function activeAgents(windows: string[] = [], now = Date.now()): Promise<number> {
  return (await otherActiveAgents(windows, now)).size + 1;
}

export interface PlaytestOwner {
  owner: string;
  startedSecondsAgo: number;
  quietSeconds: number;
}

/** The claim an old copy made. It names no window, so it may be any of them. */
function oldCopyClaim(state: Shared & Windows): Claim | undefined {
  const p = state.playtest;
  return p && !state.used[p.owner] ? p : undefined;
}

/**
 * Another agent that started the playtest in `window` and has been heard from
 * inside the lease. `onlyWindow` says no other window is open, so an old copy's
 * claim can only be about this one.
 */
export async function otherPlaytestOwner(window?: string, onlyWindow = true, now = Date.now()): Promise<PlaytestOwner | null> {
  const state = await load(now);
  const old = oldCopyClaim(state);
  let p: Claim | undefined = state.playtests[keyOf(window)];
  if (old && (!p || (onlyWindow && old.startedAt > p.startedAt))) p = old;
  if (!p || p.owner === AGENT_ID) return null;
  const lastHeard = state.seen[p.owner]?.at ?? p.startedAt;
  if (now - lastHeard > PLAYTEST_LEASE_MS) return null;
  return {
    owner: p.owner,
    startedSecondsAgo: Math.round((now - p.startedAt) / 1000),
    quietSeconds: Math.round((now - lastHeard) / 1000),
  };
}

/** Point agents.json's one playtest at our newest claim, unless an old copy holds it. */
function mirror(state: Shared & Windows, onlyWindow: boolean): void {
  if (!onlyWindow && oldCopyClaim(state)) return;
  const newest = Object.values(state.playtests).sort((a, b) => b.startedAt - a.startedAt)[0];
  if (newest) state.playtest = { ...newest };
  else delete state.playtest;
}

/** Claim the playtest in `window`. True when this agent already held it. */
export async function claimPlaytest(window?: string, onlyWindow = true, now = Date.now()): Promise<boolean> {
  let held = false;
  try {
    await update((state) => {
      held = state.playtests[keyOf(window)]?.owner === AGENT_ID;
      noteSelf(state, now, window);
      state.playtests[keyOf(window)] = { owner: AGENT_ID, startedAt: now };
      mirror(state, onlyWindow);
    }, now);
  } catch {
    // As in touch().
  }
  return held;
}

/** The playtest in `window` is over, whoever started it. */
export async function releasePlaytest(window?: string, onlyWindow = true): Promise<void> {
  try {
    await update((state) => {
      delete state.playtests[keyOf(window)];
      mirror(state, onlyWindow);
    });
  } catch {
    // As in touch().
  }
}

/** Window and script path -> when this agent last read all of it through the server (ms). */
const readAt = new Map<string, number>();
// Two places often have a script at the same path, so a read counts in its own window only.
const readKey = (path: string, window: string | undefined) => `${keyOf(window)}\n${path}`;

export function markScriptRead(path: string, at = Date.now(), window?: string): void {
  readAt.set(readKey(path, window), at);
}

export function scriptReadAt(path: string, window?: string): number {
  return readAt.get(readKey(path, window)) ?? 0;
}
