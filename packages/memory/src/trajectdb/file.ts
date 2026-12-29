/**
 * One memory in TrajectDB files, shared by any number of processes on one machine.
 *
 * A memory is a set of rows, each an id and a text. All of them are held in memory. On disk they are a folder,
 * `<name>.tedge/`, with numbered files:
 *
 *  - a FULL file is a database of TrajectDB's edge engine with every row there is;
 *  - a CHANGE file has the rows of one save, as JSON.
 *
 * To open the memory is to take the full file with the highest number and the change files after it. TrajectDB keeps the
 * old text of a row that is replaced, and has no delete; so every full file is built from the rows alone.
 *
 * NUMBERS. A file is written under a temporary name, forced to disk, and then given the next number with a hard link,
 * which fails when the number is taken. No file is ever changed or replaced. The lock of `memory-file-lock.ts` keeps the
 * writers in turn, but nothing depends on it: a process that was stopped and lost the lock finds its number taken, or a
 * newer full file, and looks again. A process that is killed leaves the state before its save or the one after it.
 *
 * ANOTHER FOLDER IN ITS PLACE. Somebody can move the folder away or put a backup there while a process has the memory
 * open. The new files have the same numbers, but no two files have the same random `iv`. So a process keeps the `iv` of
 * its last file, and when the file with that number has another one, it reads everything again. The key file can be another
 * one too, so a process looks for it at each full file that it reads, and before it writes the first file of a memory.
 *
 * ENCRYPTION. Each file is sealed with AES-256-GCM and the memory's key: the one configured, or
 * `OMEGA_MEMORY_FILE_KEY`, or the file `<name>.tedge.key`, as for a `FileMemoryStore`. The folder has mode 0700, a file 0600.
 *
 * REMOVING A TEXT. {@link TrajectDbFile.erase} writes a new full file and removes every other one, also those that a
 * stopped or killed process left, before it returns.
 *
 * DAMAGE. A change file that cannot be read is passed over, a warning names its number, and the next save writes a new
 * full file and keeps the damaged one as `damaged-<number>`. When the full file cannot be read, nothing is.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { constants, closeSync, openSync, readdirSync, readSync } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { syncDirectory } from "../memory-file-durability.js";
import { writeFileExclusively } from "../memory-file-lock.js";
import { PinnedStoreFile } from "../pinned-store-file.js";
import { STORE_READ_NOFOLLOW_FLAGS } from "../store-file-read.js";
import { HeldStoreDirectory, StoreFileRefusedError } from "../store-file-write.js";
import {
  type FileMemoryEncryptionKeySource,
  MEMORY_FILE_KEY_ENV,
  MemoryFileCipher,
  MemoryFileKeyError,
} from "../stores/memory-file-encryption.js";
import { onceFileIsFree } from "../windows-open-file.js";
import { TrajectDbUnavailableError, withTrajectDbEngine } from "./engine.js";
import type { SealedFile, TrajectDbRow } from "./engine-worker.js";

/** What the rows of one memory may take. The engine itself ends at 256 MB; this keeps a memory within what can be read back. */
const LIVING_LIMIT_BYTES = 128 * 1024 * 1024;
/** From here on a warning says that the memory is nearly full. */
const NEARLY_FULL_BYTES = 0.8 * LIVING_LIMIT_BYTES;
/** A new full file is written when the files would take more than this and more than twice what the rows take ... */
const FILES_LIMIT_BYTES = 4 * 1024 * 1024;
/** ... or when there would be more change files than this. */
const CHANGE_LIMIT = 1000;
/** ... or when one save is larger than this: a change file is read and written in one go, which holds up this process. */
const CHANGE_FILE_LIMIT_BYTES = 2 * 1024 * 1024;
/** To read a full file takes up to nine times its size in memory for a moment, measured with 45 and 90 MB on Linux x64. */
const MEMORY_PER_FILE_BYTE = 9;
/** Rows are given to the engine in parts of about this size, and long work is done in slices of this time. */
const PART_BYTES = 256 * 1024;
const SLICE_MS = 10;
/** How long this process leaves the lock alone after it wrote a full file: see {@link oneAfterTheOther}. */
const PAUSE_MS = 60;

const KINDS = { full: "OMTEDGE1FULL", change: "OMTEDGE1CHNG" } as const;
type Kind = keyof typeof KINDS;
const KIND_BYTES = KINDS.full.length;
const NUMBER_BYTES = 6;
const KEY_ID_BYTES = 8;
/** Kind, number and the id of the key: the part of a file that is not sealed. Changing it makes the file unreadable. */
const START_BYTES = KIND_BYTES + NUMBER_BYTES + KEY_ID_BYTES;
const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The start and the iv: no two files have the same, not even two with the same number. */
const HEAD_BYTES = START_BYTES + IV_BYTES;

