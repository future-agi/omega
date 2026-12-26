// A bridge thread's state between runs: one concern (ANY-HARNESS B.2). One file per thread,
// <data root>/threads/<entry>/<sha256(thread id)>.json, holding a revision that every write checks: the save tier's
// last saved value, the replay tier's transcript, and for the native tier only the revision (the process keeps its
// own store under OMEGA_BRIDGE_DATA). The data root is on the deployment's volume in a deployed image (/data/bridge,
// so a redeploy keeps it), and under the project's .omega/ (never bundled) for omega dev. Deletion leaves a permanent
// .json.deleted directory fence, separate from the .forget.json obligation to ask the process to forget its state.
// A pre-dispatch .json.pending-delete.json intent fences admission until Studio deletion commits, even after native ack.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JsonValue } from "@omega/core";
import { isEntryName, type BridgeStateTier, type BridgeTurn } from "./protocol.js";

/** The data root inside a deployed image: on the /data volume, which a local deploy keeps across revisions. */
export const BRIDGE_DEPLOYED_DATA_ROOT = "/data/bridge";
/** The replay tier keeps (and sends) at most this many turns, the newest. */
export const BRIDGE_HISTORY_MAX = 500;
const SCHEMA = "omega-bridge-thread/1";
const MARKER_SUFFIX = ".forget.json";
const INTENT_SUFFIX = ".pending-delete.json";

/**
 * Where bridge state lives for the project at `root`: /data/bridge when `environment` is a deployed image's (it has
 * OMEGA_DEPLOY_NAME, which the project image sets), else <root>/.omega/bridge. Studio and its worker read the same
 * environment, so both find the same directory.
 */
export function bridgeDataRoot(root: string, environment: Readonly<Record<string, string | undefined>>): string {
  const deployed = Object.hasOwn(environment, "OMEGA_DEPLOY_NAME") ? environment.OMEGA_DEPLOY_NAME : undefined;
  return typeof deployed === "string" && deployed !== "" ? BRIDGE_DEPLOYED_DATA_ROOT : path.join(root, ".omega", "bridge");
}

/** OMEGA_BRIDGE_DATA: the directory the process may keep its own store in. */
export function bridgeProcessDataDir(dataRoot: string): string {
  return path.join(dataRoot, "process");
}

/**
 * What a Python bridge remembers of the project's files that hold no agent (registry.py `_Scan`) lasts for one start of Studio:
 * its later processes, one at each save, leave those files alone. Studio's host calls this as it starts, so a new start looks at
 * every file again: a script may make its agent only when something beside it is there. Nothing to forget is fine.
 */
export function forgetBridgeScan(root: string, environment: Readonly<Record<string, string | undefined>>): void {
  try { rmSync(path.join(bridgeProcessDataDir(bridgeDataRoot(root, environment)), "scan.json"), { force: true }); } catch { /* the bridge says what is wrong with its folder */ }
}

/** The file of one thread of one entry. The thread id is hashed, so no id can name a path. */
export function threadFileOf(dataRoot: string, entryId: string, threadId: string): string {
  return path.join(threadDirOf(dataRoot, entryId), `${threadBaseName(threadId)}.json`);
}

function threadDirOf(dataRoot: string, entryId: string): string {
  if (!isEntryName(entryId)) throw new Error(`${JSON.stringify(entryId)} is not an entry id`);
  return path.join(dataRoot, "threads", entryId);
}

function threadBaseName(threadId: string): string {
  return createHash("sha256").update(threadId, "utf8").digest("hex");
}

export interface BridgeThreadState {
  readonly schema: typeof SCHEMA;
  readonly entryId: string;
  /** How many runs have written it. */
  readonly revision: number;
  readonly state: BridgeStateTier;
  /** The save tier's value. */
  readonly previous: JsonValue | null;
  /** The replay tier's transcript. */
  readonly history: readonly BridgeTurn[];
  readonly updatedAt: string;
}

/** A thread was deleted, is busy, or has changed since the run started. */
export class BridgeThreadConflict extends Error {
  constructor(message: string, readonly code?: "target_exists") {
    super(message);
    this.name = "BridgeThreadConflict";
  }
}

/**
 * A thread's state file exists but cannot be read, or is not this entry's state. It is never treated as no state, so
 * nothing replaces it: the thread's history stays on disk until someone restores or moves the file.
 */
export class BridgeThreadStateError extends Error {
  constructor(message: string, readonly code: "unreadable" | "corrupt") {
    super(message);
    this.name = "BridgeThreadStateError";
  }
}

