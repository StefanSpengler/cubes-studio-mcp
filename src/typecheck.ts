/**
 * Type-check a code mirror with luau-lsp, and report only what is new.
 *
 * A real game fails a strict check in thousands of places that nobody is going
 * to fix (third-party modules, instances the checker cannot see), so the raw
 * output is useless as a signal. What is useful is the difference: a problem
 * that was not there on the last run was caused by the last change. The first
 * run only records a baseline.
 *
 * Nothing is downloaded. The checker is used if it is already on this machine
 * (rokit, aftman, the VS Code extension, or PATH), with the Roblox definitions
 * the VS Code extension keeps. Without either, the check reports why and the
 * mirror carries on.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { stateDir } from "./paths.js";
import { atomicWrite } from "./profile.js";

export interface SourcemapEntry {
  segs: string[];
  cls: string[];
  ext: string;
  dir: boolean;
  /** Path of the file inside the mirror folder, `/` separated. */
  rel: string;
}

export interface Problem {
  file: string;
  line: number;
  kind: string;
  message: string;
}

export type TypecheckResult = { unavailable: string } | { total: number; fresh: Problem[]; firstRun: boolean };

const SCRIPT_CLASS: Record<string, string> = {
  luau: "ModuleScript",
  "local.luau": "LocalScript",
  "server.luau": "Script",
  "client.luau": "Script",
  "legacy.luau": "Script",
};

interface Node {
  name: string;
  className: string;
  filePaths?: string[];
  children?: Node[];
}

/** A Rojo-style sourcemap, so `require(script.Parent.X)` and service lookups resolve. */
export function buildSourcemap(entries: SourcemapEntry[], dir: string): Node {
  const root: Node = { name: "game", className: "DataModel", children: [] };
  for (const entry of entries) {
    let node = root;
    entry.segs.forEach((name, depth) => {
      node.children ??= [];
      let child = node.children.find((c) => c.name === name);
      if (!child) {
        child = { name, className: entry.cls[depth] || "Folder" };
        node.children.push(child);
      }
      node = child;
    });
    node.className = SCRIPT_CLASS[entry.ext] ?? "ModuleScript";
    node.filePaths = [join(dir, entry.rel).replace(/\\/g, "/")];
  }
  return root;
}

