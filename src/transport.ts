/**
 * The seam between the MCP server and whatever is driving Roblox Studio.
 *
 * Everything above this line (the specialist tools, the core handlers, the
 * resource handlers) depends only on this interface. `StudioBridge` is one
 * implementation — an HTTP long-poll bridge to the Studio plugin — and
 * `FakeTransport` in the tests is another.
 *
 * Keeping tools typed against the interface rather than the concrete bridge is
 * what makes them unit-testable without binding a port, and what leaves room
 * for a second transport (Open Cloud) without touching a single tool handler.
 */

/** Which bridge channel a command travels down. Capability is derived from this. */
export type Channel = "eval" | "mutate" | "dispatch" | "local";

/**
 * One connected Studio window.
 *
 * Declared on the seam rather than in `bridge.ts` so a tool can read it without
 * depending on the concrete HTTP bridge — the same reason everything else above
 * this line depends on the interface.
 */
export interface StudioInstance {
  /** Plugin-supplied, stable for the life of that Studio window. */
  id: string;
  placeId?: number;
  placeName?: string;
  /** The published place's name, which Studio puts in its title bar. Absent from older plugins. */
  placeTitle?: string;
  /** What the plugin calls itself: "edit", "server", "client-1", ... */
  role?: string;
  transport: "websocket" | "long-poll";
  writeEnabled: boolean;
  lastSeen: number;
  protocol: number | null;
}

/**
 * A window opened beside the main one for a side job: a photo booth that
 * renders models and screens while the main place is busy. It is only ever
 * reached by naming it, so opening one does not make every untargeted call
 * stop and ask which window was meant.
 */
const SIDE_PLACE = /photo.?booth/i;

/** The windows an untargeted command may land in: every one that is not a side window. */
export function mainWindows<T extends { placeName?: string }>(live: T[]): T[] {
  return live.filter((i) => !SIDE_PLACE.test(i.placeName ?? ""));
}

/**
 * The window an untargeted command would go to right now, or undefined when that
 * is open (several windows, none chosen). Never throws and changes nothing: for
 * bookkeeping. Something that acts on a window uses `resolveWindow`.
 */
export function currentWindow(bridge: StudioTransport): string | undefined {
  const live = bridge.listInstances?.() ?? [];
  const chosen = bridge.chosenInstance;
  if (chosen) return live.some((i) => i.id === chosen) ? chosen : undefined;
  const main = mainWindows(live);
  return main.length === 1 ? main[0].id : undefined;
}

/** `window` and every other open window of the same place, which share its save data and scripts. */
export function samePlaceWindows(bridge: StudioTransport, window: string | undefined): string[] {
  if (window === undefined) return [];
  const live = bridge.listInstances?.() ?? [];
  const mine = live.find((i) => i.id === window);
  // An unpublished place has id 0, like every other one, so its name decides.
  const same = (i: StudioInstance) => (i.placeId || i.placeName) === (mine?.placeId || mine?.placeName);
  return [window, ...live.filter((i) => mine && i.id !== window && same(i)).map((i) => i.id)];
}

export interface StudioTransport {
  /** Queue a command for Studio and await its result. Rejects with BridgeError. */
  /**
   * `target` names one Studio window (see `listInstances`). Without it the
   * command goes to the window chosen with `chooseInstance`, or the only one
   * open; with several open and none chosen it rejects with `choose_window`.
   */
  send(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    target?: string,
  ): Promise<unknown>;
  /** True if something is currently polling us. */
  readonly connected: boolean;
  /**
   * Connected Studio windows, when the transport tracks them.
   *
   * Optional because a fake in a test does not have to, and because a second
   * transport (Open Cloud) has no notion of a window at all.
   */
  listInstances?(): StudioInstance[];
  /**
   * The window `send` would pick for an untargeted command, failing the same way.
   * A tool that checks a window and then acts on it resolves it once and passes
   * it as `target`, so both land in the same one. Undefined when none is known.
   */
  resolveWindow?(): string | undefined;
  /** Send later calls to this window. False if it is not connected. */
  chooseInstance?(id: string): boolean;
  /** The window chosen with `chooseInstance`, if any. */
  readonly chosenInstance?: string | null;
  /** True only if connected AND the user has opted into writes. */
  readonly writeEnabled: boolean;
  /**
   * Where code running in Studio can POST data to the server on its own, without
   * being asked (the code mirror's watcher). Null when the transport cannot
   * receive it. The token is handed to Studio-side code the server wrote itself.
   */
  pushEndpoint?(): { url: string; token: string; owner?: boolean } | null;
  /** Who receives what arrives at `pushEndpoint`; its answer is sent back. Null to stop. */
  onPush?(handler: ((body: unknown) => Promise<unknown>) | null): void;
  /** Collect a large result a playtest POSTed under this id (src/uploads.ts). Null when it is not all there. */
  takeUpload?(id: string): Promise<Buffer | null>;
}

/**
 * Structured failure from the Studio side of the bridge. Carries a stable
 * `code` so callers can branch without string-matching the message.
 */
export class BridgeError extends Error {
  code: string;
  detail: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.detail = detail;
  }
}
