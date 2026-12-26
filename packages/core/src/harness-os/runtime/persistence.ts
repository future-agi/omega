// Omega Agent Harness OS - synchronous, crash-safe persistence primitives.
//
// Durability discipline for the runtime: every durable write is SYNCHRONOUS and
// atomic, so a crash at any instant leaves committed state intact and readable on
// the next boot. Two shapes:
//   - snapshot files (whole-state overwrite): temp-write + rename, which is atomic
//     on POSIX and Windows - a reader never sees a half-written snapshot.
//   - append-only JSONL logs: one line per record; a torn final line (killed
//     mid-write) is tolerated on read, matching the memory log's durability model.
//
// INVARIANT (see RUNTIME-DURABILITY): no fs write here is ever routed through the
// async serialized queue. Sync write-through and async logical ordering are
// orthogonal; mixing them risks a stale snapshot renaming over a fresh one.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { rename as renameAsync } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileLinesSync, type FileLine } from "../../file-lines.js";
import { withJsonlAppendBoundarySync } from "./jsonl-append-boundary.js";

const PRIVATE_FILE_MODE = 0o600;
const MAX_OPEN_RETRIES = 16;
const RENAME_RETRY_TOTAL_MS = 1_500;
const RENAME_RETRY_DELAY_MS = 50;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Low-level synchronous I/O seam used only by deterministic persistence tests. */
export interface PersistenceSyncIoForTesting {
  readonly openSync: (filePath: string, flags: number, mode?: number) => number;
  readonly writeSync: (fd: number, data: Buffer, offset: number, length: number) => number;
  readonly fsyncSync: (fd: number) => void;
  readonly ftruncateSync: (fd: number, length: number) => void;
  readonly closeSync: (fd: number) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly unlinkSync: (filePath: string) => void;
}

export interface PersistenceWriteOptions {
  /** Acknowledgement waits for file data and newly created/renamed directory entries to reach stable storage. */
  readonly durable?: boolean;
}

/** Test overrides for {@link renameSyncWithRetry} and {@link renameWithRetry}. */
export interface RenameRetryOptions {
  /** Override the platform in deterministic tests. Production defaults to the running platform. */
  readonly platform?: NodeJS.Platform;
  /** Override the retry window and delay in deterministic tests. */
  readonly totalMs?: number;
  readonly delayMs?: number;
}

const NODE_SYNC_IO: PersistenceSyncIoForTesting = {
  openSync: (filePath, flags, mode) => openSync(filePath, flags, mode),
  writeSync: (fd, data, offset, length) => writeSync(fd, data, offset, length),
  fsyncSync,
  ftruncateSync,
  closeSync,
  renameSync,
  unlinkSync
};

let persistenceSyncIo = NODE_SYNC_IO;
let nextTempId = 0;

/** Run synchronous test code with selected low-level persistence operations replaced. */
export function runWithPersistenceSyncIoForTest<T>(
  overrides: Partial<PersistenceSyncIoForTesting>,
  run: () => T
): T {
  const previous = persistenceSyncIo;
  persistenceSyncIo = { ...previous, ...overrides };
  try {
    return run();
  } finally {
    persistenceSyncIo = previous;
  }
}

/** Ensure the parent directory of `filePath` exists (recursive, idempotent). */
export function ensureParentDir(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
}