const NUMBERED = /^\d{12}$/;
/** Omega's own names. Any other file in the folder is somebody's own, and stays. */
const TEMPORARY = /^\d+\.[0-9a-f]{16}\.tmp$/;
const DAMAGED = /^damaged-\d{12}$/;
const nameOf = (number: number): string => String(number).padStart(12, "0");

/** Why a save was refused. */
export type TrajectDbFileErrorCode =
  "TRAJECTDB_FILE_FULL" | "TRAJECTDB_SAVE_NOT_CERTAIN" | "TRAJECTDB_NO_HARD_LINKS";

export class TrajectDbFileError extends Error {
  constructor(
    message: string,
    readonly code: TrajectDbFileErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "TrajectDbFileError";
  }
}

/** Rows to save, or a function that makes them of the rows there are: see {@link TrajectDbFile.put}. */
export type RowsToSave = Iterable<TrajectDbRow> | ((saved: SavedRows) => Iterable<TrajectDbRow>);
/** The rows there are, each id with its text. */
export type SavedRows = ReadonlyMap<string, string>;

export class TrajectDbFile {
  /** The folder. A link in the path to it is followed once, here; a link in its own place is refused. */
  private readonly folder: PinnedStoreFile;
  /** Has the key that opened the last full file, or that wrote the first one. */
  private cipher: MemoryFileCipher;
  /** Set when the key comes from a file, which is looked for again: see {@link cipherNow}. */
  private readonly keyInFile: FileMemoryEncryptionKeySource | undefined;

  private saved = new Map<string, string>();
  /** What `saved` counts against {@link LIVING_LIMIT_BYTES}. */
  private bytes = 0;
  /** The number of the last file that is in `saved`, and of the full file before it. 0: there is no memory yet. */
  private last = 0;
  private full = 0;
  /** How the file `last` begins, to know it from a file of another memory with the same number. */
  private head: Buffer = Buffer.alloc(HEAD_BYTES);
  /** What the files from `full` to `last` take on disk. */
  private onDisk = 0;
  /** Numbers after `full` whose file is damaged or missing, and those a warning has named already. */
  private readonly damaged = new Set<number>();
  private readonly told = new Set<number>();

  /** What a warning has said about the size; said again when there was room in between. */
  private toldSize: "nearly full" | "full" | undefined;

  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(folderPath: string, key: FileMemoryEncryptionKeySource) {
    this.folder = new PinnedStoreFile(folderPath);
    this.cipher = new MemoryFileCipher(this.folder.path, key);
    const isInFile = key.keyFile !== undefined || (process.env[MEMORY_FILE_KEY_ENV] ?? "") === "";
    if (key.key === undefined && isInFile) this.keyInFile = key;
  }

  /** Open the memory in the folder `folderPath`. When there is none, it is empty, and the first save makes the folder. */
  static async open(
    folderPath: string,
    key: FileMemoryEncryptionKeySource = {},
  ): Promise<TrajectDbFile> {
    const file = new TrajectDbFile(folderPath, key);
    await file.refresh();
    return file;
  }

  /** The rows as the last call left them. Do not rely on their order: it can be another one when the files are read again. */
  get rows(): SavedRows {
    return this.saved;
  }

  /** Take in what other processes saved. */
  refresh(): Promise<void> {
    return this.turn(() => this.take());
  }

  /**
   * Save rows. A row replaces the one with the same id. All of them are on disk when this returns.
   *
   * A function is asked for the rows when it is this save's turn, with the rows there are then: no other save comes in
   * between. It is asked again when the save has to be tried again, so it only looks and answers.
   */
  put(rows: RowsToSave): Promise<void> {
    const put = rowsWhenAsked(rows);
    return this.turn(() => this.write(put));
  }

  /**
   * Remove rows, and save `rows` in the same step. When this returns, one file is left, with the rows there are now: no
   * removed one, no earlier text of a row, no temporary file and no damaged one. When a file cannot be removed, it throws.
   * A function answers with the ids, as in {@link put}.
   */
  erase(
    ids: Iterable<string> | ((saved: SavedRows) => Iterable<string>),
    rows: RowsToSave = [],
  ): Promise<void> {
    const put = rowsWhenAsked(rows);
    const given = typeof ids === "function" ? ids : [...ids];
    const remove = (saved: SavedRows) =>
      new Set(typeof given === "function" ? given(saved) : given);
    return this.turn(() => this.write(put, remove));
  }

