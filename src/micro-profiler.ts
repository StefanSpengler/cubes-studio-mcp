/**
 * Reads a MicroProfiler capture and says where the frame time went.
 *
 * Adapted from chrrxs/robloxstudio-mcp (MIT), cut down to what fits a short
 * answer: which timers are expensive, and what ran in the slowest frames.
 *
 * Decoding is Roblox's own LibMP (vendor/libmp.js, MIT, see
 * THIRD-PARTY-NOTICES.txt). Studio only records; plugin/src/Profilers.luau.
 */

import LibMP from "./vendor/libmp.js";

/** The part of a LibMP session used here. Tick values are bigint. */
export interface LibMPSession {
  IsValid(): boolean;
  Dispose(): void;
  GetTrackCount(): number;
  FetchSegments(track: number): { frameIdBegin: number; frameIdEnd: number }[];
  SelectTrack(track: number): boolean;
  SelectSegment(segment: number): boolean;
  FetchGlobalDesc(): { tickToMsCpu: number } | null;
  GetFrameIdMin(): number;
  GetFrameIdMax(): number;
  FetchFrameDesc(id: number): {
    frameAbsoluteId: number;
    tickStartCpu: bigint;
    tickEndCpu: bigint;
    isPaused: boolean;
  } | null;
  FetchTimerDesc(id: number): { timerName: string; groupId: number } | null;
  FetchGroupDesc(id: number): { groupName: string } | null;
  FetchThreadDesc(id: number): { threadName: string } | null;
  CreateLogIterator(): {
    Configure(config: Record<string, unknown>): boolean;
    RewindTo(first: number, last: number): void;
    Step(): boolean;
    GetState(): {
      frameId(): number;
      threadId(): number;
      timerId(): number;
      timestamp(): bigint;
      isEnter(): boolean;
      isExit(): boolean;
    };
    Dispose(): void;
  };
}

export interface FrameWindow {
  /** Absolute ids of the first and last frame recorded for this capture. A stream also holds older ones. */
  startFrame?: number;
  stopFrame?: number;
  /** Without those ids: only this much, counted back from the end. */
  seconds?: number;
}

export interface TimerCost {
  group: string;
  name: string;
  /** Its own time, without the timers inside it, per frame on average. */
  msPerFrame: number;
  /** Own time in its most expensive frame. */
  worstMs: number;
  /** Own time as a share of the captured time. Threads add up, so a sum can pass 100. */
  percent: number;
  /** With everything inside it. */
  totalMsPerFrame: number;
  callsPerFrame: number;
}

export interface SlowFrame {
  frame: number;
  atMs: number;
  ms: number;
  /** The most expensive timers in this frame, by their own time. */
  top: { group: string; name: string; ms: number }[];
  /** Thread that worked the most, and its heaviest chain of nested timers. */
  thread?: string;
  path: { name: string; ms: number }[];
}

export interface FrameReport {
  frames: number;
  capturedMs: number;
  frameMs: { average: number; median: number; p95: number; worst: number };
  over16ms: number;
  over33ms: number;
  timers: TimerCost[];
  groups: { group: string; msPerFrame: number; percent: number }[];
  slowFrames: SlowFrame[];
  /** Presents to the window per second; Studio draws slower in the background. */
  drawnFps?: number;
}

export class CaptureError extends Error {}

interface Frame {
  id: number;
  absolute: number;
  start: bigint;
  end: bigint;
  segment: number;
}

interface Segment {
  index: number | undefined;
  begin: number;
  end: number;
}

interface Scope {
  timer: number;
  enter: bigint;
  end: bigint;
  children: Scope[];
}

const SKIP = { SkipGpuThreads: true, SkipEvents: true, SkipPausedFrames: true, SkipFrameBoundaries: true };
/** Longer than this is a corrupt span. */
const MAX_SPAN_MS = 1e6;
/** Frames replayed before a slow one, so timers it inherited have their start. */
const WARMUP_FRAMES = 2;
const PATH_DEPTH = 10;

const round2 = (n: number) => Math.round(n * 100) / 100;
const isIdle = (name: string) => /^idle$|sleep/i.test(name);