function newest(dir: string, bin: string): string | null {
  if (!existsSync(dir)) return null;
  const parse = (v: string) => v.split(".").map((n) => Number(n) || 0);
  const versions = readdirSync(dir).sort((x, y) => {
    const [a, b] = [parse(x), parse(y)];
    for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0);
    return 0;
  });
  for (const v of versions) {
    const candidate = join(dir, v, bin);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** luau-lsp as an absolute path, or null. CUBES_MCP_LUAU_LSP overrides the search. */
export function findLuauLsp(): string | null {
  const explicit = process.env.CUBES_MCP_LUAU_LSP;
  if (explicit) return isAbsolute(explicit) && existsSync(explicit) ? explicit : null;
  const exe = process.platform === "win32" ? ".exe" : "";
  const home = homedir();
  // The real binaries, not the rokit/aftman shims on PATH: a shim refuses to run
  // outside a project that lists the tool.
  const stored =
    newest(join(home, ".rokit", "tool-storage", "johnnymorganz", "luau-lsp"), `luau-lsp${exe}`) ??
    newest(join(home, ".aftman", "tool-storage", "JohnnyMorganz", "luau-lsp"), `luau-lsp${exe}`);
  if (stored) return stored;
  const extensions = join(home, ".vscode", "extensions");
  if (existsSync(extensions)) {
    for (const name of readdirSync(extensions).filter((n) => n.startsWith("johnnymorganz.luau-lsp-")).sort().reverse()) {
      const server = join(extensions, name, "bin", `server${exe}`);
      if (existsSync(server)) return server;
    }
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir) || /[\\/]\.(rokit|aftman)[\\/]bin[\\/]?$/.test(dir)) continue;
    const candidate = join(dir, `luau-lsp${exe}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Roblox's global type definitions. CUBES_MCP_LUAU_DEFS overrides the search. */
export function findRobloxDefs(): string | null {
  const explicit = process.env.CUBES_MCP_LUAU_DEFS;
  if (explicit) return isAbsolute(explicit) && existsSync(explicit) ? explicit : null;
  const home = homedir();
  const storage = "johnnymorganz.luau-lsp";
  const dirs = [
    stateDir(),
    process.env.APPDATA ? join(process.env.APPDATA, "Code", "User", "globalStorage", storage) : "",
    join(home, "Library", "Application Support", "Code", "User", "globalStorage", storage),
    join(home, ".config", "Code", "User", "globalStorage", storage),
  ];
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const found = readdirSync(dir).filter((n) => /^globalTypes.*\.d\.luau$/.test(n)).sort();
    if (found.length > 0) return join(dir, found[0]);
  }
  return null;
}

/** `path [module](line,col): Kind: message`, with any following lines belonging to the message. */
export function parseOutput(output: string, dir: string): Problem[] {
  const problems: Problem[] = [];
  let last: Problem | null = null;
  for (const line of output.split(/\r?\n/)) {
    const m = /^(.+?\.luau)(?: \[[^\]]*\])?\((\d+),\d+\): (\w+): (.*)$/.exec(line);
    if (m) {
      last = { file: relative(dir, m[1]).replace(/\\/g, "/"), line: Number(m[2]), kind: m[3], message: m[4] };
      problems.push(last);
    } else if (last && line.trim() !== "" && !line.startsWith("[")) {
      last.message += ` ${line.trim()}`;
    }
  }
  return problems;
}

const keyOf = (p: Problem) => `${p.file.toLowerCase()}\n${p.kind}\n${p.message}`;

/** Problems that appear more often now than in the baseline, which ignores line numbers. */
export function freshProblems(now: Problem[], baseline: Record<string, number>): Problem[] {
  const seen = new Map<string, number>();
  const fresh: Problem[] = [];
  for (const p of now) {
    const key = keyOf(p);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > (baseline[key] ?? 0)) fresh.push(p);
  }
  return fresh;
}

function countsOf(problems: Problem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const p of problems) counts[keyOf(p)] = (counts[keyOf(p)] ?? 0) + 1;
  return counts;
}

export async function typecheck(opts: { dir: string; stateDir: string; entries: SourcemapEntry[] }): Promise<TypecheckResult> {
  const bin = findLuauLsp();
  if (!bin) return { unavailable: "luau-lsp is not installed (set CUBES_MCP_LUAU_LSP to its path)" };
  const defs = findRobloxDefs();
  if (!defs) return { unavailable: "no Roblox type definitions found (set CUBES_MCP_LUAU_DEFS to globalTypes.d.luau)" };

  await mkdir(opts.stateDir, { recursive: true });
  const sourcemap = join(opts.stateDir, "sourcemap.json");
  await atomicWrite(sourcemap, JSON.stringify(buildSourcemap(opts.entries, opts.dir)));

  const output = await new Promise<string | null>((done) => {
    let out = "";
    let killed = false;
    const child = spawn(bin, ["analyze", `--sourcemap=${sourcemap}`, `--definitions=${defs}`, opts.dir], {
      cwd: opts.dir,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, 120_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      done(killed ? null : out);
    });
  });
  // A run that did not finish must not become the baseline: an empty one would
  // make every known problem look new on the next run.
  if (output === null) return { unavailable: "luau-lsp did not finish" };

  const problems = parseOutput(output, opts.dir);
  const baselineFile = join(opts.stateDir, "typecheck.json");
  let baseline: Record<string, number> | null = null;
  try {
    baseline = JSON.parse(await readFile(baselineFile, "utf8")).counts ?? null;
  } catch {
    // First run for this place.
  }
  // Each problem is reported once: after this run it is part of the baseline.
  await atomicWrite(baselineFile, JSON.stringify({ at: new Date().toISOString(), counts: countsOf(problems) }));
  return { total: problems.length, fresh: baseline ? freshProblems(problems, baseline) : [], firstRun: baseline === null };
}
