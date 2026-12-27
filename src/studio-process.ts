/**
 * Roblox Studio as a process: find it, start it, ask it to close.
 *
 * Adapted from chrrxs/robloxstudio-mcp (MIT), cut down to Windows and macOS.
 *
 * Closing can lose work, so two rules hold here. A process is a pid AND its start
 * time, because a pid is reused. And `requestClose` is what clicking the window's
 * X does: Studio still asks about unsaved changes. Nothing here kills a process.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { stateDir } from "./paths.js";

export interface StudioProcess {
  pid: number;
  /** Opaque, but fixed for the life of the process. */
  startedAt: string;
  /** Main window title. Always empty on macOS, which does not tell. */
  title: string;
}

export interface StudioHost {
  platform: NodeJS.Platform;
  list(): Promise<StudioProcess[]>;
  /** Start Studio and return its pid. Throws when it cannot be started. */
  launch(args: string[]): Promise<number>;
  /** Ask this exact process to close. False when it is gone or cannot be asked. */
  requestClose(target: StudioProcess): Promise<boolean>;
}

const COMMAND_TIMEOUT_MS = 15_000;

function run(file: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout) => (err ? fail(err) : done(stdout)),
    );
  });
}

// Fixed scripts. Values travel in environment variables, never in the text.
// By full path: a bare name is looked up in the working directory first.
function powershell(script: string, env?: Record<string, string>): Promise<string> {
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return run(exe, ["-NoProfile", "-NonInteractive", "-Command", script], env);
}

