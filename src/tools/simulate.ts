/**
 * Studio's own simulators: a bad network connection, and another device's screen.
 *
 * Adapted from chrrxs/robloxstudio-mcp (MIT).
 *
 * Reads share a tool with writes here on purpose. Both reach Studio through eval,
 * and an eval is write-class whatever its Luau does, so a separate "read" tool
 * would not exist in the read-only build either.
 */

import { objectResult } from "../output-schema.js";
import { type ToolContext, type ToolEntry, commandTool, luaJson } from "../registry.js";
import { screenshotTool } from "../vision.js";

const NETWORK_KEYS = [
  "InboundNetworkMinDelayMs",
  "OutboundNetworkMinDelayMs",
  "InboundNetworkJitterMs",
  "OutboundNetworkJitterMs",
  "InboundNetworkLossPercent",
  "OutboundNetworkLossPercent",
] as const;
type NetworkValues = Partial<Record<(typeof NETWORK_KEYS)[number], number>>;

/** Delay ms, jitter ms and loss %, each applied in both directions. */
const PROFILES: Record<string, [number, number, number]> = { great: [15, 0, 0], good: [50, 10, 0], poor: [150, 100, 0.5] };
/** Roblox does not simulate more loss than this. */
const MAX_LOSS_PERCENT = 0.5;

const MAX_DEVICES = 6;
const MAX_IMAGE_CHARS = 6_000_000;

type Reply = Record<string, any>;

class BadArgs extends Error {}

/** Where a simulation applies: the edit place, or running test clients by player name. */
async function targetsFor(ctx: ToolContext, player: unknown): Promise<{ clients: string[]; running: boolean }> {
  const state = (await ctx.bridge.send("playtest_result", {})) as { running?: boolean; busLive?: boolean; players?: unknown } | undefined;
  const running = !!(state?.running || state?.busLive);
  if (typeof player === "string" && player !== "") {
    if (!running) throw new BadArgs("player names a playtest client, and no playtest is running.");
    return { clients: [player], running };
  }
  const names = Array.isArray(state?.players) ? state.players.filter((p): p is string => typeof p === "string") : [];
  return { clients: running ? names : [], running };
}

/** Run a chunk in the edit place (null) or in one client. A failure is a value, so one target cannot hide the rest. */
async function runIn(ctx: ToolContext, player: string | null, luau: string): Promise<Reply> {
  try {
    const reply =
      player === null
        ? await ctx.bridge.send("eval", { luau }, 30_000)
        : await ctx.bridge.send("client_eval", { luau, player }, 30_000);
    const { __via: _via, ...rest } = (reply ?? {}) as Reply;
    return rest;
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { error: e?.code ?? "failed", message: e?.message ?? String(err) };
  }
}

async function runAll(ctx: ToolContext, targets: (string | null)[], luau: string): Promise<{ results: Record<string, Reply>; failed: string[] }> {
  const replies = await Promise.all(targets.map((t) => runIn(ctx, t, luau)));
  const results = Object.fromEntries(targets.map((t, i) => [t ?? "edit", replies[i]]));
  return { results, failed: Object.keys(results).filter((k) => "error" in results[k]) };
}

function networkValues(args: Reply): NetworkValues {
  const profile = args.profile === undefined ? undefined : PROFILES[args.profile];
  const [delay, jitter, loss] = [args.latencyMs ?? profile?.[0], args.jitterMs ?? profile?.[1], args.lossPercent ?? profile?.[2]];
  for (const [name, v] of Object.entries({ latencyMs: delay, jitterMs: jitter, lossPercent: loss })) {
    if (v !== undefined && (!Number.isFinite(v) || v < 0)) throw new BadArgs(`${name} must be zero or more.`);
  }
  if (loss !== undefined && loss > MAX_LOSS_PERCENT) throw new BadArgs(`lossPercent cannot exceed ${MAX_LOSS_PERCENT}: Roblox simulates no more than that.`);
  const out: NetworkValues = {};
  for (const [side, on] of [["Inbound", args.direction !== "upload"], ["Outbound", args.direction !== "download"]] as const) {
    if (!on) continue;
    if (delay !== undefined) out[`${side}NetworkMinDelayMs`] = delay;
    if (jitter !== undefined) out[`${side}NetworkJitterMs`] = jitter;
    if (loss !== undefined) out[`${side}NetworkLossPercent`] = loss;
  }
  if (Object.keys(out).length === 0) throw new BadArgs("Pass a profile, or any of latencyMs, jitterMs and lossPercent.");
  return out;
}