let libmp: Promise<any> | undefined;

/** Decode and analyse raw capture bytes. Throws CaptureError when they are not a capture. */
export async function analyzeCapture(bytes: Uint8Array, window: FrameWindow, filter?: string, limit?: number): Promise<FrameReport> {
  libmp ??= (LibMP as any).create();
  const session: LibMPSession | null = (await libmp).Session.OpenFromBuffer(bytes);
  if (!session) throw new CaptureError("The capture could not be opened: it is damaged, or in a newer format than this server reads.");
  try {
    if (!session.IsValid()) throw new CaptureError("The capture is damaged, or in a newer format than this server reads.");
    return analyzeSession(session, window, filter, limit);
  } finally {
    session.Dispose();
  }
}

export function analyzeSession(session: LibMPSession, window: FrameWindow = {}, filter?: string, limit = 12): FrameReport {
  const msPerTick = session.FetchGlobalDesc()?.tickToMsCpu ?? 0;
  if (!(msPerTick > 0)) throw new CaptureError("The capture does not say how long a tick is.");
  const ms = (from: bigint, to: bigint) => Number(to - from) * msPerTick;

  const segments = readSegments(session);
  const frames = pickFrames(readFrames(session, segments), window, ms);
  if (frames.length === 0) {
    throw new CaptureError("The capture holds no frames. Studio stops drawing while it is minimized or the screen is off.");
  }

  // Names, cached: every event looks its timer up.
  const timers = new Map<number, { name: string; group: string }>();
  const timerOf = (id: number) => {
    let t = timers.get(id);
    if (!t) {
      const desc = session.FetchTimerDesc(id);
      const group = desc ? session.FetchGroupDesc(desc.groupId)?.groupName : undefined;
      timers.set(id, (t = { name: desc?.timerName || String(id), group: group || "?" }));
    }
    return t;
  };

  // One pass over every event of the window, with the open timers of each thread.
  const inWindow = new Set(frames.map((f) => f.id));
  const totals = new Map<number, { own: number; total: number; calls: number; perFrame: Map<number, number> }>();
  const stacks = new Map<number, { timer: number; enter: bigint; childMs: number }[]>();
  const presented = new Set<number>();
  const first = frames[0];
  const last = frames[frames.length - 1];
  const iterator = session.CreateLogIterator();
  try {
    iterator.Configure(SKIP);
    const state = iterator.GetState();
    let previousEnd: number | undefined;
    for (let s = first.segment; s <= last.segment; s += 1) {
      const segment = segments[s];
      const begin = s === first.segment ? Math.max(segment.begin, first.id - 1) : segment.begin;
      const end = s === last.segment ? last.id : segment.end;
      if (end < begin) continue;
      if (previousEnd !== undefined && begin !== previousEnd + 1) stacks.clear();
      previousEnd = end;
      if (segment.index !== undefined) session.SelectSegment(segment.index);
      iterator.RewindTo(begin, end);
      while (iterator.Step()) {
        const frame = state.frameId();
        const thread = state.threadId();
        const timer = state.timerId();
        let stack = stacks.get(thread);
        if (!stack) stacks.set(thread, (stack = []));
        if (state.isEnter()) {
          stack.push({ timer, enter: state.timestamp(), childMs: 0 });
          continue;
        }
        if (!state.isExit()) continue;
        const open = popTo(stack, (e) => e.timer === timer);
        if (!open) continue;
        const total = ms(open.enter, state.timestamp());
        if (total < 0 || total > MAX_SPAN_MS) continue;
        if (stack.length > 0) stack[stack.length - 1].childMs += total;
        if (!inWindow.has(frame)) continue;
        const own = Math.max(0, total - open.childMs);
        let t = totals.get(timer);
        if (!t) totals.set(timer, (t = { own: 0, total: 0, calls: 0, perFrame: new Map() }));
        t.own += own;
        t.total += total;
        t.calls += 1;
        t.perFrame.set(frame, (t.perFrame.get(frame) ?? 0) + own);
        const info = timerOf(timer);
        if (info.name === "Present" && info.group === "Render") presented.add(frame);
      }
    }
  } finally {
    iterator.Dispose();
  }

  const lengths = frames.map((f) => ms(f.start, f.end));
  const capturedMs = lengths.reduce((a, b) => a + b, 0);
  const sorted = [...lengths].sort((a, b) => a - b);
  const at = (p: number) => round2(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]);
  const needle = filter?.toLowerCase();

  const costs: TimerCost[] = [];
  const groups = new Map<string, number>();
  for (const [id, t] of totals) {
    const { name, group } = timerOf(id);
    if (isIdle(name)) continue;
    if (needle && !`${group}/${name}`.toLowerCase().includes(needle)) continue;
    groups.set(group, (groups.get(group) ?? 0) + t.own);
    let worst = 0;
    for (const v of t.perFrame.values()) worst = Math.max(worst, v);
    costs.push({
      group,
      name,
      msPerFrame: t.own / frames.length,
      worstMs: round2(worst),
      percent: round2((t.own / capturedMs) * 100),
      totalMsPerFrame: round2(t.total / frames.length),
      callsPerFrame: round2(t.calls / frames.length),
    });
  }
  costs.sort((a, b) => b.msPerFrame - a.msPerFrame);

  const slow = frames
    .map((f, i) => ({ f, ms: lengths[i] }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3);
  return {
    frames: frames.length,
    capturedMs: round2(capturedMs),
    frameMs: { average: round2(capturedMs / frames.length), median: at(0.5), p95: at(0.95), worst: at(1) },
    over16ms: lengths.filter((l) => l > 16.7).length,
    over33ms: lengths.filter((l) => l > 33.4).length,
    timers: costs.slice(0, limit).map((c) => ({ ...c, msPerFrame: round2(c.msPerFrame) })),
    groups: [...groups]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([group, own]) => ({ group, msPerFrame: round2(own / frames.length), percent: round2((own / capturedMs) * 100) })),
    slowFrames: slow.map(({ f, ms: length }) => ({
      frame: f.absolute,
      atMs: round2(ms(first.start, f.start)),
      ms: round2(length),
      ...readFrame(session, f, segments[f.segment], ms, timerOf),
    })),
    drawnFps: presented.size > 0 ? round2(presented.size / (capturedMs / 1000)) : undefined,
  };
}

