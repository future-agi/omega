/**
 * The directory of a memory file that no record store registers as its root: consolidation receipts and rollback results, temporal decisions, a FAISS
 * sidecar, a media vault, an embedded graph database. Each object that keeps such a file holds one of these from its construction on. The directory is
 * resolved once and its identity is pinned (`StoreDirectoryPin`), so every later read, write and removal reaches that directory or is refused
 * (`StoreFileRefusedError`): a directory that another one replaced is not read as this object's own, and nothing is written into it.
 *
 * Each object has its own pin, so one opened after a replacement uses the directory that is there then. The pins hold at most `HELD_PIN_DESCRIPTORS`
 * directories open together, with the folders of `RememberedFolders`; a pin past that is told apart as `StoreDirectoryPin.release` says,
 * and on a FUSE mount, which may change directory numbers, it is pinned anew at its next use.
 */
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { realDirectorySync } from "./memory-file-durability.js";
import {
  appendStoreFile,
  heldDirectoryExistsSync,
  HeldStoreDirectory,
  pinnedWriteOptions,
  StoreDirectoryPin,
  StoreFileRefusedError,
} from "./store-file-write.js";

/** The pins that may hold a directory descriptor, least recently used first. */
const HELD_PINS = new Set<StoreDirectoryPin>();
const HELD_PIN_DESCRIPTORS = 64;

/** The folders remembered beside the pins (`RememberedFolders`), least recently used first. */
const HELD_FOLDERS = new Set<RememberedFolder>();

/** Close the oldest directories past the bound: folders first, as long as the one used last keeps its place, because a pin has to last and a folder does not. */
function keepBound(): void {
  while (HELD_PINS.size + HELD_FOLDERS.size > HELD_PIN_DESCRIPTORS) {
    if (HELD_FOLDERS.size > 1 || HELD_PINS.size === 0) {
      (HELD_FOLDERS.values().next().value as RememberedFolder).forget();
      continue;
    }
    const oldest = HELD_PINS.values().next().value as StoreDirectoryPin;
    HELD_PINS.delete(oldest);
    oldest.release(true);
  }
}

/** Mark `pin` as the most recently used one and keep the bound. Returns `pin`. */
function usePin(pin: StoreDirectoryPin): StoreDirectoryPin {
  HELD_PINS.delete(pin);
  HELD_PINS.add(pin);
  keepBound();
  return pin;
}

interface RememberedFolder {
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  readonly forget: () => void;
}

/**
 * The folders in its directory an object has used, by key, each held open: a file system may give a folder nobody holds another number (a network mount,
 * some overlays), or its number to a new folder. A folder is forgotten with its descriptor, so its next use is a first one again and no folder is refused
 * for its number alone. The descriptor only keeps the number; an operation holds its folder itself.
 */
export class RememberedFolders {
  private readonly folders = new Map<string, RememberedFolder>();

  /** Whether the folder remembered for `key` still exists, wherever it is now; false when none is. One that was removed is forgotten. */
  existsSync(key: string): boolean {
    const folder = this.folders.get(key);
    if (folder === undefined) return false;
    const exists = heldDirectoryExistsSync(folder.fd);
    if (!exists) folder.forget();
    return exists;
  }

  /**
   * Whether `held` is the folder remembered for `key`; false when none is. Throws `StoreFileRefusedError` when it is another one and the one remembered
   * still exists. Where that one was removed, a folder made again in its place, or restored, is a new one.
   */
  knows(key: string, held: HeldStoreDirectory): boolean {
    if (!this.existsSync(key)) return false;
    const folder = this.folders.get(key) as RememberedFolder;
    held.refuseOtherThan(folder);
    HELD_FOLDERS.delete(folder);
    HELD_FOLDERS.add(folder);
    return true;
  }