export function networkLuau(values: NetworkValues): string {
  return `
local HttpService = game:GetService("HttpService")
local ns = settings():GetService("NetworkSettings")
local keys = HttpService:JSONDecode(${luaJson(NETWORK_KEYS)})
local desired = HttpService:JSONDecode(${luaJson(values)})
local function state()
  local out = {}
  for _, key in ipairs(keys) do out[key] = ns[key] end
  return out
end
local before = state()
for key, value in pairs(desired) do ns[key] = value end
if next(desired) == nil then return { state = before } end
return { before = before, state = state() }
`;
}

interface DeviceSettings {
  device?: string;
  orientation?: string;
  width?: number;
  height?: number;
  pixelDensity?: number;
  scalingMode?: string;
}

function deviceSettings(args: Reply): DeviceSettings {
  const { device, orientation, width, height, pixelDensity, scalingMode } = args;
  if ((width === undefined) !== (height === undefined)) throw new BadArgs("Pass width and height together.");
  for (const [name, v] of Object.entries({ width, height })) {
    if (v !== undefined && (!Number.isInteger(v) || v <= 0)) throw new BadArgs(`${name} must be a positive whole number.`);
  }
  if (pixelDensity !== undefined && !(Number.isFinite(pixelDensity) && pixelDensity > 0)) throw new BadArgs("pixelDensity must be positive.");
  const out = { device, orientation, width, height, pixelDensity, scalingMode };
  if (Object.values(out).every((v) => v === undefined)) throw new BadArgs("Pass a device, or another setting to change.");
  return out;
}

/** `op`: get, list, set or reset. */
export function deviceLuau(op: string, settings: DeviceSettings = {}): string {
  return `
local HttpService = game:GetService("HttpService")
local sim = game:GetService("StudioDeviceSimulatorService")
local op = HttpService:JSONDecode(${luaJson(op)})
local want = HttpService:JSONDecode(${luaJson(settings)})
local function plain(value)
  if typeof(value) == "Vector2" then return { width = value.X, height = value.Y } end
  if typeof(value) == "EnumItem" then return value.Name end
  if type(value) == "table" then
    local out = {}
    for k, v in pairs(value) do out[tostring(k)] = plain(v) end
    return out
  end
  return value
end
-- Built-in presets only: a custom device cannot be selected or restored by id.
local function devices()
  local list, ids = {}, {}
  for _, entry in ipairs(sim:GetDeviceListAsync()) do
    local item = if type(entry) == "table" then plain(entry) else { DeviceId = tostring(entry) }
    local id = item.DeviceId or item.deviceId or item.Id or item.id
    if id ~= nil then
      id = tostring(id)
      local ok, info = pcall(function() return plain(sim:GetDeviceInfoAsync(id)) end)
      if ok and type(info) == "table" then item = info end
      item.DeviceId = item.DeviceId or id
      if item.IsCustom ~= true then
        ids[string.lower(id)] = id
        table.insert(list, item)
      end
    end
  end
  return list, ids
end
local function state()
  local active = tostring(sim:GetDeviceAsync())
  local out = { device = active, simulating = active ~= "default" }
  if out.simulating then
    for key, method in pairs({ resolution = "GetResolutionAsync", pixelDensity = "GetPixelDensityAsync", orientation = "GetOrientationAsync", scalingMode = "GetScalingModeAsync" }) do
      local ok, value = pcall(function() return sim[method](sim) end)
      if ok then out[key] = plain(value) end
    end
  end
  return out
end
local function enumItem(enumType, name, label)
  local names = {}
  for _, item in ipairs(enumType:GetEnumItems()) do
    if string.lower(item.Name) == string.lower(name) then return item end
    table.insert(names, item.Name)
  end
  error(label .. " '" .. name .. "' is not one of: " .. table.concat(names, ", "), 0)
end
if op == "get" then
  local out = state()
  if out.simulating then
    local _, ids = devices()
    out.builtIn = ids[string.lower(out.device)] ~= nil
  end
  return { state = out }
end
if op == "list" then
  local list = devices()
  return { state = state(), devices = list }
end
local before = state()
if op == "reset" then
  sim:StopSimulationAsync()
  return { before = before, state = state() }
end
-- Everything is checked before anything changes.
local deviceId, orientation, scaling
if want.device then
  local _, ids = devices()
  deviceId = ids[string.lower(want.device)]
  if not deviceId then
    local names = {}
    for _, id in pairs(ids) do table.insert(names, id) end
    table.sort(names)
    error("device '" .. want.device .. "' is not one of: " .. table.concat(names, ", "), 0)
  end
end
if want.orientation then orientation = enumItem(Enum.ScreenOrientation, want.orientation, "orientation") end
if want.scalingMode then scaling = enumItem(Enum.DeviceSimulatorScalingMode, want.scalingMode, "scalingMode") end
-- Overrides go after the preset, which resets them.
if deviceId then sim:SetDeviceAsync(deviceId) end
if orientation then sim:SetOrientationAsync(orientation) end
if want.width then sim:SetResolutionAsync(want.width, want.height) end
if want.pixelDensity then sim:SetPixelDensityAsync(want.pixelDensity) end
if scaling then sim:SetScalingModeAsync(scaling) end
return { before = before, state = state() }
`;
}

