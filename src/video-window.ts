/**
 * Which OS window `video_record` may record, and where the 3D view sits in it.
 *
 * Windows only. PowerShell lists the Studio windows; choosing between them
 * happens here, where it can be tested. With several open the title has to name
 * the connected place, and anything short of one match is refused: recording the
 * wrong place is worse than recording nothing.
 *
 * Window titles adapted from chrrxs/robloxstudio-mcp (MIT): "<place> - Roblox
 * Studio", where a local file shows its full path but game.Name is the basename.
 */

import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { stateDir } from "./paths.js";

const SUFFIX = " - Roblox Studio";
const LIST_TIMEOUT_MS = 15_000;

/** Left, top, width, height, in pixels of the window's client area. */
export type Rect = [number, number, number, number];

export interface StudioWindow {
  hwnd: number;
  title: string;
  minimized: boolean;
  /** Client area size. */
  w: number;
  h: number;
  /** Visible child windows; the 3D view is one of them. */
  children: Rect[];
}

/** A part of the frame as fractions, so it holds whatever the capture's DPI scale. */
export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Does this window title belong to the place with this `game.Name`? */
export function titleMatches(title: string, placeName: string): boolean {
  if (!placeName || !title.endsWith(SUFFIX)) return false;
  const place = title.slice(0, -SUFFIX.length);
  if (place === placeName) return true;
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(place)) return false;
  const file = place.slice(Math.max(place.lastIndexOf("\\"), place.lastIndexOf("/")) + 1);
  return file === placeName || file.replace(/\.rbxlx?$/i, "") === placeName;
}

export type Pick =
  | { window: StudioWindow }
  | { error: string; hint: string; windows?: string[] };

export function pickStudioWindow(windows: StudioWindow[], placeName?: string): Pick {
  const open = windows.filter((w) => w.title.endsWith(SUFFIX));
  if (open.length === 0) {
    return { error: "studio_window_not_found", hint: "No Roblox Studio window with an open place was found on this computer." };
  }
  const matching = open.length === 1 ? open : open.filter((w) => titleMatches(w.title, placeName ?? ""));
  if (matching.length !== 1) {
    return {
      error: "studio_window_ambiguous",
      hint:
        `${open.length} Studio windows are open and ${matching.length} have the title of ` +
        `${placeName ? `the connected place "${placeName}"` : "a connected place (none is connected)"}, so nothing was recorded. ` +
        "Ask the user to close the others.",
      windows: open.map((w) => w.title),
    };
  }
  const window = matching[0];
  if (window.minimized) {
    return { error: "studio_minimized", hint: "Roblox Studio is minimized, so it draws nothing. Ask the user to restore the window; it may stay behind others." };
  }
  if (window.w < 50 || window.h < 50) return { error: "studio_window_too_small", hint: "Ask the user to enlarge the Studio window." };
  return { window };
}

/**
 * The 3D view's place in the window: the child window with the camera's
 * ViewportSize, trying the exact size first and then the display scales.
 */
export function viewportCrop(window: StudioWindow, viewport: { w: number; h: number }): Crop | null {
  for (const s of [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3, 0.8, 0.6667, 0.5714, 0.5]) {
    for (const [x, y, w, h] of window.children) {
      if (Math.abs(w - viewport.w * s) > 2 || Math.abs(h - viewport.h * s) > 2) continue;
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      const width = Math.min(x + w, window.w) - left;
      const height = Math.min(y + h, window.h) - top;
      if (width < 50 || height < 50) continue;
      return { x: left / window.w, y: top / window.h, w: width / window.w, h: height / window.h };
    }
  }
  return null;
}

// No caller input reaches this text. Titles travel as base64 so the console code page cannot damage them.
const LIST_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CubesWin {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X, Y; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref P p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  public static string List(int[] pids) {
    var wanted = new HashSet<uint>();
    foreach (var p in pids) wanted.Add((uint)p);
    var items = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!wanted.Contains(pid) || !IsWindowVisible(h)) return true;
      var text = new StringBuilder(1024);
      GetWindowTextW(h, text, text.Capacity);
      if (!text.ToString().EndsWith("Roblox Studio", StringComparison.Ordinal)) return true;
      R c; GetClientRect(h, out c);
      var o = new P(); ClientToScreen(h, ref o);
      var kids = new List<string>();
      EnumChildWindows(h, (k, m) => {
        R r;
        if (IsWindowVisible(k) && GetWindowRect(k, out r) && r.Rt - r.L >= 50 && r.B - r.T >= 50)
          kids.Add("[" + (r.L - o.X) + "," + (r.T - o.Y) + "," + (r.Rt - r.L) + "," + (r.B - r.T) + "]");
        return true;
      }, IntPtr.Zero);
      items.Add("{\\"hwnd\\":" + h.ToInt64() + ",\\"title\\":\\"" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text.ToString())) +
        "\\",\\"minimized\\":" + (IsIconic(h) ? "true" : "false") + ",\\"w\\":" + (c.Rt - c.L) + ",\\"h\\":" + (c.B - c.T) +
        ",\\"children\\":[" + string.Join(",", kids.ToArray()) + "]}");
      return true;
    }, IntPtr.Zero);
    return "[" + string.Join(",", items.ToArray()) + "]";
  }
}
'@
[void][CubesWin]::SetProcessDPIAware()
$ids = [int[]]@(Get-Process | Where-Object { $_.ProcessName -like 'RobloxStudio*' } | ForEach-Object { $_.Id })
[Console]::Out.Write([CubesWin]::List($ids))`;

/** Decode what LIST_SCRIPT printed. */
export function parseWindowList(stdout: string): StudioWindow[] {
  const raw = JSON.parse(stdout) as StudioWindow[];
  return raw
    .filter((w) => Number.isSafeInteger(w.hwnd) && w.hwnd > 0)
    .map((w) => ({ ...w, title: Buffer.from(w.title, "base64").toString("utf8") }));
}

/** Every visible Studio window. Windows only. */
export async function listStudioWindows(): Promise<StudioWindow[]> {
  // Add-Type compiles in TEMP, which this process cannot always write to.
  const tmp = join(stateDir(), "tmp");
  await mkdir(tmp, { recursive: true });
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LIST_SCRIPT],
      { windowsHide: true, timeout: LIST_TIMEOUT_MS, maxBuffer: 4_000_000, env: { ...process.env, TMP: tmp, TEMP: tmp } },
      (err, out, stderr) => (err ? reject(new Error(`could not list Studio windows: ${(stderr || err.message).trim().slice(0, 300)}`)) : resolve(out)),
    );
  });
  return parseWindowList(stdout);
}
