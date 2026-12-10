// R02: the only path that changes managed deployment authority on disk. Each accepted R01 step is persisted
// through an exclusive unique temp, file fsync, atomic rename, leaf and ancestor directory fsyncs; every
// lifecycle effect first renews that barrier on the exact current record. No asynchronous work runs under the
// short record lock. Credentials are installed beside the record and only their reference/digest enters it.

import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { step } from "./deployment-step.js";
import type { Envelope, Epoch, Fact, Outcome, RecordState } from "./deployment-authority.js";
import { DEFAULT_RESOURCE_PREFIX, LocalDeployError, MANAGED_RECORD_SCHEMA, decodeLegacyRecord, decodeManagedRecord, encodeManagedRecord, isManagedRecord,
  localNames, lockLocalRecord, recordDirectory, validControlCredential, type LegacySource, type ManagedRecordFile } from "./local-record.js";

/** Synchronous filesystem seam; tests inject faults at each durability cut. */
export interface DurableIo {
  mkdir(directory: string): void;
  open(file: string, flags: "r" | "wx", mode?: number): number;
  write(fd: number, data: Uint8Array): number;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  link(existing: string, created: string): void;
  unlink(file: string): void;
  /** undefined only for ENOENT. */
  read(file: string): Buffer | undefined;
}
const controlField = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
const errorCode = (error: unknown) => error instanceof Error && Object.hasOwn(error, "code") ? (error as NodeJS.ErrnoException).code : undefined;
export const nodeDurableIo: DurableIo = {
  mkdir: directory => mkdirSync(directory, { mode: 0o700 }),
  open: (file, flags, mode) => openSync(file, flags, mode),
  write: (fd, data) => writeSync(fd, data),
  fsync: fd => fsyncSync(fd),
  close: fd => closeSync(fd),
  rename: (from, to) => renameSync(from, to),
  link: (existing, created) => linkSync(existing, created),
  unlink: file => rmSync(file, { force: true }),
  read: file => { try { return readFileSync(file); } catch (error) { if (errorCode(error) === "ENOENT") return undefined; throw error; } }
};

export const RECORD_FILE = "deployment.json";
export const SYNCED = ["current-file", "leaf", "all-ancestors"] as const;
/** Renewed durability of the exact current record; facts for the egress gate, never a grant by itself. */
export interface DurableBarrier { readonly h: number; readonly fence: number; readonly scope: string; readonly epoch: Epoch; readonly synced: typeof SYNCED }

function eq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && eq(Reflect.get(a, k), Reflect.get(b, k)));
}
function syncPath(io: DurableIo, target: string): void {
  const fd = io.open(target, "r");
  try { io.fsync(fd); } finally { io.close(fd); }
}
/** Canonical root, then .omega, deploy, local and the leaf; mkdir success or prior existence is never durability evidence. */
function hierarchy(root: string, name: string): string[] {
  localNames(DEFAULT_RESOURCE_PREFIX, name);
  const canonical = realpathSync(root), directories = [canonical];
  for (const part of path.relative(canonical, recordDirectory(canonical, name)).split(path.sep)) directories.push(path.join(directories.at(-1)!, part));
  return directories;
}
/** The leaf, then every ancestor entry up to the canonical root, on every call. */
function syncHierarchy(io: DurableIo, directories: readonly string[]): void {
  for (const directory of [...directories].reverse()) syncPath(io, directory);
}
/** Create each missing directory and fsync its parent, even when another lock already created it. */
export function establishHierarchy(root: string, name: string, io: DurableIo = nodeDurableIo): string[] {
  const directories = hierarchy(root, name);
  for (let i = 1; i < directories.length; i += 1) {
    try { io.mkdir(directories[i]!); } catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    syncPath(io, directories[i - 1]!);
  }
  syncPath(io, directories.at(-1)!);
  return directories;
}