/** Every thread of one entry of one process. */
export class BridgeThreadStore {
  readonly dataRoot: string;
  readonly entryId: string;

  constructor(dataRoot: string, entryId: string) {
    this.dataRoot = dataRoot;
    this.entryId = entryId;
  }

  assertActive(threadId: string): void {
    if (hasDeletionMarker(threadFileOf(this.dataRoot, this.entryId, threadId))) throw new BridgeThreadConflict("The thread was deleted. Retry deletion or start a new thread.");
  }

  /** The thread's state, or undefined for a thread that has none yet. A file that is not one throws BridgeThreadStateError. */
  read(threadId: string): BridgeThreadState | undefined {
    const file = threadFileOf(this.dataRoot, this.entryId, threadId);
    if (hasDeletionMarker(file)) return undefined;
    const state = readStateFile(file, this.entryId);
    return hasDeletionMarker(file) ? undefined : state;
  }

  /**
   * Writes revision `expected + 1`, only when the file is still at `expected` (0 for none).
   * A filesystem lock orders publication against other writers, deletion and acknowledgement across processes.
   */
  write(threadId: string, expected: number, next: { readonly state: BridgeStateTier; readonly previous: JsonValue | null; readonly history: readonly BridgeTurn[] }): BridgeThreadState {
    const file = threadFileOf(this.dataRoot, this.entryId, threadId);
    return withThreadLock(file, () => {
      if (hasDeletionMarker(file)) throw new BridgeThreadConflict("The thread was deleted. Start a new thread instead.");
      const current = readStateFile(file, this.entryId)?.revision ?? 0;
      if (current !== expected) throw new BridgeThreadConflict(`The thread's state is at revision ${String(current)}, not ${String(expected)}: another run changed it. Send the turn again.`);
      const written: BridgeThreadState = {
        schema: SCHEMA, entryId: this.entryId, revision: expected + 1, state: next.state, previous: next.previous,
        history: next.history.slice(-BRIDGE_HISTORY_MAX), updatedAt: new Date().toISOString()
      };
      writeJsonFile(file, written);
      return written;
    });
  }

  /** Clone only the mirror payload, under both publication locks; absence is not corruption or deletion. */
  copy(sourceThreadId: string, targetThreadId: string): void {
    const source = threadFileOf(this.dataRoot, this.entryId, sourceThreadId), target = threadFileOf(this.dataRoot, this.entryId, targetThreadId);
    withThreadLock(source, () => withThreadLock(target, () => {
      if (hasDeletionMarker(target)) throw new BridgeThreadConflict("The target was deleted.", "target_exists");
      try { lstatSync(target); throw new BridgeThreadConflict("The target already exists.", "target_exists"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (hasDeletionMarker(source)) throw new BridgeThreadConflict("The source was deleted.");
      let state: BridgeThreadState | undefined;
      try { state = readStateFile(source, this.entryId); }
      catch (error) { if (error instanceof BridgeThreadStateError) throw new BridgeThreadConflict("The source state is unreadable."); throw error; }
      if (state !== undefined) writeJsonFile(target, state);
    }));
  }

  /** Persist before native dispatch. Only a definite non-dispatch/busy refusal may undo a fresh intent. */
  beginDeletion(threadId: string): () => void {
    const file = threadFileOf(this.dataRoot, this.entryId, threadId);
    const alreadyFenced = withThreadLock(file, () => {
      const fenced = hasDeletionMarker(file);
      writeJsonFile(`${file}${INTENT_SUFFIX}`, { threadId });
      return fenced;
    });
    return () => {
      if (!alreadyFenced) withThreadLock(file, () => { rmSync(`${file}${INTENT_SUFFIX}`, { force: true }); });
    };
  }

  /** Called only after Studio deletion commits; the permanent fence and ordinary retry marker remain. */
  finishDeletion(threadId: string): void {
    const file = threadFileOf(this.dataRoot, this.entryId, threadId);
    withThreadLock(file, () => { rmSync(`${file}${INTENT_SUFFIX}`, { force: true }); });
  }

  /** Native cleanup obligations, including intents whose Studio deletion is not yet committed. */
  forgotten(): readonly string[] {
    const dir = threadDirOf(this.dataRoot, this.entryId);
    if (!existsSync(dir)) return [];
    const ids = new Set<string>();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(MARKER_SUFFIX) && !name.endsWith(INTENT_SUFFIX)) continue;
      try {
        const value = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown;
        const threadId = value !== null && typeof value === "object" && Object.hasOwn(value, "threadId") ? (value as { threadId: unknown }).threadId : undefined;
        if (typeof threadId === "string") ids.add(threadId);
      } catch { /* a marker that does not read is left for the next start */ }
    }
    return [...ids];
  }

