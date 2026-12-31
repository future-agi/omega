// Watching a project for changes: one concern. A recursive `fs.watch` on the project directory (Node 22.13+
// on every platform) collects changed files, ignores what is not the project's own code (dependencies, VCS
// data, Studio's own store and key files, build output, editor scratch files), and after a quiet period
// hands the batch over once. Changes that arrive while a batch is being handled wait for the next one, except those of code
// and settings: the code that loads may hang, and only the repaired file ends that. Given `since`
// (when the worker began loading the project), a file last changed before it is no change: the file system may still
// report, after the watch began, files written just before omega dev started (a fresh copy or checkout), and the
// worker already loaded them as they are. The file that this process's own output goes to (`omega dev > studio.txt`,
// `nohup omega dev &`) is no change either: each reload prints a line, and that line would start the next reload.
//
// On Linux each folder has a watch of its own (folder-watch.ts), and the folders that are left out have none. The build
// output is left out, except the folders that lead to an entry (`"module": "./dist/agent.js"`): that build is what runs.

import { existsSync, fstatSync, realpathSync, statSync, watch } from "node:fs";
import path from "node:path";
import { readProjectJson } from "../project/project-text.js";
import { mayBeRunData } from "../worker/run-data.js";
import { watchFolders } from "./folder-watch.js";

export const DEFAULT_WATCH_DEBOUNCE_MS = 200;
/** A file system that keeps whole seconds (FAT: 2 s, HFS+: 1 s) rounds a time down by up to this much. */
const COARSE_STAMP_MS = 2_000;

/** Directory names never watched, anywhere in the tree. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules", ".git", ".hg", ".svn", ".omega", "dist", "build", "coverage", ".turbo", ".next", ".cache", ".vite", "out",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"
]);
/** Build output: the names above under which an entry may lie, and is then watched. */
const BUILD_DIRECTORIES = new Set(["dist", "build", "out"]);
/** Where a project says which files its entries are. */
const ENTRY_LISTS = new Set(["omega.studio.json", "langgraph.json"]);
/** What omega dev says on the terminal when the system gives no more watches. */
export const WATCH_LIMIT_LINE = "The system watches no more files for Studio (on Linux: fs.inotify.max_user_watches), so Studio looks for saved files itself, about once a second. " +
  "Raise the limit to have saves loaded at once: sudo sysctl fs.inotify.max_user_watches=524288";
/** Editor, tool and OS scratch files (`sed -i` writes `.!<pid>!<name>` beside the file it edits), logs, and what `nohup` writes. */
const IGNORED_FILE = /(^\.#|^#.*#$|~$|\.swp$|\.swx$|\.tmp$|\.DS_Store$|^\.~lock|\.log$|^nohup\.out$|^\.![0-9]+!|^\.[^.]+\.sw[a-p]$|\.crswap$)/;

export interface StudioWatchOptions {
  readonly root: string;
  readonly onChange: (files: readonly string[]) => void | Promise<void>;
  readonly debounceMs?: number;
  /** Extra paths (relative to root) to ignore. */
  readonly ignore?: (relative: string) => boolean;
  /**
   * Files of Studio's own that may live inside the project (a `--store` path, a `--token-file`): changes to
   * them, and to a store's SQLite sidecars (`-journal`, `-wal`, `-shm`), never reload. Absolute or relative
   * to the current directory; undefined items are skipped.
   */
  readonly ignoredFiles?: readonly (string | undefined)[];
  /**
   * When the worker began loading the project (epoch ms): a file whose content and inode were last changed before it
   * (its mtime and ctime) was loaded as it is, and its event is no change. A file that is gone is always a change.
   */
  readonly since?: number;
  /** Watch each folder by itself (default: on Linux, whose recursive watch loses a replaced file and takes a watch for each file). */
  readonly byFolder?: boolean;
  /** Told once when the system gives no more watches; the saves are then looked for (default: a line on the terminal). */
  readonly onLimit?: (line: string) => void;
}

export interface StudioProjectWatcher {
  close(): void;
}

/**
 * True for a path (relative to the project, `/`-separated) a change to which does not reload anything. `entryFolders`: the
 * folders that lead to an entry, which are watched whatever their name.
 */
export function isIgnoredProjectPath(relative: string, entryFolders: ReadonlySet<string> = new Set()): boolean {
  const parts = relative.split(/[\\/]/).filter((part) => part !== "");
  if (parts.length === 0) return true;
  return isLeftOutFolder(parts.join("/"), entryFolders) || IGNORED_FILE.test(parts.at(-1)!);
}

function isLeftOutFolder(relative: string, entryFolders: ReadonlySet<string>): boolean {
  const parts = relative.split("/");
  return parts.some((part, index) => IGNORED_DIRECTORIES.has(part) && !entryFolders.has(parts.slice(0, index + 1).join("/")));
}

/** The modules that the project names as entries, relative to it: in its manifest, and the graphs of a langgraph.json. */
function entryModules(root: string): string[] {
  const read = (name: string): Record<string, unknown> => {
    const file = path.join(root, name);
    return existsSync(file) ? (readProjectJson(file) as Record<string, unknown> | null) ?? {} : {};
  };
  const { entries } = read("omega.studio.json"), { graphs } = read("langgraph.json");
  const modules = (Array.isArray(entries) ? entries : []).map((entry: { module?: unknown } | null) => entry?.module);
  const graphFiles = Object.values((graphs ?? {}) as Record<string, unknown>)
    .map((graph) => typeof graph === "string" ? graph : (graph as { path?: unknown } | null)?.path).map((graph) => typeof graph === "string" ? graph.replace(/:[^:/\\]*$/, "") : graph);
  return [...modules, ...graphFiles].filter((file): file is string => typeof file === "string");
}

/** The build folders (relative to `root`) that an entry of the project lies in; undefined while its settings cannot be read. */
function entryFoldersOf(root: string): ReadonlySet<string> | undefined {
  const folders = new Set<string>();
  try {
    for (const module of entryModules(root)) {
      const parts = path.relative(root, path.dirname(path.resolve(root, module))).split(path.sep);
      if (parts.some((part) => IGNORED_DIRECTORIES.has(part) && !BUILD_DIRECTORIES.has(part))) continue;
      parts.forEach((part, index) => { if (BUILD_DIRECTORIES.has(part)) folders.add(parts.slice(0, index + 1).join("/")); });
    }
    return folders;
  } catch { return undefined; }
}

/**
 * Whether a file with these times (undefined: gone) changed at or after `since`. Times in whole seconds may be rounded
 * down, so they count as a change unless they are older by more than a coarse file system's rounding.
 */
export function changedSince(stats: { readonly mtimeMs: number; readonly ctimeMs: number } | undefined, since: number): boolean {
  if (stats === undefined) return true;
  const coarse = stats.mtimeMs % 1000 === 0 && stats.ctimeMs % 1000 === 0;
  return Math.max(stats.mtimeMs, stats.ctimeMs) >= since - (coarse ? COARSE_STAMP_MS : 0);
}

export function statsOf(file: string): { mtimeMs: number; ctimeMs: number } | undefined {
  try { return statSync(file); } catch { return undefined; }
}

/**
 * A test for paths (relative to `root`) that are the file one of `descriptors` writes to: this process's standard output
 * and error. The file is known by its device and inode, so by any name and through any link.
 */
export function ownOutputFiles(root: string, descriptors: readonly number[] = [1, 2]): (relative: string) => boolean {
  const outputs = new Set<string>();
  for (const descriptor of descriptors) {
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      if (stats.isFile()) outputs.add(`${stats.dev}:${stats.ino}`);
    } catch { /* closed: nothing is written there */ }
  }
  return (relative) => {
    if (outputs.size === 0) return false;
    try {
      const stats = statSync(path.join(root, relative), { bigint: true });
      return outputs.has(`${stats.dev}:${stats.ino}`);
    } catch { return false; }
  };
}