function writeAll(io: DurableIo, fd: number, data: Uint8Array): void {
  for (let offset = 0; offset < data.length;) {
    const written = io.write(fd, data.subarray(offset));
    if (!Number.isSafeInteger(written) || written <= 0) throw new LocalDeployError("Short durable write.");
    offset += written;
  }
}
/** Complete exclusive temp in the same directory, fsynced and closed before it can become visible. */
function stageTemp(io: DurableIo, directory: string, prefix: string, data: Uint8Array): string {
  const temp = path.join(directory, `.${prefix}.${process.pid}.${randomUUID()}.tmp`), fd = io.open(temp, "wx", 0o600);
  try {
    try { writeAll(io, fd, data); io.fsync(fd); } finally { io.close(fd); }
  } catch (error) { io.unlink(temp); throw error; }
  return temp;
}
function persist(io: DurableIo, directories: readonly string[], file: ManagedRecordFile): void {
  const leaf = directories.at(-1)!, temp = stageTemp(io, leaf, RECORD_FILE, Buffer.from(encodeManagedRecord(file)));
  try { io.rename(temp, path.join(leaf, RECORD_FILE)); } catch (error) { io.unlink(temp); throw error; }
  // A failure from here leaves a visible but undurable record: only a later successful barrier may admit an effect.
  syncHierarchy(io, directories);
}
function readManaged(io: DurableIo, leaf: string): ManagedRecordFile | undefined {
  const bytes = io.read(path.join(leaf, RECORD_FILE));
  return bytes === undefined ? undefined : decodeManagedRecord(bytes.toString("utf8"));
}
function locked<T>(root: string, name: string, io: DurableIo, run: (directories: string[], current: ManagedRecordFile | undefined) => T): T {
  const directories = establishHierarchy(root, name, io), release = lockLocalRecord(directories.at(-1)!);
  try { return run(directories, readManaged(io, directories.at(-1)!)); } finally { release(); }
}
function required(current: ManagedRecordFile | undefined): ManagedRecordFile {
  if (!current) throw new LocalDeployError("No managed deployment record.");
  return current;
}

/** No authority yet: the empty managed seed bound to this deployment and allocation anchor. */
export function seedAuthority(name: string, epoch: Epoch): RecordState {
  return { h: 0, fence: 0, scope: name, phase: "none", mode: "managed", epoch, admission: { generation: epoch.floor, owner: null }, active: null,
    launch: null, request: null, requests: [], receipts: [], slots: [], purpose: null, history: [], usedKeys: [], legacy: null, seal: null, certificate: null, last: null };
}

/** Exclusive creation of an empty managed record; any existing record, legacy or managed, is refused. */
export function createManagedRecord(root: string, name: string, epoch: Epoch, io: DurableIo = nodeDurableIo): ManagedRecordFile {
  return locked(root, name, io, (directories) => {
    if (io.read(path.join(directories.at(-1)!, RECORD_FILE)) !== undefined) throw new LocalDeployError("Deployment record already exists.");
    if (controlField(epoch, "deployment") !== name) throw new LocalDeployError("Allocation anchor names another deployment.");
    const file: ManagedRecordFile = { schema: MANAGED_RECORD_SCHEMA, authority: seedAuthority(name, epoch), ordinary: null };
    persist(io, directories, file);
    return file;
  });
}

/** Only R01 dispatch changes managed authority. Initial legacy import has its own gated entry point. */
export function transition(root: string, name: string, event: Envelope, io: DurableIo = nodeDurableIo): Outcome {
  return locked(root, name, io, (directories, current) => {
    const file = required(current), outcome = step(file.authority, event);
    // Judge the initial import by its effect, not by a caller-visible kind: only the gated importer installs legacy facts.
    if (outcome.status === "ACCEPT" && file.authority.legacy === null && outcome.record.legacy !== null) return { status: "REJECT", record: file.authority, intents: [] };
    if (outcome.status === "ACCEPT") persist(io, directories, { ...file, authority: outcome.record });
    return outcome;
  });
}

/** Revalidate the exact current H/E/scope and fsync file, leaf and every ancestor again; bytes and H never change. */
export function renewBarrier(root: string, name: string, expected: { readonly h: number; readonly fence: number; readonly scope: string }, io: DurableIo = nodeDurableIo): DurableBarrier {
  return locked(root, name, io, (directories, current) => {
    const a = required(current).authority;
    if (a.h !== controlField(expected, "h") || a.fence !== controlField(expected, "fence") || a.scope !== controlField(expected, "scope")) {
      throw new LocalDeployError("Stale managed deployment record.");
    }
    syncPath(io, path.join(directories.at(-1)!, RECORD_FILE));
    syncHierarchy(io, directories);
    return { h: a.h, fence: a.fence, scope: a.scope, epoch: a.epoch, synced: SYNCED };
  });
}
/** A lifecycle effect runs only after its own renewed barrier; a failed barrier never reaches the effect. */
export async function withDurableBarrier<T>(root: string, name: string, expected: { readonly h: number; readonly fence: number; readonly scope: string },
  effect: (barrier: DurableBarrier) => Promise<T>, io: DurableIo = nodeDurableIo): Promise<T> {
  return effect(renewBarrier(root, name, expected, io));
}

