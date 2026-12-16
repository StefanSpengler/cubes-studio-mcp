/**
 * Several agents, one Studio.
 *
 * Every MCP client session runs its own copy of this server, and they all drive
 * the same Studio. Studio has one playtest and one copy of each script, so two
 * agents collide: one stops the playtest another is in the middle of, or writes
 * a script from a stale read and silently wipes the other's change.
 *
 * Each copy gets an id for its lifetime. The shared facts (who was active
 * lately, who started the running playtest) live in one small file under the
 * state dir, because whichever copy owns the bridge port may be an older build
 * and cannot be trusted to hold them. What this copy has read stays in memory:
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

interface Shared {
  seen: Record<string, Seen>;
  playtest?: { owner: string; startedAt: number };
}

function file(): string {
  return join(stateDir(), "agents.json");
}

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
 * The shared state, with agents that are gone left out. Only a missing or
 * unparsable file is "empty": any other read error (Windows refuses a read
 * while another copy renames over the file) is retried, then thrown, so a
 * writer never mistakes a busy file for a blank one and saves over it.
 */
async function load(now = Date.now()): Promise<Shared> {
  let text = "";
  for (let attempt = 0; ; attempt += 1) {
    try {
      text = await readFile(file(), "utf8");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { seen: {} };
      if (attempt >= 5) throw err;
      await sleep(20);
    }
  }
  let raw: Partial<Shared>;
  try {
    raw = JSON.parse(text) as Partial<Shared>;
  } catch {
    return { seen: {} };
  }
  const seen: Record<string, Seen> = {};
  for (const [id, s] of Object.entries(raw.seen ?? {})) {
    if (!s || typeof s.at !== "number" || typeof s.pid !== "number") continue;
    if (now - s.at > ACTIVE_MS || !alive(s.pid)) continue;
    seen[id] = { at: s.at, pid: s.pid };
  }
  const p = raw.playtest;
  // An owner that is gone holds nothing.
  const held = p && typeof p.owner === "string" && typeof p.startedAt === "number" && seen[p.owner];
  return { seen, ...(held ? { playtest: { owner: p.owner, startedAt: p.startedAt } } : {}) };
}

/**
 * Load, change, save, with the other copies kept out meanwhile. Without the
 * lock two copies load the same state and the second save drops the first's
 * change, which is how a playtest claim went missing.
 */
async function update(change: (state: Shared) => void, now = Date.now()): Promise<void> {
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
    await atomicWrite(file(), JSON.stringify(state));
  } finally {
    await rm(lock, { force: true }).catch(() => {});
  }
}

let lastTouch = 0;

/**
 * Note that this agent is alive. Called on every tool call, written at most
 * every 20 s. Never throws: losing a heartbeat must not fail the call it rode on.
 */
export async function touch(now = Date.now(), force = false): Promise<void> {
  if (!force && now - lastTouch < TOUCH_EVERY_MS) return;
  lastTouch = now;
  try {
    await update((state) => {
      state.seen[AGENT_ID] = { at: now, pid: process.pid };
    }, now);
  } catch {
    // The state dir is unwritable. Ownership then simply does not apply.
  }
}

/** The other agents that made a call in the last ten minutes and are still running. */
export async function otherActiveAgents(now = Date.now()): Promise<Set<string>> {
  const ids = new Set(Object.keys((await load(now)).seen));
  ids.delete(AGENT_ID);
  return ids;
}

/** How many agents are working on this Studio, this one included. */
export async function activeAgents(now = Date.now()): Promise<number> {
  return (await otherActiveAgents(now)).size + 1;
}

export interface PlaytestOwner {
  owner: string;
  startedSecondsAgo: number;
  quietSeconds: number;
}

/** Another agent that started the playtest and has been heard from inside the lease. */
export async function otherPlaytestOwner(now = Date.now()): Promise<PlaytestOwner | null> {
  const state = await load(now);
  const p = state.playtest;
  if (!p || p.owner === AGENT_ID) return null;
  const lastHeard = state.seen[p.owner]?.at ?? p.startedAt;
  if (now - lastHeard > PLAYTEST_LEASE_MS) return null;
  return {
    owner: p.owner,
    startedSecondsAgo: Math.round((now - p.startedAt) / 1000),
    quietSeconds: Math.round((now - lastHeard) / 1000),
  };
}

/** Claim the playtest. True when this agent already held it. */
export async function claimPlaytest(now = Date.now()): Promise<boolean> {
  let held = false;
  try {
    await update((state) => {
      held = state.playtest?.owner === AGENT_ID;
      state.seen[AGENT_ID] = { at: now, pid: process.pid };
      state.playtest = { owner: AGENT_ID, startedAt: now };
    }, now);
  } catch {
    // As in touch().
  }
  return held;
}

export async function releasePlaytest(): Promise<void> {
  try {
    await update((state) => {
      delete state.playtest;
    });
  } catch {
    // As in touch().
  }
}

/** Script path -> when this agent last read all of it through the server (ms). */
const readAt = new Map<string, number>();

export function markScriptRead(path: string, at = Date.now()): void {
  readAt.set(path, at);
}

export function scriptReadAt(path: string): number {
  return readAt.get(path) ?? 0;
}
