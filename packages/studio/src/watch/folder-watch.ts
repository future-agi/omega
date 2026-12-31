// Watching a tree of folders on Linux: one concern. Node's recursive `fs.watch` takes one of the system's watches for every
// file, `node_modules` and a Python environment included, and loses a file that is replaced (it follows the inode). Here each
// folder has one watch, which reports the files in it by name, and a folder that is left out has none. Where the system
// gives no more watches (`fs.inotify.max_user_watches`), the folders that got none are looked at again and again instead.

import { type Dirent, type FSWatcher, lstatSync, readdirSync, statSync, watch } from "node:fs";
import path from "node:path";

/** How often the folders without a watch are looked at; less often where that takes long. */
const LOOK_EVERY_MS = 1_000;
const LOOK_SHARE = 20;
/** No more watches, no more watching processes, no more open files. */
const LIMIT_CODES: ReadonlySet<string | undefined> = new Set(["ENOSPC", "EMFILE", "ENFILE"]);

export interface FolderWatchOptions {
  readonly root: string;
  /** Whether a folder (relative to the root, `/`-separated) is left out, with all that is in it. */
  readonly leaveOut: (folder: string) => boolean;
  /** A file (relative to the root) came, changed or went, or a folder came or went. */
  readonly onEvent: (file: string) => void;
  /** Once, when the system gives no more watches. */
  readonly onLimit: () => void;
}

export interface FolderWatch {
  /** Looks for folders that were left out before and are not now. */
  refresh(): void;
  close(): void;
}

const codeOf = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

export function watchFolders(options: FolderWatchOptions): FolderWatch {
  /** The watch of each folder, and of each link's target, by its path from the root ("": the root). */
  const watches = new Map<string, FSWatcher>();
  /** The folders without a watch: each file in them with its state when it was last looked at. */
  const looked = new Map<string, Map<string, string>>();
  let limited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const absolute = (relative: string) => path.join(options.root, relative);
  const inside = (folder: string, name: string) => (folder === "" ? name : `${folder}/${name}`);
  const kindOf = (relative: string): "folder" | "file" | undefined => {
    try {
      return statSync(absolute(relative)).isDirectory() ? "folder" : "file";
    } catch {
      return undefined;
    }
  };
  /**
   * Name and state of each file in a folder. The folders in it are opened. A link is a file here: a folder behind it is not
   * gone into (it may lead back up), but its target has a watch of its own, since the folder's watch does not see its writes.
   */
  const filesOf = (relative: string, isNew: boolean): Map<string, string> => {
    const files = new Map<string, string>();
    let found: Dirent[] = [];
    try {
      found = readdirSync(absolute(relative), { withFileTypes: true });
    } catch {
      /* gone */
    }
    for (const item of found) {
      const child = inside(relative, item.name);
      if (item.isDirectory()) {
        if (!options.leaveOut(child)) add(child, isNew);
        continue;
      }
      if (item.isSymbolicLink() && !options.leaveOut(child)) addLink(child);
      try {
        const stats = statSync(absolute(child));
        files.set(item.name, `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`);
      } catch {
        /* gone */
      }
    }
    return files;
  };

  const drop = (folder: string) => {
    const within = (at: string) => at === folder || at.startsWith(`${folder}/`);
    for (const [at, watcher] of watches) {
      if (!within(at)) continue;
      watches.delete(at);
      watcher.close();
    }
    for (const at of [...looked.keys()]) if (within(at)) looked.delete(at);
  };

  const isLink = (relative: string): boolean => {
    try {
      return lstatSync(absolute(relative)).isSymbolicLink();
    } catch {
      return false;
    }
  };

  /** Opens one watch; false when the system gives none. */
  const open = (at: string, heard: (name: string, event: string) => void): boolean => {
    try {
      const watcher = watch(absolute(at), { persistent: false }, (event, name) => {
        if (!closed && name !== null && watches.get(at) === watcher) heard(String(name), event);
      });
      watcher.on("error", () => undefined);
      watches.set(at, watcher);
      return true;
    } catch (error) {
      // A folder that went meanwhile, or that this user may not read, holds nothing to watch.
      if (!LIMIT_CODES.has(codeOf(error))) return true;
      if (!limited) options.onLimit();
      limited = true;
      return false;
    }
  };

  /** `isNew`: the folder came while the root was watched, so what is in it is reported. */
  const add = (folder: string, isNew: boolean) => {
    if (watches.has(folder) || looked.has(folder)) return;
    const watched = open(folder, (name, event) => heardIn(folder, name, event));
    if (!watched) {
      looked.set(folder, new Map());
      lookLater();
    }
    const files = filesOf(folder, isNew);
    if (isNew) for (const name of files.keys()) options.onEvent(inside(folder, name));
    if (!watched) looked.set(folder, files);
  };

  const addLink = (link: string) => {
    if (watches.has(link)) return;
    open(link, (name) => options.onEvent(kindOf(link) === "folder" ? inside(link, name) : link));
  };

  const heardIn = (folder: string, name: string, event: string) => {
    const file = inside(folder, name);
    const kind = kindOf(file);
    // A folder that went reports itself, under its own name; the folder it was in names it as well. A file that went just
    // before it is told late, when the folder is gone too.
    if (kind === undefined && kindOf(folder) === undefined) {
      if (name !== path.basename(folder)) options.onEvent(file);
      else if (folder !== "") drop(folder);
      return;
    }
    if (event !== "rename") {
      if (kind !== "folder") options.onEvent(file);
      return;
    }
    // It came or went, or another one took its place: a watch that was here follows the one before.
    drop(file);
    options.onEvent(file);
    if (isLink(file)) addLink(file);
    else if (kind === "folder" && !options.leaveOut(file)) add(file, true);
  };

  const look = () => {
    timer = undefined;
    const from = Date.now();
    for (const [folder, before] of [...looked]) {
      if (looked.get(folder) !== before) continue;
      const now = filesOf(folder, true);
      looked.set(folder, now);
      for (const name of new Set([...before.keys(), ...now.keys()]))
        if (before.get(name) !== now.get(name)) options.onEvent(inside(folder, name));
      if (now.size === 0 && folder !== "" && kindOf(folder) === undefined) drop(folder);
    }
    lookLater(Date.now() - from);
  };
  const lookLater = (took = 0) => {
    if (closed || timer !== undefined || looked.size === 0) return;
    timer = setTimeout(look, Math.max(LOOK_EVERY_MS, took * LOOK_SHARE));
    timer.unref();
  };

  add("", false);
  return {
    refresh: () => {
      for (const folder of [...watches.keys(), ...looked.keys()]) filesOf(folder, false);
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      for (const watcher of watches.values()) watcher.close();
      watches.clear();
      looked.clear();
    },
  };
}