  /**
   * Whether an erase has something to remove besides rows: a file from before the full one, a temporary or a damaged one.
   * One that a removed row was in is among them when an erase could not remove it.
   */
  hasRemains(): boolean {
    const names = this.inFolder(namesIn) ?? [];
    return (
      this.damaged.size > 0 ||
      names.some((name) =>
        NUMBERED.test(name) ? Number(name) < this.full : TEMPORARY.test(name) || DAMAGED.test(name),
      )
    );
  }

  /** Let the rows go, after the calls that are running. Everything is on disk already. */
  close(): Promise<void> {
    return this.turn(async () => {
      this.forget();
      this.closed = true;
    });
  }

  /** The numbers of the files that cannot be read, and the names of those that a save has kept since. */
  damagedFiles(): string[] {
    const kept = this.inFolder((held) => namesIn(held).filter((name) => DAMAGED.test(name)));
    return [...[...this.damaged].map(nameOf), ...(kept ?? [])];
  }

  /** Run one call after the other. */
  private turn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      if (this.closed) throw new Error("This memory was closed.");
      try {
        return await work();
      } finally {
        this.tellSize();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---- reading ----

  /** Bring `saved` level with the files. It needs no lock, because a file with a number never changes. */
  private async take(): Promise<void> {
    for (;;) {
      // The last file is gone when a newer full one took its place, or when somebody removed or replaced the folder.
      if (!this.isThere(this.last, this.head)) {
        this.forget();
        this.told.clear();
      }
      try {
        if (await this.takeAfterLast(this.numbers())) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // A file went away meanwhile, because another process wrote a new full one. Look again.
    }
  }

  /** False when the files changed meanwhile, or when it takes a look at all of them to go on. */
  private async takeAfterLast(numbers: readonly number[]): Promise<boolean> {
    const first = this.last === 0;
    const more = numbers.filter((number) => number > this.last);
    if (more.length === 0) return true;
    const full = await this.lastFull(more);
    if (first && full === undefined) throw damagedMemory(this.folder.path);
    let next = full ?? this.last + 1;
    for (const number of more) {
      if (number < next) continue;
      if (number > next) {
        const again = this.numbers();
        if (!first || !numbers.every((each, at) => again[at] === each)) return this.startOver();
        while (next < number) this.isDamaged(next++, "is missing");
      }
      const [last, head] = [this.last, this.head];
      if (number === full) await this.takeFull(number);
      else {
        const isWhole = await this.takeChange(number);
        // A change belongs to the file before it. When that one is gone, this one can be of another memory.
        if (!this.isThere(last, head) || !(isWhole || first)) return this.startOver();
        if (!isWhole) this.isDamaged(number, "could not be read");
      }
      this.last = number;
      next = number + 1;
    }
    return true;
  }

  /** The next look takes everything from the files, so that it finds what a process finds that opens them now. */
  private startOver(): false {
    this.forget();
    return false;
  }

  private async lastFull(numbers: readonly number[]): Promise<number | undefined> {
    const slice = slicer();
    for (const number of [...numbers].reverse()) {
      if (this.isFull(number)) return number;
      await slice();
    }
    return undefined;
  }

  private isFull(number: number): boolean {
    return this.headOf(number, true)?.toString("latin1", 0, KIND_BYTES) === KINDS.full;
  }

  /** Whether the file with this number is the one that begins with `head`. 0, no file, is always there. */
  private isThere(number: number, head: Buffer): boolean {
    return number === 0 || this.headOf(number)?.equals(head) === true;
  }

  private headOf(number: number, needed = false): Buffer | undefined {
    return this.inFolder((held) => {
      const fd = openSync(held.entry(nameOf(number)), STORE_READ_NOFOLLOW_FLAGS);
      try {
        return headIn(fd);
      } finally {
        closeSync(fd);
      }
    }, needed);
  }

  /** The key file can be another one since the last look. A key from the program or the environment stays the one it was. */
  private cipherNow(): MemoryFileCipher {
    return this.keyInFile ? new MemoryFileCipher(this.folder.path, this.keyInFile) : this.cipher;
  }

  /** The key for the first file of a memory. When it comes from a key file and there is none, that file is made. */
  private async firstKey(): Promise<Buffer> {
    try {
      return await this.cipher.readyKey(false);
    } catch (error) {
      if (!(await this.hasNoKeyFile(error))) throw error;
    }
    // A cipher makes a key only for a memory that is not there, and it takes a folder for one that is. So it is asked for
    // the first file in the folder. The key is then looked up in the usual way, which refuses a link in its place.
    const first = path.join(this.folder.path, nameOf(1));
    await new MemoryFileCipher(first, { keyFile: this.keyFile }).readyKey(true);
    return this.cipher.readyKey(false);
  }

  /** Where the key is when it comes from a file. */
  private get keyFile(): string {
    return this.keyInFile?.keyFile ?? `${this.folder.path}.key`;
  }

  /** Whether a look for the key failed because there is no key file. It can say instead that it may not read the folder. */
  private async hasNoKeyFile(error: unknown): Promise<boolean> {
    if (this.keyInFile === undefined) return false;
    if (error instanceof MemoryFileKeyError) return error.code === "key_missing";
    if (!(error instanceof StoreFileRefusedError) || error.reason !== "target_is_not_a_file")
      return false;
    return lstat(this.keyFile).then(
      () => false,
      ({ code }: NodeJS.ErrnoException) => code === "ENOENT",
    );
  }

  private keyIsGone(): MemoryFileKeyError {
    const or = this.keyInFile?.keyFile ? "" : `, or set ${MEMORY_FILE_KEY_ENV} to the key`;
    return new MemoryFileKeyError(
      "key_missing",
      `The memory is encrypted and its key file is missing. It was not read and not changed. Put the key file back in its place${or}.`,
      this.keyFile,
    );
  }

  private async takeFull(number: number): Promise<void> {
    const cipher = this.cipherNow();
    const key = await cipher.readyKey(false).catch(async (error) => {
      throw (await this.hasNoKeyFile(error)) ? this.keyIsGone() : error;
    });
    const start = startWith("full", number, key);
    const rows = new Map<string, string>();
    let [bytes, head] = [0, this.head];
    const size = await this.reading(number, async (handle) => {
      const { size } = await handle.stat();
      checkMemoryFor(size);
      head = headIn(handle.fd);
      const found = head.subarray(0, START_BYTES);
      if (
        !found.equals(start) &&
        found.subarray(0, -KEY_ID_BYTES).equals(start.subarray(0, -KEY_ID_BYTES))
      )
        throw otherKey(found, start, this.folder.path);
      await withTrajectDbEngine(async (ask) => {
        const file = { fd: handle.fd, key, start };
        const opened = await ask("read", file).catch((error: Error) => {
          if (!error.message.startsWith("TrajectDB: ")) throw error;
          return false; // sealed as a full file, but no database that this engine opens
        });
        if (!opened) throw damagedMemory(this.folder.path);
        for (;;) {
          const part = await ask("next");
          if (part.length === 0) return;
          for (const [id, content] of part) {
            rows.set(id, content);
            bytes += rowBytes(id, content);
          }
        }
      });
      return size;
    });
    this.forget();
    [this.saved, this.bytes, this.full, this.onDisk] = [rows, bytes, number, size];
    [this.head, this.cipher] = [head, cipher];
  }

  /** False when the file is not as it was written. */
  private async takeChange(number: number): Promise<boolean> {
    const key = await this.cipher.readyKey(false);
    const file = await this.reading(number, (handle) => {
      this.head = headIn(handle.fd);
      return handle.readFile();
    });
    const plain = openSealed(key, startWith("change", number, key), file);
    if (plain === undefined) return false;
    this.apply(JSON.parse(plain.toString("utf8")) as TrajectDbRow[]);
    this.onDisk += file.length;
    return true;
  }

  private isDamaged(number: number, what: string): void {
    this.damaged.add(number);
    if (this.told.has(number)) return;
    this.told.add(number);
    process.emitWarning(
      `File ${nameOf(number)} of the memory ${path.basename(this.folder.path)} ${what}, so the rows that were saved with it are not there or have an older text. Everything else is in use.`,
      { type: "OmegaMemoryWarning", code: "OMEGA_MEMORY_FILE_DAMAGED" },
    );
  }

  /** Warn when there is little room left, and when something was not saved for want of it: a program may not show the error. */
  private tellSize(isFull = false): void {
    if (this.bytes < NEARLY_FULL_BYTES && !isFull) this.toldSize = undefined;
    else if (this.toldSize !== "full" && (isFull || this.toldSize === undefined)) {
      this.toldSize = isFull ? "full" : "nearly full";
      const name = path.basename(this.folder.path);
      const what = isFull
        ? `The memory ${name} is full (128 MB), so something new was not saved in it.`
        : `The memory ${name} has reached 80% of the size limit of a TrajectDB memory on one machine (128 MB). When it is full, nothing new is saved in it.`;
      process.emitWarning(`${what} ${MAKE_ROOM}`, {
        type: "OmegaMemoryWarning",
        code: isFull ? "OMEGA_MEMORY_FULL" : "OMEGA_MEMORY_NEARLY_FULL",
      });
    }
  }

  // ---- writing ----

  /** Save the rows of `asked`. With `remove`, write a new full file without those rows, and leave no other file. */
  private async write(
    asked: (saved: SavedRows) => Promise<SavedRows>,
    remove?: (saved: SavedRows) => ReadonlySet<string>,
  ): Promise<void> {
    await this.take();
    const put = await asked(this.saved);
    if (put.size > 0) await mkdir(this.folder.path, { recursive: true, mode: 0o700 });
    else if (remove === undefined || (this.last === 0 && (await this.clean(true)))) return;
    await oneAfterTheOther(this.folder.path, async () => {
      await this.withLock(async () => {
        while (!(await this.tryToWrite(await this.level(asked), remove?.(this.saved))));
      });
      return this.last === this.full;
    });
  }

  /**
   * Hold the folder's lock for `work`. `writeFileExclusively` writes nothing when its second argument throws, and a folder
   * cannot be written as a file, so this always ends that way.
   */
  private async withLock(work: () => Promise<void>): Promise<void> {
    const done = new Error("The work is done.");
    const build = async (): Promise<never> => {
      await work();
      throw done;
    };
    const options = this.folder.directory.writeOptions();
    await writeFileExclusively(this.folder.path, build, options).catch((error) => {
      if (error !== done) throw error;
    });
  }

  /** The rows of `asked`, made of what the files hold now. */
  private async level(asked: (saved: SavedRows) => Promise<SavedRows>): Promise<SavedRows> {
    await this.take();
    return asked(this.saved);
  }

  /** False when it has to be tried again, because another process wrote meanwhile. */
  private async tryToWrite(
    put: SavedRows,
    remove: ReadonlySet<string> | undefined,
  ): Promise<boolean> {
    if (put.size === 0 && remove === undefined) return true;
    if (this.last === 0) {
      // The folder can be gone since this began to wait for its turn.
      if (put.size === 0) return this.clean(true);
      await mkdir(this.folder.path, { recursive: true, mode: 0o700 });
      this.cipher = this.cipherNow();
    }
    const growth = await this.growthOf(put, remove);
    if (growth > 0 && this.bytes + growth > LIVING_LIMIT_BYTES) {
      this.tellSize(true);
      throw fullMemory();
    }
    const number = this.last + 1;
    const key = this.last === 0 ? await this.firstKey() : await this.cipher.readyKey(false);
    const change =
      remove === undefined && this.last !== 0 && this.damaged.size === 0
        ? this.changeFile(number, key, put)
        : undefined;
    const rows = new Map<string, string>();
    let head = this.head;
    const size = await this.commit(number, async (handle) => {
      if (change === undefined) await this.writeFull(number, key, handle, put, remove, rows);
      else await handle.writeFile(change);
      head = headIn(handle.fd);
      return (await handle.stat()).size;
    }).catch((error) => {
      if (this.isThere(this.last, this.head)) throw error;
      return "late" as const; // the folder was removed or replaced meanwhile: the rows that are there now say more
    });
    if (typeof size === "string") {
      const [full, before] = [this.full, this.saved];
      const old = new Map([...put.keys()].map((id) => [id, before.get(id)]));
      await this.take();
      // A late file was read before it was removed, or it was not. The rows say which.
      const isThere = [...put].every(([id, content]) => this.saved.get(id) === content);
      if (size === "late" && isThere) return remove === undefined;
      // Not again by itself when somebody removed something meanwhile or saved one of these rows: it would undo that.
      const untouched =
        this.full === full && [...old].every(([id, was]) => this.saved.get(id) === was);
      if (put.size > 0 && (size === "late" || !untouched)) throw notCertain();
      return false;
    }
    [this.last, this.head] = [number, head];
    if (change !== undefined) {
      this.apply(put);
      this.onDisk += size;
      return true;
    }
    [this.saved, this.bytes, this.full, this.onDisk] = [rows, this.bytes + growth, number, size];
    // The save stands. Only an erase has to be sure that nothing else is left; the next full file tries again.
    const cleaned = this.clean(remove !== undefined);
    const isClean = await (remove === undefined ? cleaned.catch(() => true) : cleaned);
    this.damaged.clear();
    return isClean || remove === undefined;
  }

  /** The change file for `put`, or undefined when it is time for a full one. */
  private changeFile(
    number: number,
    key: Buffer,
    put: ReadonlyMap<string, string>,
  ): Buffer | undefined {
    if (number - this.full > CHANGE_LIMIT) return undefined;
    const room = Math.max(FILES_LIMIT_BYTES, 2 * this.bytes) - this.onDisk;
    const limit = Math.min(room, CHANGE_FILE_LIMIT_BYTES);
    let least = 0;
    for (const [id, content] of put) least += id.length + content.length;
    if (least > limit) return undefined;
    const file = seal(key, startWith("change", number, key), JSON.stringify([...put]));
    return file.length > limit ? undefined : file;
  }

  /** Write the full file, and put what is in it into `rows`. */
  private async writeFull(
    number: number,
    key: Buffer,
    handle: FileHandle,
    put: ReadonlyMap<string, string>,
    remove: ReadonlySet<string> | undefined,
    rows: Map<string, string>,
  ): Promise<void> {
    const file: SealedFile = { fd: handle.fd, key, start: startWith("full", number, key) };
    await withTrajectDbEngine(async (ask) => {
      let [part, size]: [TrajectDbRow[], number] = [[], 0];
      const add = async (row: TrajectDbRow) => {
        rows.set(row[0], row[1]);
        part.push(row);
        size += row[1].length;
        if (size < PART_BYTES && part.length < CHANGE_LIMIT) return;
        await ask("remember", part);
        [part, size] = [[], 0];
      };
      for (const row of this.saved) if (!remove?.has(row[0]) && !put.has(row[0])) await add(row);
      for (const row of put) await add(row);
      await ask("remember", part);
      await ask("write", file);
    });
  }

  /**
   * Write one file and give it `number`. Answers with its size; or "taken" when another process has written since the last
   * look, and nothing was saved; or "late" when there is a newer full file, so that this one may not count.
   */
  private async commit(
    number: number,
    write: (handle: FileHandle) => Promise<number>,
  ): Promise<number | "taken" | "late"> {
    const held = this.hold();
    const temporary = held.entry(`${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    try {
      const flags = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
      const handle = await open(temporary, flags, 0o600);
      let size: number;
      try {
        // After the file is there and before it has a text: an erase that comes later finds it and removes it, and one
        // that was there before is seen here. So no text that was erased can stay behind in a temporary file.
        const newest = this.numbers().at(-1) ?? 0;
        if (newest !== this.last || !this.isThere(newest, this.head)) return "taken";
        size = await write(handle);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await onceFileIsFree(() => link(temporary, held.entry(nameOf(number))));
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // The number is taken, or an erase of another process removed the temporary file.
        if (code === "EEXIST" || code === "ENOENT") return "taken";
        throw NO_HARD_LINKS.has(code) ? noHardLinks(error) : error;
      }
      await onceFileIsFree(() => rm(temporary, { force: true }));
      await syncDirectory(held.entry("."));
      if (!this.numbers().some((other) => other > number && this.isFull(other))) return size;
      await onceFileIsFree(() => rm(held.entry(nameOf(number)), { force: true }));
      return "late";
    } catch (error) {
      throw refusedLink(held.namedByPath(error));
    } finally {
      await onceFileIsFree(() => rm(temporary, { force: true })).catch(() => undefined);
      held.closeSync();
    }
  }

  /**
   * Remove what the full file `full` took the place of. Damaged files are kept under another name, except by an erase.
   * Answers false, and removes nothing, when that full file is gone: the files that are there now can be of another memory.
   */
  private async clean(everything: boolean): Promise<boolean> {
    const names = this.inFolder(namesIn);
    if (names === undefined) return this.last === 0;
    const held = this.hold();
    const remove = (name: string) => onceFileIsFree(() => rm(held.entry(name), { force: true }));
    try {
      if (!this.isThere(this.last, this.head)) return false;
      // The temporary files first: one that is gone cannot get a number any more. Its writer, if it lives, tries again.
      for (const name of names) if (TEMPORARY.test(name)) await remove(name);
      for (const number of this.numbers()) {
        if (number >= this.full) continue;
        const name = nameOf(number);
        if (everything || !this.damaged.has(number)) await remove(name);
        else await onceFileIsFree(() => rename(held.entry(name), held.entry(`damaged-${name}`)));
      }
      if (everything) for (const name of names) if (DAMAGED.test(name)) await remove(name);
      await syncDirectory(held.entry("."));
      return true;
    } catch (error) {
      throw refusedLink(held.namedByPath(error));
    } finally {
      held.closeSync();
    }
  }

  // ---- rows ----

  private forget(): void {
    this.saved = new Map();
    this.bytes = this.last = this.full = this.onDisk = 0;
    this.damaged.clear();
  }

  /** Take in the rows of a change file. */
  private apply(rows: Iterable<TrajectDbRow>): void {
    for (const [id, content] of rows) {
      this.bytes += rowBytes(id, content) - this.bytesOf(id);
      this.saved.delete(id);
      this.saved.set(id, content);
    }
  }

  private bytesOf(id: string): number {
    const content = this.saved.get(id);
    return content === undefined ? 0 : rowBytes(id, content);
  }

  private async growthOf(
    put: ReadonlyMap<string, string>,
    remove?: ReadonlySet<string>,
  ): Promise<number> {
    const slice = slicer();
    let growth = 0;
    for (const id of remove ?? []) {
      growth -= this.bytesOf(id);
      await slice();
    }
    for (const [id, content] of put) {
      growth += rowBytes(id, content) - (remove?.has(id) ? 0 : this.bytesOf(id));
      await slice();
    }
    return growth;
  }

  // ---- the folder ----

  /** The numbers in the folder, lowest first. */
  private numbers(): number[] {
    const names = this.inFolder(namesIn) ?? [];
    return names
      .filter((name) => NUMBERED.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  }

  private hold(): HeldStoreDirectory {
    return HeldStoreDirectory.openSync(this.folder.path, null);
  }

  /** Open the file with this number for `use`. */
  private async reading<T>(number: number, use: (handle: FileHandle) => Promise<T>): Promise<T> {
    const held = this.hold();
    try {
      const handle = await open(held.entry(nameOf(number)), STORE_READ_NOFOLLOW_FLAGS);
      try {
        if (!(await handle.stat()).isFile())
          throw new StoreFileRefusedError("target_is_not_a_file", "read");
        return await use(handle);
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw refusedLink(held.namedByPath(error));
    } finally {
      held.closeSync();
    }
  }

  /** Run `use` in the folder; undefined when there is no folder, or, unless `needed`, when a file in it is not there. */
  private inFolder<T>(use: (held: HeldStoreDirectory) => T, needed = false): T | undefined {
    let held: HeldStoreDirectory | undefined;
    try {
      held = this.hold();
      return use(held);
    } catch (error) {
      if (!needed && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw held === undefined ? error : refusedLink(held.namedByPath(error));
    } finally {
      held?.closeSync();
    }
  }
}

/** The last write to each folder in this process, with the pause after it. */
const WRITES = new Map<string, Promise<unknown>>();

/**
 * Run the writes to one folder one after the other, and wait a moment after one that wrote a full file (`write` says so).
 * Such a write holds the lock for some seconds in a large memory, and other processes look only every 25 ms whether it is
 * free. When this one took it again at once, as in a loop that removes rows, they would hardly ever get it.
 */
async function oneAfterTheOther(folder: string, write: () => Promise<boolean>): Promise<void> {
  const run = (WRITES.get(folder) ?? Promise.resolve()).then(write);
  const free = run.catch(() => true).then((wasFull) => (wasFull ? delay(PAUSE_MS) : undefined));
  WRITES.set(folder, free);
  void free.then(() => {
    if (WRITES.get(folder) === free) WRITES.delete(folder);
  });
  await run;
}

/** A link in place of a file is refused, as in every store. */
function refusedLink(error: unknown): unknown {
  const { code } = error as NodeJS.ErrnoException;
  const linked = code === "ELOOP" || code === "EMLINK";
  return linked ? new StoreFileRefusedError("target_is_symlink", "read") : error;
}

const namesIn = (held: HeldStoreDirectory): string[] => readdirSync(held.entry("."));

/** How an open file begins; what it does not have is zero. The place from which it is read or written stays. */
function headIn(fd: number): Buffer {
  const head = Buffer.alloc(HEAD_BYTES);
  readSync(fd, head, 0, HEAD_BYTES, 0);
  return head;
}

/** Wait for the next turn when the last wait is some time ago, so that long work does not hold up this process. */
function slicer(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SLICE_MS) return;
    await nextTurn();
    since = performance.now();
  };
}

/** The rows of a save, each time it is tried. Those that are no function are read now, and checked once. */
function rowsWhenAsked(rows: RowsToSave): (saved: SavedRows) => Promise<SavedRows> {
  if (typeof rows === "function") return (saved) => checkedRows([...rows(saved)]);
  const given = [...rows];
  let checked: Promise<SavedRows> | undefined;
  return () => (checked ??= checkedRows(given));
}

/** The rows of one save. A text that UTF-8 cannot hold is refused here: the engine would refuse it later, in a full file. */
async function checkedRows(rows: readonly TrajectDbRow[]): Promise<Map<string, string>> {
  const checked = new Map<string, string>();
  const slice = slicer();
  for (const [id, content] of rows) {
    if (typeof id !== "string" || id === "" || typeof content !== "string")
      throw new TypeError("A row needs an id and a text.");
    if (/\p{Surrogate}/u.test(id) || /\p{Surrogate}/u.test(content))
      throw new TypeError("A row's id and text must be whole Unicode text.");
    checked.set(id, content);
    await slice();
  }
  return checked;
}

/** What the engine counts at most for a row. The text counts as JSON, because that is how the engine hands it back. */
function rowBytes(id: string, content: string): number {
  const text = Buffer.byteLength(JSON.stringify(content));
  return text + (Math.floor(text / 2048) + 1) * 99 + Buffer.byteLength(JSON.stringify(id)) + 323;
}

function startWith(kind: Kind, number: number, key: Buffer): Buffer {
  const start = Buffer.alloc(START_BYTES);
  start.write(KINDS[kind], "latin1");
  start.writeUIntBE(number, KIND_BYTES, NUMBER_BYTES);
  createHash("sha256")
    .update(key)
    .digest()
    .copy(start, KIND_BYTES + NUMBER_BYTES);
  return start;
}

/** A change file; `write` of `engine-worker.ts` makes a full one in the same form. */
function seal(key: Buffer, start: Buffer, text: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(start);
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([start, iv, cipher.getAuthTag(), sealed]);
}

/** The text of a change file; undefined when a byte of it is not as it was, or it does not begin with `start`. */
function openSealed(key: Buffer, start: Buffer, file: Buffer): Buffer | undefined {
  const [tagAt, bodyAt] = [START_BYTES + IV_BYTES, START_BYTES + IV_BYTES + TAG_BYTES];
  if (file.length < bodyAt || !file.subarray(0, START_BYTES).equals(start)) return undefined;
  try {
    const iv = file.subarray(START_BYTES, tagAt);
    const decipher = createDecipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(start);
    decipher.setAuthTag(file.subarray(tagAt, bodyAt));
    return Buffer.concat([decipher.update(file.subarray(bodyAt)), decipher.final()]);
  } catch {
    return undefined;
  }
}

function otherKey(found: Buffer, own: Buffer, folder: string): MemoryFileKeyError {
  const [file, key] = [found, own].map((start) => start.subarray(-KEY_ID_BYTES).toString("hex"));
  return new MemoryFileKeyError(
    "key_mismatch",
    `The memory is sealed with a different key (id ${file}) than the one found (id ${key}). It was not read and not changed. Put the right key in place.`,
    folder,
  );
}

function damagedMemory(folder: string): MemoryFileKeyError {
  return new MemoryFileKeyError(
    "sealed_damaged",
    "The memory's main file is damaged or missing, or a newer Omega wrote it. The memory was not read and not changed. Put a backup in its place, or move the folder away to start with an empty memory.",
    folder,
  );
}

/**
 * A process in a container that takes more memory than it may is killed, and one that is started again would be killed
 * again at the same place. So a file that is too large for it is not read.
 */
function checkMemoryFor(size: number): void {
  const limit = process.constrainedMemory(); // 0 or a very large number when there is none
  const needed = process.memoryUsage.rss() + MEMORY_PER_FILE_BYTE * size;
  if (limit === 0 || needed <= limit) return;
  const [need, may] = [needed, limit].map((bytes) => `${Math.round(bytes / 1024 / 1024)} MB`);
  throw new TrajectDbUnavailableError(
    `This process needs about ${need} of memory to read this memory, and it may use ${may}. The memory was not read and not changed. Give the process more memory, or keep this memory in a server store, for example Postgres.`,
  );
}

const MAKE_ROOM =
  "Remove what is no longer needed, or keep this memory in a server store, for example Postgres.";

function fullMemory(): TrajectDbFileError {
  return new TrajectDbFileError(
    `This memory has reached the size limit of a TrajectDB memory on one machine (128 MB), so this was not saved. Everything saved before is still there. ${MAKE_ROOM}`,
    "TRAJECTDB_FILE_FULL",
  );
}

function notCertain(): TrajectDbFileError {
  return new TrajectDbFileError(
    "This memory was changed, or its folder was replaced, while this was being saved. What was to be saved is not in the memory now: it was not saved, or it was changed since. Read the memory before you save it again.",
    "TRAJECTDB_SAVE_NOT_CERTAIN",
  );
}

/** How a file system without hard links answers. */
const NO_HARD_LINKS: ReadonlySet<string | undefined> = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
]);

function noHardLinks(cause: unknown): TrajectDbFileError {
  return new TrajectDbFileError(
    "This was not saved, because the folder's file system has no hard links, as on some network drives and USB disks. Keep the memory on a local disk, or in a server store, for example Postgres.",
    "TRAJECTDB_NO_HARD_LINKS",
    { cause },
  );
}