/** Rename an atomic-write temp file, retrying transient Windows sharing violations. */
export function renameSyncWithRetry(
  oldPath: string,
  newPath: string,
  options: RenameRetryOptions = {},
  io: PersistenceSyncIoForTesting = persistenceSyncIo
): void {
  const platform = options.platform ?? process.platform;
  const totalMs = options.totalMs ?? RENAME_RETRY_TOTAL_MS;
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS;
  // The clock is read only after a failed rename, so the common path does no extra work.
  let deadline: number | undefined;
  for (;;) {
    try {
      io.renameSync(oldPath, newPath);
      return;
    } catch (error) {
      if (platform !== "win32" || !isRetryableRenameError(error)) throw error;
      deadline ??= Date.now() + totalMs;
      if (Date.now() >= deadline) throw error;
      if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}

/** Async counterpart used by CLI and other stores whose writes already use fs/promises. */
export async function renameWithRetry(
  oldPath: string,
  newPath: string,
  options: RenameRetryOptions = {}
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const totalMs = options.totalMs ?? RENAME_RETRY_TOTAL_MS;
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS;
  // The clock is read only after a failed rename, so the common path does no extra work.
  let deadline: number | undefined;
  for (;;) {
    try {
      await renameAsync(oldPath, newPath);
      return;
    } catch (error) {
      if (platform !== "win32" || !isRetryableRenameError(error)) throw error;
      deadline ??= Date.now() + totalMs;
      if (Date.now() >= deadline) throw error;
      await sleep(delayMs);
    }
  }
}

function isRetryableRenameError(error: unknown): boolean {
  return error instanceof Error && RETRYABLE_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Atomically write a JSON value to `filePath`: serialize, write to a temp sibling,
 * then rename over the target. A concurrent or crashed writer can never leave a
 * partially written file at `filePath`. With `durable: true`, the temp and parent
 * directory are fsynced before success is acknowledged.
 */
export function writeJsonAtomicSync(
  filePath: string,
  value: unknown,
  options: PersistenceWriteOptions = {}
): void {
  writeBytesAtomicSync(filePath, jsonLine(value), options);
}

/**
 * THE atomic file writer (every store in the repo funnels here): write `data` to a private temp sibling, fsync when
 * durable, then rename over `filePath`. Callers needing text use `writeFileAtomicSync` (atomic-json-file.ts).
 * With `keepPreviousAs`, the file that is replaced stays on disk under that name.
 */
export function writeBytesAtomicSync(
  filePath: string,
  data: Buffer,
  options: PersistenceWriteOptions & { readonly keepPreviousAs?: string } = {}
): void {
  ensureParentDir(filePath);
  const io = persistenceSyncIo;
  const temp = openAtomicTempFile(filePath, io);
  let cleanupPath: string | undefined = temp.filePath;

  try {
    withDescriptor(io, temp.fd, (fd) => {
      writeFully(io, fd, data);
      if (options.durable === true) io.fsyncSync(fd);
    });
    if (options.keepPreviousAs !== undefined) keepPreviousFile(filePath, options.keepPreviousAs);
    renameSyncWithRetry(temp.filePath, filePath, {}, io);
    cleanupPath = undefined;
    if (options.durable === true) syncParentDirectory(filePath, io);
  } catch (error) {
    if (cleanupPath !== undefined) {
      try {
        io.unlinkSync(cleanupPath);
      } catch {
        // Preserve the durability error; a private temp file is safe to clean up on a later write.
      }
    }
    throw error;
  }
}

/**
 * Give the file a write is about to replace a second name. `filePath` itself stays where it is until the rename, so a
 * kill in here never leaves it missing. A hard link costs the same for a file of any size; a file system without hard
 * links gets a real copy. Both are made under a private name and then renamed: the older copy stays until the new one
 * is whole, and nothing writes into `keptPath`, which can be the very file another program reads as `filePath`.
 * When neither works the write goes on: the new state matters more than the old one.
 */
function keepPreviousFile(filePath: string, keptPath: string): void {
  if (!existsSync(filePath)) return;
  const temp = `${keptPath}.tmp-${randomUUID()}`;
  try {
    try {
      linkSync(filePath, temp);
    } catch {
      copyFileSync(filePath, temp);
    }
    renameSync(temp, keptPath);
  } catch {
    // No copy this time; the next write tries again.
  }
  try {
    // Still there after a failure, and after a rename between two names of one file, which does nothing.
    rmSync(temp, { force: true });
  } catch {
    // A private temp file does no harm.
  }
}

/** Read + parse a JSON file, or return undefined if it does not exist. Throws only on malformed JSON. */
export function readJsonSync<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }
  return parseJsonOfFile(readFileSync(filePath, "utf8"), filePath) as T;
}

/**
 * Append one JSON record as a line to a JSONL log. With `durable: true`, success
 * is acknowledged only after file data is fsynced; a first creation additionally
 * fsyncs the parent directory. Newly created logs are private.
 * Unless `separateUnterminatedTail: false`, an observed non-newline final byte in a readable
 * regular file adds a newline in the same append buffer. Failed probes leave the buffer unchanged.
 * No existing bytes are repaired or truncated. Inspection adds no lock; caller locking is unchanged.
 */
export function appendJsonlSync(
  filePath: string,
  value: unknown,
  options: PersistenceWriteOptions & { readonly separateUnterminatedTail?: boolean } = {}
): void {
  ensureParentDir(filePath);
  const line = jsonLine(value);
  const data = options.separateUnterminatedTail !== false ? withJsonlAppendBoundarySync(filePath, line) : line;
  const io = persistenceSyncIo;
  const opened = openAppendFile(filePath, io);

  withDescriptor(io, opened.fd, (fd) => {
    writeFully(io, fd, data);
    if (options.durable === true) io.fsyncSync(fd);
  });
  if (opened.created && options.durable === true) {
    syncParentDirectory(filePath, io);
  }
}

export type JsonlTailRepair = "none" | "completed" | "truncated";

/**
 * Repair an interrupted final JSONL record before replay or a retry. A complete
 * JSON value missing only its newline is completed; any malformed fragment is
 * truncated to the previous record boundary. Durable recovery also re-syncs the
 * file and parent so an earlier indeterminate append can be acknowledged safely.
 */
export function repairJsonlTailSync(
  filePath: string,
  options: PersistenceWriteOptions = {}
): JsonlTailRepair {
  if (!existsSync(filePath)) return "none";
  let repair: JsonlTailRepair = "none";
  let fileSynced = false;
  let tail: { readonly start: number; readonly complete: boolean } | undefined;
  for (const line of jsonlLines(filePath)) {
    if (line.terminated) continue;
    let complete = false;
    try {
      JSON.parse(line.bytes.toString("utf8"));
      complete = true;
    } catch {
      complete = false;
    }
    tail = { start: line.start, complete };
  }

  if (tail !== undefined) {
    const { start, complete } = tail;

    const io = persistenceSyncIo;
    if (complete) {
      const fd = io.openSync(filePath, constants.O_APPEND | constants.O_WRONLY);
      withDescriptor(io, fd, (opened) => {
        writeFully(io, opened, Buffer.from("\n", "utf8"));
        if (options.durable === true) io.fsyncSync(opened);
      });
      repair = "completed";
    } else {
      const fd = io.openSync(filePath, constants.O_RDWR);
      withDescriptor(io, fd, (opened) => {
        io.ftruncateSync(opened, start);
        if (options.durable === true) io.fsyncSync(opened);
      });
      repair = "truncated";
    }
    fileSynced = options.durable === true;
  }

  if (options.durable === true) {
    if (!fileSynced) syncFile(filePath, persistenceSyncIo);
    syncParentDirectory(filePath, persistenceSyncIo);
  }
  return repair;
}

/** The result of loading a JSONL log: parsed records plus the count of skipped (torn/blank) lines. */
export interface JsonlLoadResult<T> {
  readonly records: readonly T[];
  readonly skipped: number;
}

/**
 * Read a JSONL log tolerantly: parse each non-blank line, skipping any that fail
 * to parse (a torn final line from a hard kill is skipped, not fatal). Returns an
 * empty result when the file does not exist.
 */
export function readJsonlSync<T>(filePath: string): JsonlLoadResult<T> {
  if (!existsSync(filePath)) {
    return { records: [], skipped: 0 };
  }
  return parseJsonlLines<T>(jsonlLines(filePath));
}

/** The lines of a log, one at a time: a log can be larger than the longest text JavaScript can hold (about 512 MB). */
function* jsonlLines(filePath: string): Generator<FileLine, void> {
  const fd = openSync(filePath, "r");
  try {
    yield* fileLinesSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Parse the text of a JSONL log as `readJsonlSync` does: a line that does not parse is counted, not fatal. */
export function parseJsonl<T>(text: string): JsonlLoadResult<T> {
  return parseJsonlLines<T>(text.split("\n"));
}

/** {@link parseJsonl} for lines that come one at a time. */
export function parseJsonlLines<T>(lines: Iterable<string | FileLine>): JsonlLoadResult<T> {
  const records: T[] = [];
  let skipped = 0;
  for (const line of lines) {
    try {
      const text = typeof line === "string" ? line : line.bytes.toString("utf8");
      if (text.trim().length === 0) {
        continue;
      }
      records.push(JSON.parse(text) as T);
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

function jsonLine(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

function openAppendFile(
  filePath: string,
  io: PersistenceSyncIoForTesting
): { readonly fd: number; readonly created: boolean } {
  const createFlags = constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  const existingFlags = constants.O_APPEND | constants.O_WRONLY;

  for (let attempt = 0; attempt < MAX_OPEN_RETRIES; attempt += 1) {
    try {
      return { fd: io.openSync(filePath, createFlags, PRIVATE_FILE_MODE), created: true };
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
    }

    try {
      return { fd: io.openSync(filePath, existingFlags), created: false };
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
  }

  throw new Error(`Unable to open ${filePath} after concurrent create/remove retries.`);
}

function openAtomicTempFile(
  filePath: string,
  io: PersistenceSyncIoForTesting
): { readonly filePath: string; readonly fd: number } {
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  for (let attempt = 0; attempt < MAX_OPEN_RETRIES; attempt += 1) {
    const tempPath = `${filePath}.tmp-${process.pid}-${nextTempId++}`;
    try {
      return { filePath: tempPath, fd: io.openSync(tempPath, flags, PRIVATE_FILE_MODE) };
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
    }
  }
  throw new Error(`Unable to create a unique atomic-write temp file for ${filePath}.`);
}

function writeFully(io: PersistenceSyncIoForTesting, fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = io.writeSync(fd, data, offset, data.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0 || written > data.length - offset) {
      throw new Error(`Persistence write made invalid progress: ${written}.`);
    }
    offset += written;
  }
}

function syncParentDirectory(filePath: string, io: PersistenceSyncIoForTesting): void {
  if (process.platform === "win32") return;
  const directoryFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
  const fd = io.openSync(path.dirname(filePath), directoryFlags);
  withDescriptor(io, fd, (directoryFd) => io.fsyncSync(directoryFd));
}

function syncFile(filePath: string, io: PersistenceSyncIoForTesting): void {
  const fd = io.openSync(filePath, constants.O_RDWR);
  withDescriptor(io, fd, (opened) => io.fsyncSync(opened));
}

function withDescriptor<T>(io: PersistenceSyncIoForTesting, fd: number, use: (fd: number) => T): T {
  let useFailed = true;
  try {
    const result = use(fd);
    useFailed = false;
    return result;
  } finally {
    try {
      io.closeSync(fd);
    } catch (error) {
      if (!useFailed) {
        throw error;
      }
    }
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/**
 * Re-establish file and immediate-parent sync obligations on a fresh exclusive
 * JSONL owner, including after a complete but unacknowledged append. Does not
 * repair or truncate bytes. No ancestor-directory or physical power-loss claim.
 */
export function syncJsonlDurabilitySync(filePath: string): void {
  if (!existsSync(filePath)) return;
  syncFile(filePath, persistenceSyncIo);
  syncParentDirectory(filePath, persistenceSyncIo);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