/** Pop until an entry matches; timers that never closed are dropped on the way. */
function popTo<T>(stack: T[], match: (entry: T) => boolean): T | undefined {
  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (match(entry)) return entry;
  }
  return undefined;
}

function readSegments(session: LibMPSession): Segment[] {
  if (session.GetTrackCount() > 0 && session.SelectTrack(0)) {
    const out = session
      .FetchSegments(0)
      .map((s, index) => ({ index, begin: s.frameIdBegin, end: s.frameIdEnd }))
      .filter((s) => s.begin > 0 && s.end >= s.begin);
    if (out.length > 0) return out;
  }
  const max = session.GetFrameIdMax();
  return max > 0 ? [{ index: undefined, begin: Math.max(1, session.GetFrameIdMin()), end: max }] : [];
}

function readFrames(session: LibMPSession, segments: Segment[]): Frame[] {
  const out: Frame[] = [];
  segments.forEach((s, segment) => {
    if (s.index !== undefined) session.SelectSegment(s.index);
    for (let id = s.begin; id <= s.end; id += 1) {
      const d = session.FetchFrameDesc(id);
      // Resuming a paused profiler records one frame as long as the whole pause.
      if (!d || d.isPaused) continue;
      const frame = { id, absolute: d.frameAbsoluteId, start: BigInt(d.tickStartCpu), end: BigInt(d.tickEndCpu), segment };
      if (frame.end > frame.start) out.push(frame);
    }
  });
  return out;
}

