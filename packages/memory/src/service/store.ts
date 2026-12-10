/**
 * Durable persistence for the managed memory control plane: the scope tree and the ACL grants.
 *
 * The memory CONTENT is already durable in the Phase 4 event log's own file. This store persists only
 * the two things the service adds on top — node additions and grant/revoke operations — as two
 * append-only JSONL logs under `<rootDir>/memory-service/`, using the house append/read helpers
 * (torn-tail tolerant on reload). A fresh service over the same root replays valid records to rebuild
 * the tree and ACL. With no `rootDir` the store is a pure in-memory no-op and the service stays ephemeral.
 */

import {
  closeSync, constants as serviceLogConstants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync
} from "node:fs";
import path from "node:path";

import type { JsonObject } from "../types.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL, type MemoryRight, type MemoryScopeNodeKind } from "./types.js";

/**
 * Local JSONL append/read helpers, inlined because this package must not import core.
 * Append separates the new record from a retained tail and fsyncs the file before returning;
 * a new log's directory sync is best-effort. Creation uses a private mode; existing modes stay intact.
 * Read tolerates malformed lines and ignores blank lines, including conservative append-only fences.
 * This is a synchronous, single-writer regular-file path, not a lock or transaction. It neither
 * reconstructs lost history nor guarantees recovery across concurrent append/truncate/rename or
 * every filesystem/platform crash. An append error is not a rollback of bytes or the live ACL.
 */
function appendJsonlSync(filePath: string, value: unknown, pin: StoreDirectoryPin): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = !existsSync(filePath);
  let data = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  let fd: number;
  let readable = true;
  try {
    // When readable, inspect the same descriptor used for append, never a second pathname read.
    refuseLinkedStorePath(filePath); fd = pin.openSync(path.basename(filePath), SERVICE_LOG_READ_APPEND_FLAGS, 0o600); // the check refuses a link at the name or the directory early; the open carries O_NOFOLLOW (a link planted after the check is refused, ELOOP) and goes through the directory pinned at construction, verified before a byte is written (r6 P1-2)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    // The separately exported store supports append without load/read access. Only a successful
    // append-only open establishes that capability; other open/inspection/I/O failures still throw.
    refuseLinkedStorePath(filePath); fd = pin.openSync(path.basename(filePath), SERVICE_LOG_APPEND_ONLY_FLAGS, 0o600);
    readable = false;
  }
  try {
    const stat = fstatSync(fd);
    refuseUnsafeServiceLog(stat); // a regular file with one name only, for both opens: anything else is closed (by the finally below) and refused before a byte is written
    if (!readable && !stat.isFile()) {
      throw new Error("Cannot fence an unreadable non-regular managed memory log.");
    }
    if (stat.size > 0) {
      // Without read access, do not guess tail bytes from mode bits, a cache or a previous append.
      // A conservative LF is harmless to this reader even if the old regular file already ends in LF.
      let needsSeparator = !readable;
      if (readable) {
        const lastByte = Buffer.alloc(1);
        if (readSync(fd, lastByte, 0, 1, stat.size - 1) !== 1) {
          throw new Error("Could not read managed memory log tail.");
        }
        needsSeparator = lastByte[0] !== 0x0a;
      }
      if (needsSeparator) {
        data = Buffer.concat([Buffer.from("\n"), data]);
      }
    }
    let written = 0;
    while (written < data.length) {
      written += writeSync(fd, data, written, data.length - written);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) {
    syncDirectory(dir);
  }
}

