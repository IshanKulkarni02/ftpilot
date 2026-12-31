import * as fs from "fs";
import * as path from "path";

export type PackageManager = "npm" | "yarn" | "pnpm";

export function detectPackageManager(cwd: string): PackageManager {
  if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  return "npm";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readPackageJson(cwd: string): any | undefined {
  const p = path.join(cwd, "package.json");
  if (!fs.existsSync(p)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

/** Looks at package.json's scripts for a "build" script and suggests the run command for the detected package manager. */
export function detectBuildCommand(cwd: string): string | undefined {
  const pkg = readPackageJson(cwd);
  if (!pkg?.scripts?.build) return undefined;
  const pm = detectPackageManager(cwd);
  return pm === "npm" ? "npm run build" : `${pm} build`;
}

const FRAMEWORK_OUTPUT_HINTS: Array<{ dep: string; dir: string }> = [
  { dep: "vite", dir: "dist" },
  { dep: "react-scripts", dir: "build" },
  { dep: "@angular/cli", dir: "dist" },
  { dep: "parcel", dir: "dist" },
  { dep: "vue-cli-service", dir: "dist" },
  { dep: "@vue/cli-service", dir: "dist" },
];

const COMMON_OUTPUT_DIRS = ["dist", "build", "out"];

function stripJsonComments(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Static (no build needed) best guess at the output folder: tsconfig outDir, then known framework conventions, then an already-built common folder. */
export function detectOutputDir(cwd: string): string | undefined {
  const tsconfigPath = path.join(cwd, "tsconfig.json");
  if (fs.existsSync(tsconfigPath)) {
    try {
      const tsconfig = JSON.parse(stripJsonComments(fs.readFileSync(tsconfigPath, "utf8")));
      const outDir = tsconfig?.compilerOptions?.outDir;
      if (typeof outDir === "string" && outDir.length > 0) {
        return outDir.replace(/^\.\//, "");
      }
    } catch {
      // malformed tsconfig — fall through to other heuristics
    }
  }

  const pkg = readPackageJson(cwd);
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const hint of FRAMEWORK_OUTPUT_HINTS) {
      if (deps?.[hint.dep]) return hint.dir;
    }
  }

  for (const name of COMMON_OUTPUT_DIRS) {
    const full = path.join(cwd, name);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory() && fs.readdirSync(full).length > 0) {
      return name;
    }
  }

  return undefined;
}

/** Reads .env.example (falling back to .env) and returns the declared key names, in file order. */
export function detectEnvKeys(cwd: string): string[] {
  const candidates = [".env.example", ".env"];
  let raw: string | undefined;
  for (const name of candidates) {
    const p = path.join(cwd, name);
    if (!fs.existsSync(p)) continue;
    try {
      raw = fs.readFileSync(p, "utf8");
      break;
    } catch {
      // unreadable (permissions, or a directory of this name) — try the next candidate
    }
  }
  if (!raw) return [];

  const keys: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

const MONOREPO_CONTAINERS = ["apps", "packages"];
const COMMON_SINGLE_APP_DIRS = ["client", "frontend", "web", "app"];
const MAX_CANDIDATES = 8;

/**
 * Workspace-relative folders worth running detectProject on: the repo root itself (if it has a
 * package.json), one level into common monorepo containers (apps/*, packages/*), and a few
 * common single-frontend folder names. Used by "FTPilot: Setup" to propose targets without the
 * user hand-picking folders first. Capped so a huge monorepo doesn't turn into a long scan.
 */
export function findProjectCandidates(workspaceRoot: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (rel: string) => {
    if (seen.has(rel) || candidates.length >= MAX_CANDIDATES) return;
    seen.add(rel);
    candidates.push(rel);
  };

  if (fs.existsSync(path.join(workspaceRoot, "package.json"))) add(".");

  // Sorted (readdirSync order isn't guaranteed, so an unsorted cap would pick a different subset
  // per machine/filesystem) and round-robinned across containers so a large "apps" doesn't starve
  // a small "packages" under MAX_CANDIDATES.
  const perContainer: string[][] = MONOREPO_CONTAINERS.map((container) => {
    const dir = path.join(workspaceRoot, container);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, "package.json")))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => `${container}/${name}`);
  });
  for (let i = 0; candidates.length < MAX_CANDIDATES && perContainer.some((list) => i < list.length); i++) {
    for (const list of perContainer) {
      if (i < list.length) add(list[i]);
    }
  }

  for (const name of COMMON_SINGLE_APP_DIRS) {
    if (fs.existsSync(path.join(workspaceRoot, name, "package.json"))) add(name);
  }

  return candidates;
}

const IGNORE_TOP_LEVEL = new Set(["node_modules", ".git", ".vscode", ".ftbdeploy"]);