  /** Native ack clears ordinary retry work, never a pending Studio deletion or fence; legacy markers migrate first. */
  forgot(threadId: string): void {
    const file = threadFileOf(this.dataRoot, this.entryId, threadId);
    withThreadLock(file, () => {
      if (!hasDeletionMarker(file)) return;
      mkdirSync(`${file}.deleted`, { recursive: true, mode: 0o700 });
      rmSync(markerFileOf(this.dataRoot, this.entryId, threadId), { force: true });
    });
  }
}

/** Publish retry work and the permanent fence before unlinking state. Failures are never successful deletion. */
export function forgetBridgeThread(dataRoot: string, entryId: string, threadId: string): void {
  const file = threadFileOf(dataRoot, entryId, threadId);
  withThreadLock(file, () => {
    writeJsonFile(markerFileOf(dataRoot, entryId, threadId), { threadId });
    mkdirSync(`${file}.deleted`, { recursive: true, mode: 0o700 });
    rmSync(file, { force: true });
  });
}

function markerFileOf(dataRoot: string, entryId: string, threadId: string): string {
  return path.join(threadDirOf(dataRoot, entryId), `${threadBaseName(threadId)}${MARKER_SUFFIX}`);
}

// Marker presence fences even malformed files and dangling symlinks. Only ENOENT means absence.
function hasDeletionMarker(file: string): boolean {
  for (const marker of [`${file}${INTENT_SUFFIX}`, file.replace(/\.json$/, MARKER_SUFFIX), `${file}.deleted`]) {
    try {
      lstatSync(marker);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

// Atomic mkdir is the per-thread cross-process gate. Never steal a stale lock: offline recovery must first stop
// all owners. No waiting or in-memory lock. Assumes filesystem mkdir/rename atomicity, not power-loss durability.
function withThreadLock<T>(file: string, operation: () => T): T {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new BridgeThreadConflict("The thread's state is busy or its lock needs recovery. Retry after the operation finishes; stale locks require offline recovery.");
    }
    throw error;
  }
  try { return operation(); }
  finally { rmdirSync(lock); }
}

function writeJsonFile(file: string, value: unknown): void {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

// Only a missing file is no state. Anything else that is there is reported, never replaced by the next write.
function readStateFile(file: string, entryId: string): BridgeThreadState | undefined {
  const label = `threads/${entryId}/${path.basename(file)}`;
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    let code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // A link to a missing file is still an entry: replacing it would lose the state it points to.
      try { lstatSync(file); code = "a link to a missing file"; }
      catch (missing) { if ((missing as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw missing; }
    }
    throw new BridgeThreadStateError(`The thread's saved state (${label} in the bridge data folder) cannot be read (${typeof code === "string" ? code : "unknown error"}). ` +
      "It was not replaced: restore access to it, or move it aside to start the thread again.", "unreadable");
  }
  const corrupt = (): BridgeThreadStateError => new BridgeThreadStateError(`The thread's saved state (${label} in the bridge data folder) is not a valid ` +
    `${SCHEMA} state of entry ${entryId}. It was not replaced: restore it from a backup, or move it aside to start the thread again.`, "corrupt");
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { throw corrupt(); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw corrupt();
  const own = (name: string): unknown => Object.hasOwn(value as object, name) ? (value as Record<string, unknown>)[name] : undefined;
  const revision = own("revision");
  const state = own("state");
  const history = own("history");
  if (own("schema") !== SCHEMA || own("entryId") !== entryId || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw corrupt();
  if (state !== "native" && state !== "save" && state !== "replay") throw corrupt();
  if (!Array.isArray(history) || !history.every(isTurn)) throw corrupt();
  const updatedAt = own("updatedAt");
  return {
    schema: SCHEMA, entryId, revision, state, previous: (own("previous") ?? null) as JsonValue | null,
    history, updatedAt: typeof updatedAt === "string" ? updatedAt : ""
  };
}

function isTurn(value: unknown): value is BridgeTurn {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const role = Object.hasOwn(value, "role") ? (value as { role: unknown }).role : undefined;
  return (role === "user" || role === "assistant") && Object.hasOwn(value, "content");
}
