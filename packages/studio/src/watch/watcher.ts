// Watching a project for changes: one concern. A recursive `fs.watch` on the project directory (Node 22.13+
// on every platform) collects changed files, ignores what is not the project's own code (dependencies, VCS
// data, Studio's own store and key files, build output, editor scratch files), and after a quiet period
// hands the batch over once. Changes that arrive while a batch is being handled wait for the next one. Given `since`
// (when the worker began loading the project), a file last changed before it is no change: the file system may still
// report, after the watch began, files written just before omega dev started (a fresh copy or checkout), and the
// worker already loaded them as they are.
//
// On Linux, Node's recursive watch follows each file it found, by its inode: a save that replaces the file (written
// beside it, then renamed over it, as Studio's code editor and many editors save) is seen once, and the file is then
// lost to it, so a second save, or any later write, starts nothing (probed on Node 22.23: one batch for four renames
// and a plain write). So on Linux the watch is opened again after each change it reports, and finds the file anew. The
// new watch is opened before the old one is closed, and the old one stays open while the new one finds the project's
// files (REARM_OVERLAP_MS), so there is no moment when nothing watches: a change made while the watch is opened again is
// reported by one of them (twice is one change: the batch is a set).

import { realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { studioLinkedPackages } from "../project/workspace-root.js";

export const DEFAULT_WATCH_DEBOUNCE_MS = 200;
/** How long after a change's last event the Linux watch is opened again (watchStudioProject). */
export const REARM_AFTER_MS = 50;
/** How long the old watch stays open beside the one opened again. */
export const REARM_OVERLAP_MS = 1_000;
/** A file system that keeps whole seconds (FAT: 2 s, HFS+: 1 s) rounds a time down by up to this much. */
const COARSE_STAMP_MS = 2_000;

/** Directory names never watched, anywhere in the tree. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules", ".git", ".hg", ".svn", ".omega", "dist", "build", "coverage", ".turbo", ".next", ".cache", ".vite", "out"
]);
/** Editor, tool and OS scratch files (`sed -i` writes `.!<pid>!<name>` beside the file it edits). */
const IGNORED_FILE = /(^\.#|^#.*#$|~$|\.swp$|\.swx$|\.tmp$|\.DS_Store$|^\.~lock|\.log$|^\.![0-9]+!|^\.[^.]+\.sw[a-p]$|\.crswap$)/;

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
  /** Open the watch again after each change it reports (default: on Linux only, where a replaced file is lost to it). */
  readonly rearm?: boolean;
}

export interface StudioProjectWatcher {
  close(): void;
}

/** True for a path (relative to the project, `/`-separated) a change to which does not reload anything. */
export function isIgnoredProjectPath(relative: string): boolean {
  const parts = relative.split(/[\\/]/).filter((part) => part !== "");
  if (parts.length === 0) return true;
  if (parts.slice(0, -1).some((part) => IGNORED_DIRECTORIES.has(part))) return true;
  const name = parts.at(-1)!;
  return IGNORED_DIRECTORIES.has(name) || IGNORED_FILE.test(name);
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

function statsOf(file: string): { mtimeMs: number; ctimeMs: number } | undefined {
  try { return statSync(file); } catch { return undefined; }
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

/** Watches the project, and with it the packages of its workspace that it uses. */
export function watchStudioProject(options: StudioWatchOptions): StudioProjectWatcher {
  return watchFolder(options, linkedPackages(options.root));
}

function linkedPackages(root: string): readonly string[] {
  try { return studioLinkedPackages(canonical(root)); } catch { return []; }
}

function canonical(folder: string): string {
  try { return realpathSync.native(folder); } catch { return folder; }
}

function watchFolder(options: StudioWatchOptions, packages: readonly string[]): StudioProjectWatcher {
  const debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
  const isOwn = studioOwnFiles(options.root, options.ignoredFiles ?? []);
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handling: Promise<void> | undefined;
  let closed = false;
  const flush = () => {
    timer = undefined;
    if (closed || pending.size === 0) return;
    if (handling !== undefined) { schedule(); return; }
    const files = [...pending].sort();
    pending.clear();
    handling = Promise.resolve().then(() => options.onChange(files)).catch(() => undefined).finally(() => { handling = undefined; });
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    timer.unref();
  };
  const rearm = options.rearm ?? process.platform === "linux";
  const open = (): FSWatcher => {
    const opened = watch(options.root, { recursive: true, persistent: false }, (_event, filename) => {
      if (closed || filename === null) return;
      const relative = String(filename).split(path.sep).join("/");
      if (isIgnoredProjectPath(relative) || isOwn(relative) || options.ignore?.(relative) === true) return;
      if (options.since !== undefined && !changedSince(statsOf(path.join(options.root, String(filename))), options.since)) return;
      pending.add(relative);
      schedule();
      if (rearm) armAgain();
    });
    opened.on("error", () => undefined);
    return opened;
  };
  let watcher = open();
  const project = canonical(options.root); // The packages are real paths, so their files are named from the project's own.
  const linked = packages.map((folder) => {
    const fromProject = (file: string): string => path.relative(project, path.join(folder, file)).split(path.sep).join("/");
    return watchFolder({
      root: folder, debounceMs: 0, rearm, ignore: (file) => options.ignore?.(fromProject(file)) === true,
      ...(options.since === undefined ? {} : { since: options.since }),
      ...(options.ignoredFiles === undefined ? {} : { ignoredFiles: options.ignoredFiles }),
      onChange: (files) => {
        for (const file of files) pending.add(fromProject(file));
        schedule();
      }
    }, []);
  });
  /** Watches opened again over, each closed once the one after it has had REARM_OVERLAP_MS to find the files. */
  const retiring = new Map<FSWatcher, ReturnType<typeof setTimeout>>();
  // Opened again once the burst of events for this change is over (a rename reports several at once): the new watch
  // first, then the old one closed after the overlap, so the project is never unwatched.
  let rearmTimer: ReturnType<typeof setTimeout> | undefined;
  const armAgain = () => {
    if (rearmTimer !== undefined) clearTimeout(rearmTimer);
    rearmTimer = setTimeout(() => {
      rearmTimer = undefined;
      if (closed) return;
      const previous = watcher;
      watcher = open();
      const retire = setTimeout(() => { retiring.delete(previous); previous.close(); }, REARM_OVERLAP_MS);
      retire.unref();
      retiring.set(previous, retire);
    }, REARM_AFTER_MS);
    rearmTimer.unref();
  };
  return {
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (rearmTimer !== undefined) clearTimeout(rearmTimer);
      for (const [old, retire] of retiring) { clearTimeout(retire); old.close(); }
      retiring.clear();
      watcher.close();
      for (const other of linked) other.close();
    }
  };
}