export type DirSnapshot = Record<string, number>;

function latestMtime(dir: string, depth = 0): number {
  let latest = fs.statSync(dir).mtimeMs;
  if (depth > 4) return latest;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return latest;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const m = entry.isDirectory() ? latestMtime(full, depth + 1) : fs.statSync(full).mtimeMs;
    if (m > latest) latest = m;
  }
  return latest;
}

/** Top-level dir name -> latest mtime found anywhere inside it. Used to detect which folder a build just touched. */
export function snapshotTopLevelDirs(cwd: string): DirSnapshot {
  const snap: DirSnapshot = {};
  if (!fs.existsSync(cwd)) return snap;
  for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
    if (!entry.isDirectory() || IGNORE_TOP_LEVEL.has(entry.name) || entry.name.startsWith(".")) continue;
    snap[entry.name] = latestMtime(path.join(cwd, entry.name));
  }
  return snap;
}

/** Dirs that are new or whose contents changed between two snapshots, most-likely-output-folder first. */
export function diffTopLevelDirs(before: DirSnapshot, after: DirSnapshot): string[] {
  const changed: string[] = [];
  for (const [name, mtime] of Object.entries(after)) {
    if (!(name in before) || before[name] !== mtime) {
      changed.push(name);
    }
  }
  return changed.sort((a, b) => {
    const rank = (n: string) => {
      const i = COMMON_OUTPUT_DIRS.indexOf(n);
      return i === -1 ? 99 : i;
    };
    return rank(a) - rank(b);
  });
}

/** Next.js: static export ("output: 'export'") writes to distDir or "out"; anything else needs a Node server, not an FTP upload. */
function detectNextOutput(cwd: string): { dir?: string; note?: string } {
  const file = ["next.config.ts", "next.config.mjs", "next.config.js"].map((n) => path.join(cwd, n)).find((p) => fs.existsSync(p));
  const src = file ? fs.readFileSync(file, "utf8") : "";
  if (/output\s*:\s*["']export["']/.test(src)) {
    const distDir = /distDir\s*:\s*["']([^"']+)["']/.exec(src)?.[1];
    return { dir: distDir ? distDir.replace(/^\.\//, "") : "out" };
  }
  return { note: "Next.js without output: \"export\" needs a Node server; set output: \"export\" in next.config to deploy static files over FTP." };
}

export interface DetectResult {
  /** Workspace-relative folder that actually holds package.json (may differ from what was asked). */
  cwd: string;
  buildCommand?: string;
  localDir?: string;
  /** Human-readable summary of what was (or wasn't) found. */
  note: string;
}

/**
 * Auto-detect for one target. Walks up from `cwdRel` to the nearest package.json (never above
 * the workspace root), so picking an output folder like apps/web/out by mistake still resolves to apps/web.
 */
export function detectProject(workspaceRoot: string, cwdRel: string): DetectResult {
  let rel = cwdRel.replace(/^\.\/?/, "").replace(/\/+$/, "");
  while (!fs.existsSync(path.join(workspaceRoot, rel, "package.json"))) {
    if (!rel) {
      return { cwd: cwdRel, note: `No package.json found in '${cwdRel || "."}' or its parent folders. Set Working Directory to the folder that has package.json.` };
    }
    rel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  }
  const abs = path.join(workspaceRoot, rel);
  const notes: string[] = [];
  if (rel !== cwdRel) notes.push(`Working Directory set to '${rel || "."}' (where package.json is).`);

  const buildCommand = detectBuildCommand(abs);
  if (!buildCommand) notes.push("No \"build\" script in package.json.");

  const pkg = readPackageJson(abs);
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  let outDir: string | undefined;
  if (deps.next) {
    const next = detectNextOutput(abs);
    outDir = next.dir;
    if (next.note) notes.push(next.note);
  } else {
    outDir = detectOutputDir(abs);
  }
  const localDir = outDir ? (rel ? `${rel}/${outDir}` : outDir) : undefined;
  if (!outDir && !deps.next) notes.push("Couldn't tell the output folder; pick it manually.");

  // Reported, not auto-added: blank build env vars override .env.production, and
  // runtime-only secrets (DB URLs etc.) would block every deploy until filled in.
  const envKeys = detectEnvKeys(abs);
  if (envKeys.length) notes.push(`${envKeys.length} key(s) in .env.example; add them under Advanced only if the build needs them.`);

  const found = [buildCommand && `build '${buildCommand}'`, localDir && `output '${localDir}'`].filter(Boolean).join(", ");
  return { cwd: rel, buildCommand, localDir, note: [found ? `Detected ${found}.` : "", ...notes].filter(Boolean).join(" ") };
}