function pickFrames(all: Frame[], window: FrameWindow, ms: (from: bigint, to: bigint) => number): Frame[] {
  const { startFrame, stopFrame, seconds } = window;
  let out = all.filter((f) => f.absolute >= (startFrame ?? 0) && f.absolute <= (stopFrame ?? Infinity));
  if (startFrame === undefined && seconds !== undefined && out.length > 0) {
    const end = out[out.length - 1].end;
    out = out.filter((f) => ms(f.start, end) <= seconds * 1000);
  }
  return out;
}

/** What one frame spent its time on. Timers that cross its edges count only the part inside. */
function readFrame(
  session: LibMPSession,
  frame: Frame,
  segment: Segment,
  ms: (from: bigint, to: bigint) => number,
  timerOf: (id: number) => { name: string; group: string },
): Pick<SlowFrame, "top" | "thread" | "path"> {
  const roots = new Map<number, Scope[]>();
  const stacks = new Map<number, Scope[]>();
  const attach = (thread: number, stack: Scope[], scope: Scope) => {
    if (stack.length > 0) stack[stack.length - 1].children.push(scope);
    else roots.set(thread, [...(roots.get(thread) ?? []), scope]);
  };
  if (segment.index !== undefined) session.SelectSegment(segment.index);
  const iterator = session.CreateLogIterator();
  try {
    iterator.Configure(SKIP);
    const state = iterator.GetState();
    iterator.RewindTo(Math.max(segment.begin, frame.id - WARMUP_FRAMES), frame.id);
    while (iterator.Step()) {
      const thread = state.threadId();
      let stack = stacks.get(thread);
      if (!stack) stacks.set(thread, (stack = []));
      if (state.isEnter()) {
        stack.push({ timer: state.timerId(), enter: state.timestamp(), end: 0n, children: [] });
      } else if (state.isExit()) {
        const timer = state.timerId();
        const scope = popTo(stack, (s) => s.timer === timer);
        if (!scope || state.frameId() !== frame.id || state.timestamp() <= frame.start) continue;
        scope.end = state.timestamp();
        attach(thread, stack, scope);
      }
    }
  } finally {
    iterator.Dispose();
  }
  // Still running when the frame ended.
  for (const [thread, stack] of stacks) {
    while (stack.length > 0) {
      const scope = stack.pop()!;
      scope.end = frame.end;
      attach(thread, stack, scope);
    }
  }

  const inside = (s: Scope) => {
    const from = s.enter > frame.start ? s.enter : frame.start;
    const to = s.end < frame.end ? s.end : frame.end;
    return to > from ? ms(from, to) : 0;
  };
  const own = new Map<number, number>();
  const busy = new Map<Scope, number>();
  // Busy time leaves out sleeping, so a waiting worker does not read as the bottleneck.
  const visit = (s: Scope): number => {
    let mine = inside(s);
    let childBusy = 0;
    for (const c of s.children) {
      childBusy += visit(c);
      mine -= inside(c);
    }
    mine = isIdle(timerOf(s.timer).name) ? 0 : Math.max(0, mine);
    own.set(s.timer, (own.get(s.timer) ?? 0) + mine);
    const total = isIdle(timerOf(s.timer).name) ? 0 : mine + childBusy;
    busy.set(s, total);
    return total;
  };
  let busiest: { thread: number; ms: number } | undefined;
  for (const [thread, scopes] of roots) {
    const total = scopes.reduce((sum, s) => sum + visit(s), 0);
    if (total > 0 && (!busiest || total > busiest.ms)) busiest = { thread, ms: total };
  }

  const path: SlowFrame["path"] = [];
  let level = busiest ? roots.get(busiest.thread)! : [];
  while (level.length > 0 && path.length < PATH_DEPTH) {
    const best = level.reduce((a, b) => (busy.get(b)! > busy.get(a)! ? b : a));
    if (busy.get(best)! <= 0) break;
    path.push({ name: timerOf(best.timer).name, ms: round2(busy.get(best)!) });
    level = best.children;
  }
  return {
    top: [...own]
      .filter(([, v]) => v >= 0.01)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, v]) => ({ ...timerOf(id), ms: round2(v) })),
    thread: busiest ? session.FetchThreadDesc(busiest.thread)?.threadName.trim() || undefined : undefined,
    path,
  };
}