const OFF_NOTE = (tool: string) =>
  `This stays on after the test ends, for the user too. Turn it off with ${tool} { action: "reset" } when done, after stopping the playtest.`;

/**
 * get and reset look everywhere, because Play Solo can copy a client's setting
 * back to the edit place. set goes where it is felt: the clients of a running
 * test, else the edit place, whose settings new clients start from.
 */
async function simulate(tool: string, args: Reply, ctx: ToolContext, luau: string): Promise<unknown> {
  const set = args.action === "set";
  const { clients, running } = await targetsFor(ctx, args.player);
  if (set && running && clients.length === 0) {
    return { error: "no_playtest_client", hint: "The running test has no player to apply this to. Start one with playtest_play, or stop it first." };
  }
  const named = typeof args.player === "string" && args.player !== "";
  const targets: (string | null)[] = set ? (clients.length > 0 ? clients : [null]) : named ? clients : [null, ...clients];
  const { results, failed } = await runAll(ctx, targets, luau);
  const done = failed.length < targets.length;
  return {
    ...(failed.length > 0
      ? { error: `${args.action}_failed`, hint: `Did not work for: ${failed.join(", ")}.${set && done ? ` It did for the others. ${OFF_NOTE(tool)}` : ""}` }
      : set
        ? { note: OFF_NOTE(tool) }
        : {}),
    targets: results,
  };
}

async function guarded(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof BadArgs) return { error: "bad_args", hint: err.message };
    throw err;
  }
}