/** SQLite writes these beside a database file while it is open. */
const SQLITE_SIDECARS = ["", "-journal", "-wal", "-shm"];

/**
 * A test for paths (relative to `root`, `/`-separated) that are one of `files` or a SQLite sidecar of one.
 * Paths are compared as given and with symlinks resolved (a temp directory may be reached through either).
 */
export function studioOwnFiles(root: string, files: readonly (string | undefined)[]): (relative: string) => boolean {
  const roots = variants(root);
  const own = new Set<string>();
  for (const file of files) {
    if (file === undefined) continue;
    for (const base of roots) {
      for (const absolute of variants(file)) {
        const relative = path.relative(base, absolute);
        if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue;
        for (const suffix of SQLITE_SIDECARS) own.add(`${relative.split(path.sep).join("/")}${suffix}`);
      }
    }
  }
  return (relative) => own.has(relative);
}

/** A path as given (made absolute) and with its directory's symlinks resolved, when that directory exists. */
function variants(file: string): string[] {
  const absolute = path.resolve(file);
  try { return [...new Set([absolute, path.join(realpathSync(path.dirname(absolute)), path.basename(absolute))])]; }
  catch { return [absolute]; }
}

export function watchStudioProject(options: StudioWatchOptions): StudioProjectWatcher {
  const debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
  const isOwn = studioOwnFiles(options.root, options.ignoredFiles ?? []);
  const isOutput = ownOutputFiles(options.root);
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handling = 0;
  let closed = false;
  const flush = () => {
    timer = undefined;
    if (closed || pending.size === 0) return;
    const files = [...pending].filter((file) => handling === 0 || !mayBeRunData(file, [])).sort();
    for (const file of files) pending.delete(file);
    if (pending.size > 0) schedule();
    if (files.length === 0) return;
    handling += 1;
    void Promise.resolve().then(() => options.onChange(files)).catch(() => undefined).finally(() => { handling -= 1; });
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    timer.unref();
  };
  let entryFolders = entryFoldersOf(options.root) ?? new Set<string>();
  const heard = (filename: string) => {
    if (closed) return;
    const relative = filename.split(path.sep).join("/");
    if (isIgnoredProjectPath(relative, entryFolders) || isOwn(relative) || options.ignore?.(relative) === true || isOutput(relative)) return;
    if (options.since !== undefined && !changedSince(statsOf(path.join(options.root, filename)), options.since)) return;
    if (ENTRY_LISTS.has(relative)) {
      entryFolders = entryFoldersOf(options.root) ?? entryFolders;
      watcher.refresh?.();
    }
    pending.add(relative);
    schedule();
  };
  const open = (): { refresh?(): void; close(): void } => {
    if (options.byFolder ?? process.platform === "linux") {
      const onLimit = options.onLimit ?? ((line: string) => { process.stderr.write(`${line}\n`); });
      return watchFolders({ root: options.root, leaveOut: (folder) => isLeftOutFolder(folder, entryFolders), onEvent: heard, onLimit: () => onLimit(WATCH_LIMIT_LINE) });
    }
    const opened = watch(options.root, { recursive: true, persistent: false }, (_event, filename) => { if (filename !== null) heard(String(filename)); });
    opened.on("error", () => undefined);
    return { close: () => opened.close() };
  };
  const watcher = open();
  return {
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      watcher.close();
    }
  };
}