/** Ordinary metadata only in none/ordinary under H-CAS; all managed history and tombstone fields stay byte-identical. */
export function writeOrdinaryMetadata(root: string, name: string, expectedH: number, metadata: Fact, io: DurableIo = nodeDurableIo): ManagedRecordFile {
  return locked(root, name, io, (directories, current) => {
    const file = required(current), a = file.authority;
    if (a.mode !== "ordinary" || a.phase !== "none" || a.h !== expectedH) throw new LocalDeployError("Ordinary metadata changes only in settled ordinary mode at the current revision.");
    if (eq(file.ordinary, metadata)) return file;
    const next: ManagedRecordFile = { ...file, authority: { ...a, h: a.h + 1 }, ordinary: metadata };
    persist(io, directories, next);
    return next;
  });
}

export interface LegacyImport {
  /** Digest of the schema-1 bytes the external migration gate was established over. */
  readonly sourceDigest: string;
  readonly epoch: Epoch;
  readonly pass: string;
  /** Gate, closure, inventory and observation for the seed; source must be the decoded one passed in. */
  readonly evidence: (seed: RecordState, source: LegacySource) => Fact;
}
/** One-time L: decode only real schema-1 fields under the record lock, then dispatch. Retry after success is UNCHANGED. */
export function importLegacyRecord(root: string, name: string, input: LegacyImport, io: DurableIo = nodeDurableIo): Outcome {
  const directories = establishHierarchy(root, name, io), leaf = directories.at(-1)!, release = lockLocalRecord(leaf);
  try {
    const bytes = io.read(path.join(leaf, RECORD_FILE)), digest = controlField(input, "sourceDigest"), pass = controlField(input, "pass");
    const epoch = structuredClone(controlField(input, "epoch")) as Epoch;
    if (controlField(epoch, "deployment") !== name || typeof pass !== "string") throw new LocalDeployError("Allocation anchor names another deployment.");
    // Old deletion already completed: no positive authority survives to import.
    if (bytes === undefined) throw new LocalDeployError("No legacy deployment record to import.");
    if (isManagedRecord(bytes)) {
      const a = decodeManagedRecord(bytes.toString("utf8")).authority;
      if (a.legacy === null || controlField(a.legacy, "digest") !== digest || !eq(a.epoch, epoch)) throw new LocalDeployError("Managed deployment record already holds other authority.");
      // A retry after a post-rename cut re-establishes durability before reporting success.
      syncPath(io, path.join(leaf, RECORD_FILE));
      syncHierarchy(io, directories);
      return { status: "UNCHANGED", record: a, intents: [] };
    }
    const source = decodeLegacyRecord(bytes, epoch);
    if (source.digest !== digest) throw new LocalDeployError("Legacy record changed after the migration gate.");
    const seed = seedAuthority(name, epoch), build = controlField(input, "evidence");
    if (typeof build !== "function") throw new LocalDeployError("Missing legacy import evidence.");
    // The callback sees copies; the binding below compares against the bytes' own decode.
    const outcome = step(seed, { h: seed.h, fence: seed.fence, scope: seed.scope, pass, kind: "legacy-import",
      evidence: (build as LegacyImport["evidence"])(structuredClone(seed), structuredClone(source)) });
    // The decoded bytes, never the caller, supply the imported facts.
    if (outcome.status !== "ACCEPT" || !eq(outcome.record.legacy, source)) return { status: "REJECT", record: seed, intents: [] };
    persist(io, directories, { schema: MANAGED_RECORD_SCHEMA, authority: outcome.record, ordinary: null });
    return outcome;
  } finally { release(); }
}

/** Complete temp, file fsync, atomic no-replace link, directory fsyncs. An existing complete final is adopted, never overwritten. */
export function installCredential(root: string, name: string, reference: string, credential: string, io: DurableIo = nodeDurableIo): { reference: string; digest: string } {
  if (typeof reference !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(reference)) throw new LocalDeployError("Invalid credential reference.");
  validControlCredential(credential);
  const directories = establishHierarchy(root, name, io), leaf = directories.at(-1)!, final = path.join(leaf, `credential-${reference}`);
  const temp = stageTemp(io, leaf, `credential-${reference}`, Buffer.from(credential));
  try {
    try { io.link(temp, final); } catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  } finally { io.unlink(temp); }
  const installed = io.read(final)?.toString("utf8") ?? "";
  try { validControlCredential(installed); } catch { throw new LocalDeployError("Existing credential is incomplete; it is never overwritten."); }
  syncHierarchy(io, directories);
  return { reference, digest: createHash("sha256").update(installed).digest("hex") };
}