/** Screenshots of one screen on several devices, then the device that was there before. */
async function deviceScreenshots(args: Reply, ctx: ToolContext): Promise<unknown> {
  const wanted = (args.devices as Reply[]).map((d) => ({ name: String(d.device), settings: deviceSettings(d) }));
  if (wanted.length === 0 || wanted.length > MAX_DEVICES) throw new BadArgs(`Pass 1 to ${MAX_DEVICES} devices.`);
  const { clients, running } = await targetsFor(ctx, undefined);
  if (clients.length > 1) return { error: "too_many_clients", hint: "Only a test with one player can be captured this way." };
  if (running && clients.length === 0) return { error: "no_playtest_client", hint: "The running test has no player screen to capture." };
  const target = clients[0] ?? null;

  const before = await runIn(ctx, target, deviceLuau("get"));
  if ("error" in before) return before;
  const was = before.state as Reply;
  if (was.simulating && was.builtIn !== true) {
    return { error: "custom_device_active", hint: `'${was.device}' is a custom device and could not be put back afterwards. Ask the user to switch it off first.` };
  }

  const settle = Math.min(3, Math.max(0, Number(args.settleSeconds ?? 0.5))) * 1000;
  const content: Array<Record<string, unknown>> = [];
  const shots: Reply[] = [];
  let used = 0;
  let restored: Reply = {};
  try {
    for (const { name, settings } of wanted) {
      const shot: Reply = { device: name };
      shots.push(shot);
      try {
        const applied = await runIn(ctx, target, deviceLuau("set", settings));
        if ("error" in applied) {
          Object.assign(shot, applied);
          continue;
        }
        shot.state = applied.state;
        await new Promise((r) => setTimeout(r, settle));
        const taken = (await screenshotTool.handler({ region: "viewport" }, ctx)) as Reply;
        const image = (taken?.__mcpContent as Reply[] | undefined)?.find((c) => c.type === "image");
        if (!image) Object.assign(shot, { error: taken?.error ?? "screenshot_failed", hint: taken?.hint });
        else if (used + image.data.length > MAX_IMAGE_CHARS) Object.assign(shot, { error: "too_many_pixels", hint: "Capture this device in a separate call." });
        else {
          used += image.data.length;
          content.push({ type: "text", text: name }, image);
        }
      } catch (err) {
        Object.assign(shot, { error: "screenshot_failed", message: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    restored = await runIn(
      ctx,
      target,
      was.simulating
        ? deviceLuau("set", {
            device: was.device,
            orientation: was.orientation,
            width: was.resolution?.width,
            height: was.resolution?.height,
            pixelDensity: was.pixelDensity,
            scalingMode: was.scalingMode,
          })
        : deviceLuau("reset"),
    );
  }
  const summary: Reply = {
    shots,
    restored: !("error" in restored),
    ...("error" in restored
      ? { restoreError: restored, hint: 'The simulated device was NOT put back. Call device_simulate { action: "reset" }.' }
      : {}),
  };
  if (content.length === 0) return { error: "no_screenshots", ...summary };
  return { __mcpContent: [...content, { type: "text", text: JSON.stringify(summary) }], __structured: summary };
}

const PLAYER = { type: "string", description: "One playtest client. Default: all of them." };
const DEVICE_PROPS = {
  device: { type: "string", description: "Device id from action list." },
  orientation: { type: "string", description: "Enum.ScreenOrientation name, like LandscapeLeft or Portrait." },
};
const TARGETS = objectResult({ targets: { type: "object" } });

export const SIMULATE_TOOLS: ToolEntry[] = [
  commandTool(
    {
      name: "network_simulate",
      category: "playtest",
      subcategories: ["network", "lag"],
      keywords: ["network", "latency", "ping", "lag", "jitter", "packet", "loss", "connection", "internet", "simulate", "slow"],
      description:
        "Fake a bad internet connection for playtest clients: latency, jitter, packet loss. Applies to the running test, else to the next one. Stays on until reset; get reads it.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["get", "set", "reset"] },
          profile: { type: "string", enum: Object.keys(PROFILES), description: "Preset for set. The values below override it." },
          latencyMs: { type: "number", description: "One-way delay per direction, so ping rises by twice this." },
          jitterMs: { type: "number" },
          lossPercent: { type: "number", description: "Max 0.5, a Roblox limit." },
          direction: { type: "string", enum: ["both", "download", "upload"], description: "Default both. download is server to client." },
          player: PLAYER,
        },
        required: ["action"],
      },
      outputSchema: TARGETS,
    },
    "client_eval",
    (args, ctx) =>
      guarded(async () => {
        const values =
          args.action === "set" ? networkValues(args) : args.action === "reset" ? Object.fromEntries(NETWORK_KEYS.map((k) => [k, 0])) : {};
        return simulate("network_simulate", args, ctx, networkLuau(values));
      }),
  ),
  commandTool(
    {
      name: "device_simulate",
      category: "viewport",
      subcategories: ["device", "mobile", "ui"],
      keywords: ["device", "simulator", "emulator", "phone", "tablet", "mobile", "console", "resolution", "orientation", "portrait", "simulate"],
      description:
        "Show Studio's viewport as a phone, tablet or console. list gives device ids, set picks one, get reads the current one. Stays on until reset.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["get", "list", "set", "reset"] },
          ...DEVICE_PROPS,
          width: { type: "number", description: "Pixels, with height. Overrides the device." },
          height: { type: "number" },
          pixelDensity: { type: "number" },
          scalingMode: { type: "string", description: "Enum.DeviceSimulatorScalingMode name." },
          player: PLAYER,
        },
        required: ["action"],
      },
      outputSchema: TARGETS,
    },
    "client_eval",
    (args, ctx) =>
      guarded(async () => {
        // One list is enough: every target has the same presets.
        if (args.action === "list") return runIn(ctx, null, deviceLuau("list"));
        return simulate("device_simulate", args, ctx, deviceLuau(args.action, args.action === "set" ? deviceSettings(args) : {}));
      }),
  ),
  commandTool(
    {
      name: "device_screenshots",
      category: "viewport",
      subcategories: ["device", "vision", "ui"],
      keywords: ["device", "screenshot", "matrix", "compare", "responsive", "phone", "tablet", "mobile", "layout"],
      description:
        "Screenshot the same view on up to 6 simulated devices to check a UI's layout, then put the original device back. Ids come from device_simulate list.",
      inputSchema: {
        type: "object",
        properties: {
          devices: { type: "array", items: { type: "object", properties: DEVICE_PROPS, required: ["device"] } },
          settleSeconds: { type: "number", description: "Wait before each shot. Default 0.5, max 3." },
        },
        required: ["devices"],
      },
      outputSchema: objectResult({ shots: { type: "array" }, restored: { type: "boolean" } }),
      // The screenshot falls back to the system's capture tool.
      effects: { process: true },
    },
    "client_eval",
    (args, ctx) => guarded(() => deviceScreenshots(args, ctx)),
  ),
];