/** Best-effort sync for a new directory entry; some platforms/filesystems cannot sync directories. */
function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Windows and some filesystems refuse to open or fsync a directory.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readJsonlSync<T>(filePath: string, pin: StoreDirectoryPin): { readonly records: readonly T[]; readonly skipped: number } {
  if (!existsSync(filePath)) {
    return { records: [], skipped: 0 };
  }
  const records: T[] = [];
  let skipped = 0;
  for (const line of readServiceLogSync(filePath, pin).split("\n")) { // a link at the log name is refused, not read through (R5-P3), inside the pinned directory (P1-2)
    if (line.trim().length === 0) {
      continue;
    }
    try {
      records.push(JSON.parse(line) as T);
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

/** A persisted node addition (replayed to rebuild the scope tree). */
export interface NodeOpRecord {
  readonly protocol: typeof OMEGA_MEMORY_ADMIN_OP_PROTOCOL;
  readonly op: "node_added";
  readonly path: string;
  readonly kind: MemoryScopeNodeKind;
  readonly parentPath?: string;
  readonly version: number;
  readonly at: string;
  readonly by: string;
  readonly metadata?: JsonObject;
}

/** A persisted grant or revoke (replayed in order to rebuild the ACL). */
export interface GrantOpRecord {
  readonly protocol: typeof OMEGA_MEMORY_ADMIN_OP_PROTOCOL;
  readonly op: "grant" | "revoke";
  readonly node: string;
  readonly principalId: string;
  readonly rights?: readonly MemoryRight[];
  readonly inherited?: boolean;
  readonly by: string;
  readonly at: string;
}

/** Options for {@link createManagedMemoryStore}. */
export interface ManagedMemoryStoreOptions {
  /**
   * Directory for the two JSONL logs, one for scope-node changes and one for grant changes. When omitted,
   * nothing is persisted.
   */
  readonly rootDir?: string;
}

/** The durable control-plane store. */
export interface ManagedMemoryStore {
  appendNodeOp(record: NodeOpRecord): void;
  appendGrantOp(record: GrantOpRecord): void;
  /** Persisted node additions in append order (a valid parent-before-child order). */
  loadNodeOps(): readonly NodeOpRecord[];
  /** Persisted grant/revoke operations in append order. */
  loadGrantOps(): readonly GrantOpRecord[];
  /** True when this store persists to disk. */
  readonly durable: boolean;
}

/** Create JSONL tree/grant persistence under rootDir/memory-service, or a no-op store when rootDir is absent. */
export function createManagedMemoryStore(options: ManagedMemoryStoreOptions = {}): ManagedMemoryStore {
  const rootDir = options.rootDir;
  if (rootDir === undefined) {
    return new EphemeralStore();
  }
  const dir = path.join(rootDir, "memory-service");
  return new FileStore(path.join(dir, "tree.jsonl"), path.join(dir, "grants.jsonl"));
}

class EphemeralStore implements ManagedMemoryStore {
  readonly durable = false;
  appendNodeOp(): void {}
  appendGrantOp(): void {}
  loadNodeOps(): readonly NodeOpRecord[] {
    return [];
  }
  loadGrantOps(): readonly GrantOpRecord[] {
    return [];
  }
}

class FileStore implements ManagedMemoryStore {
  readonly durable = true;

  constructor(private readonly treeFile: string, private readonly grantsFile: string, private readonly pin = new StoreDirectoryPin(path.dirname(treeFile), path.dirname(path.dirname(treeFile)))) {}

  appendNodeOp(record: NodeOpRecord): void {
    appendJsonlSync(this.treeFile, record, this.pin);
  }

  appendGrantOp(record: GrantOpRecord): void {
    appendJsonlSync(this.grantsFile, record, this.pin);
  }

  loadNodeOps(): readonly NodeOpRecord[] {
    return readJsonlSync<NodeOpRecord>(this.treeFile, this.pin).records.filter(isNodeOp);
  }

  loadGrantOps(): readonly GrantOpRecord[] {
    return readJsonlSync<GrantOpRecord>(this.grantsFile, this.pin).records.filter(isGrantOp);
  }
}

function isNodeOp(value: unknown): value is NodeOpRecord {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<NodeOpRecord>;
  return (
    record.protocol === OMEGA_MEMORY_ADMIN_OP_PROTOCOL &&
    record.op === "node_added" &&
    typeof record.path === "string" &&
    typeof record.version === "number"
  );
}

function isGrantOp(value: unknown): value is GrantOpRecord {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<GrantOpRecord>;
  return (
    record.protocol === OMEGA_MEMORY_ADMIN_OP_PROTOCOL &&
    (record.op === "grant" || record.op === "revoke") &&
    typeof record.node === "string" &&
    typeof record.principalId === "string"
  );
}
import { refuseLinkedStorePath } from "../store-file-write.js"; // at the end of the file so that no line above it moves (documents cite this file by line)

// ---- R5-R2: the service log opens without following a link ----

/** The readable append open (replaces the string flag `a+`): O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW. */
const SERVICE_LOG_READ_APPEND_FLAGS = serviceLogConstants.O_RDWR | serviceLogConstants.O_APPEND | serviceLogConstants.O_CREAT | serviceLogConstants.O_NOFOLLOW;
/** The append-only open after an access-denied readable open (replaces the string flag `a`): O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW. */
const SERVICE_LOG_APPEND_ONLY_FLAGS = serviceLogConstants.O_WRONLY | serviceLogConstants.O_APPEND | serviceLogConstants.O_CREAT | serviceLogConstants.O_NOFOLLOW;

/** Refuse a log descriptor that is not a regular file or has more than one name (a hard link to a file outside the store directory). The caller's `finally` closes the descriptor. */
function refuseUnsafeServiceLog(stat: { readonly isFile: () => boolean; readonly nlink: number }): void {
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("The managed memory log is not a regular file with one name; nothing was written.");
}
// R6 R5-P3: the log read follows no link (readServiceLogSync below opens it O_NOFOLLOW through the pinned directory)

// ---- r6 P1-2: the service log opens only inside the directory pinned at construction ----
import { StoreDirectoryPin, StoreFileRefusedError } from "../store-file-write.js";
import { readFileSync } from "node:fs";

/** Read a service log through the pinned directory: no-follow, non-blocking (a FIFO does not hang the read), a regular file only. A missing log reads as empty. */
function readServiceLogSync(filePath: string, pin: StoreDirectoryPin): string {
  let fd: number;
  try { fd = pin.openSync(path.basename(filePath), serviceLogConstants.O_RDONLY | serviceLogConstants.O_NOFOLLOW | serviceLogConstants.O_NONBLOCK); } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return "";
    if (code === "ELOOP" || code === "EMLINK") throw new StoreFileRefusedError("target_is_symlink", "read"); // R6 R5-P3: a link at the log name is refused value-free, not read through
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new StoreFileRefusedError("target_is_not_a_file", "read"); // R6 R5-P3: a FIFO or another non-regular entry is refused value-free
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