// Get-Process reports a missing name as an error, not as an empty set.
const WINDOWS_LIST = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$studio = @(); try { $studio = @(Get-Process RobloxStudioBeta -ErrorAction Stop) } catch { if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenName,*') { throw } }
$out = @($studio | ForEach-Object { [PSCustomObject]@{ pid = $_.Id; title = $_.MainWindowTitle; startedAt = $_.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() } })
ConvertTo-Json -InputObject $out -Compress`;

// Reading Handle pins the process, so it cannot be swapped between check and close.
const WINDOWS_CLOSE = `$ErrorActionPreference = 'Stop'
$p = $null; try { $p = [Diagnostics.Process]::GetProcessById([int]$env:CUBES_MCP_PID) } catch [ArgumentException] { 'gone'; return }
$null = $p.Handle
if ($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ne $env:CUBES_MCP_STARTED) { 'gone'; return }
if ($p.CloseMainWindow()) { 'asked' } else { 'refused' }`;

/** Sends the app the normal Quit event. SIGTERM would skip Studio's save prompt. */
const MAC_CLOSE = `ObjC.import("AppKit");
function run(argv) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  return !app.isNil() && app.terminate ? "asked" : "refused";
}`;

export function parseWindowsList(output: string): StudioProcess[] {
  const text = output.replace(/^\uFEFF/, "").trim();
  if (text === "") return [];
  const parsed: unknown = JSON.parse(text);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((raw) => {
    const p = raw as Partial<StudioProcess> | null;
    if (!p || !Number.isSafeInteger(p.pid) || (p.pid as number) <= 0 || !/^[1-9]\d*$/.test(String(p.startedAt))) {
      throw new Error("Unreadable list of Studio processes.");
    }
    return { pid: p.pid as number, startedAt: String(p.startedAt), title: typeof p.title === "string" ? p.title.trim() : "" };
  });
}

/** `ps -axo pid=,lstart=,comm=` under LC_ALL=C: a pid, a 24-character date, the executable. */
export function parseMacList(output: string): StudioProcess[] {
  const found: StudioProcess[] = [];
  for (const line of output.split("\n")) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/.exec(line);
    // The executable itself, so an MCP server with "RobloxStudio" in its path is not one.
    if (m && /(^|\/)RobloxStudio$/.test(m[3])) found.push({ pid: Number(m[1]), startedAt: m[2], title: "" });
  }
  return found;
}

/** The newest installed Studio. Refuses a half-finished update instead of starting it. */
export function newestWindowsStudio(root: string): string {
  const found = (existsSync(root) ? readdirSync(root) : [])
    .filter((name) => name.startsWith("version-"))
    .map((name) => join(root, name, "RobloxStudioBeta.exe"))
    .filter((exe) => existsSync(exe))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (found.length === 0) {
    throw new Error(`Roblox Studio was not found under ${root}. Set CUBES_MCP_STUDIO_EXE to RobloxStudioBeta.exe.`);
  }
  // AppSettings.xml is written last by the installer.
  if (!statSync(join(found[0], "..", "AppSettings.xml"), { throwIfNoEntry: false })?.size) {
    throw new Error("Roblox Studio is still updating or its last update did not finish. Open it once by hand, then retry.");
  }
  return found[0];
}

function studioExe(): string {
  const override = process.env.CUBES_MCP_STUDIO_EXE?.trim();
  if (override) {
    if (!isAbsolute(override) || !statSync(override, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("CUBES_MCP_STUDIO_EXE is not the absolute path of an existing file.");
    }
    return override;
  }
  if (process.platform === "win32") {
    return newestWindowsStudio(join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Roblox", "Versions"));
  }
  for (const apps of ["/Applications", join(homedir(), "Applications")]) {
    const exe = join(apps, "RobloxStudio.app", "Contents", "MacOS", "RobloxStudio");
    if (existsSync(exe)) return exe;
  }
  throw new Error("RobloxStudio.app was not found in Applications. Set CUBES_MCP_STUDIO_EXE to its executable.");
}

const realHost: StudioHost = {
  platform: process.platform,
  async list() {
    return process.platform === "win32"
      ? parseWindowsList(await powershell(WINDOWS_LIST))
      : parseMacList(await run("/bin/ps", ["-axo", "pid=,lstart=,comm="], { LC_ALL: "C" }));
  },
  launch(args) {
    const exe = studioExe();
    return new Promise((done, fail) => {
      // Detached: Studio must outlive this server.
      const child = spawn(exe, args, { cwd: homedir(), detached: true, stdio: "ignore" });
      child.once("error", fail);
      child.once("spawn", () => {
        child.unref();
        done(child.pid as number);
      });
    });
  },
  async requestClose(target) {
    if (process.platform === "win32") {
      const out = await powershell(WINDOWS_CLOSE, { CUBES_MCP_PID: String(target.pid), CUBES_MCP_STARTED: target.startedAt });
      return out.trim() === "asked";
    }
    if (!(await realHost.list()).some((p) => sameProcess(p, target))) return false;
    return (await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_CLOSE, String(target.pid)])).trim() === "asked";
  },
};

let host: StudioHost = realHost;
export const studioHost = (): StudioHost => host;
/** Tests must never start or close a real Studio. */
export function __setStudioHostForTest(fake: StudioHost | null): void {
  host = fake ?? realHost;
}

export function sameProcess(a: StudioProcess, b: StudioProcess): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** The absolute path of a place file that exists, or an error saying why not. */
export function placeFile(raw: string): string {
  // A network path would make Windows send the user's credentials to that host.
  if (/^[\\/]{2}/.test(raw)) throw new Error("Network paths are not opened. Copy the place to this computer first.");
  const path = resolve(raw);
  if (![".rbxl", ".rbxlx"].includes(extname(path).toLowerCase())) throw new Error("Only .rbxl and .rbxlx place files can be opened.");
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`No such file: ${path}`);
  return path;
}

export const openFileArgs = (path: string): string[] => ["--task", "EditFile", "--localPlaceFile", path];
export const openPlaceArgs = (placeId: number, universeId: number): string[] =>
  ["--task", "EditPlace", "--placeId", String(placeId), "--universeId", String(universeId)];

const part = (referent: string, cls: string, name: string, y: number, size: [number, number, number], rgb: number) =>
  `<Item class="${cls}" referent="${referent}"><Properties><string name="Name">${name}</string><bool name="Anchored">true</bool>` +
  `<CoordinateFrame name="CFrame"><X>0</X><Y>${y}</Y><Z>0</Z><R00>1</R00><R01>0</R01><R02>0</R02><R10>0</R10><R11>1</R11><R12>0</R12><R20>0</R20><R21>0</R21><R22>1</R22></CoordinateFrame>` +
  `<Color3uint8 name="Color3uint8">${rgb}</Color3uint8><Vector3 name="size"><X>${size[0]}</X><Y>${size[1]}</Y><Z>${size[2]}</Z></Vector3></Properties></Item>`;

/** A new place: a floor to stand on and a spawn. */
const BASEPLATE_XML =
  `<roblox version="4"><Item class="Workspace" referent="W"><Properties><string name="Name">Workspace</string></Properties>` +
  part("B", "Part", "Baseplate", -8, [512, 16, 512], 0xff5b5b5b) +
  part("S", "SpawnLocation", "SpawnLocation", 0.5, [12, 1, 12], 0xffa3a2a5) +
  `</Item></roblox>\n`;

/**
 * Write a new place and return its path: Studio opens a place from a file or by
 * id only. Never deleted, because the user may have pressed Save in it.
 */
export function newPlaceFile(): string {
  const dir = join(stateDir(), "places");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `New place ${randomBytes(4).toString("hex")}.rbxlx`);
  writeFileSync(path, BASEPLATE_XML, { flag: "wx" });
  return path;
}