  /** Remember the folder `held` for `key`. One that cannot be opened (it may not be listed) is not remembered. */
  remember(key: string, held: HeldStoreDirectory): void {
    this.forget(key);
    let fd: number;
    try {
      fd = openSync(held.entry("."), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    } catch {
      return;
    }
    const { dev, ino } = fstatSync(fd);
    const folder: RememberedFolder = {
      fd,
      dev,
      ino,
      forget: () => {
        HELD_FOLDERS.delete(folder);
        if (this.folders.get(key) === folder) this.folders.delete(key);
        closeSync(fd);
      },
    };
    if (dev !== held.identity.dev || ino !== held.identity.ino) {
      closeSync(fd); // by path: another folder is there by now
      return;
    }
    this.folders.set(key, folder);
    HELD_FOLDERS.add(folder);
    keepBound();
  }

  /** Forget the folder of `key`: its owner has just made a new one. */
  forget(key: string): void {
    this.folders.get(key)?.forget();
  }
}

/** A directory resolved and pinned at construction. A directory that does not exist yet is pinned at its first use. Construction never throws for a file system reason. */
export class PinnedStoreDirectory {
  /** The real path of the directory: the one place where a link to it is followed. */
  readonly directory: string;
  private pin: StoreDirectoryPin | undefined;

  constructor(directory: string) {
    let real = path.resolve(directory);
    let pin: StoreDirectoryPin | undefined;
    try {
      real = realDirectorySync(real);
      pin = new StoreDirectoryPin(real);
    } catch {
      /* a directory that cannot be read here fails at the first use */
    }
    this.directory = real;
    this.pin = pin;
    if (pin !== undefined) usePin(pin).holdSync();
  }

  /** Hold the directory for one operation; throws `StoreFileRefusedError` when the path names another one now. The caller closes it. */
  hold(operation: "read" | "write"): HeldStoreDirectory {
    try {
      return HeldStoreDirectory.openSync(
        this.directory,
        this.pin === undefined ? null : usePin(this.pin),
      );
    } catch (error) {
      if (operation === "read" && error instanceof StoreFileRefusedError)
        throw new StoreFileRefusedError(error.reason, "read");
      throw error;
    }
  }

  /** Whether the pinned directory still exists, wherever it is now; false also when that is not known. */
  existsSync(): boolean {
    return this.pin?.existsSync() ?? false;
  }

  /** Pin the directory at the path now: for an owner that has just made it again, because the pinned one was gone. */
  renewSync(): void {
    const last = this.pin;
    this.pin = new StoreDirectoryPin(this.directory);
    if (last !== undefined) {
      HELD_PINS.delete(last);
      last.release();
    }
    usePin(this.pin).holdSync();
  }

  /** Append `text` to `file`, a file of this directory; refused in any other one. A link at the name or the directory is refused too. */
  append(file: string, text: string): Promise<void> {
    return appendStoreFile(file, text, {
      mode: 0o600,
      sync: false,
      pin: this.pin === undefined ? undefined : usePin(this.pin),
    });
  }

  /** Throw `StoreFileRefusedError` when the path names another directory now, or none: for a library that opens its files by path. */
  refuseMovedSync(): void {
    if (this.pin !== undefined && !usePin(this.pin).isCurrentSync())
      throw new StoreFileRefusedError("outside_store_root");
  }

  /** The options with which `writeFileExclusively` keeps to this directory. */
  writeOptions(): { readonly pinnedRoot?: boolean } {
    const pin = this.pin;
    return pin === undefined ? {} : pinnedWriteOptions(() => usePin(pin));
  }
}

/** One file in a {@link PinnedStoreDirectory}. */
export class PinnedStoreFile {
  /** The file's path in the resolved directory. A link at the name itself is not resolved. */
  readonly path: string;
  readonly name: string;
  readonly directory: PinnedStoreDirectory;

  constructor(filePath: string) {
    const absolute = path.resolve(filePath);
    this.name = path.basename(absolute);
    this.directory = new PinnedStoreDirectory(path.dirname(absolute));
    this.path = path.join(this.directory.directory, this.name);
  }

  /** The file's text. A missing file, or a missing directory, keeps its `ENOENT` error. */
  async readText(): Promise<string> {
    const held = this.directory.hold("read");
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(held.entry(this.name), "r");
    } catch (error) {
      held.closeSync();
      throw held.namedByPath(error);
    }
    try {
      try {
        held.refuseMovedReadSync();
      } finally {
        held.closeSync();
      }
      // A null-prototype options object: Node reads `signal` from it, and an inherited one must not abort the read.
      const options = Object.assign(Object.create(null) as { encoding: "utf8" }, {
        encoding: "utf8" as const,
      });
      return await readFile(handle, Object.freeze(options));
    } finally {
      await handle.close();
    }
  }
}
