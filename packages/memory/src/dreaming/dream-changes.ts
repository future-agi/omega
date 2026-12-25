import { closeSync, constants, fsyncSync, openSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { ownField } from "../internal/own-fields.js";
import { writeFileAtomically } from "../memory-file-lock.js";
import { writeChecked } from "../store-folder-check.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord, MemoryScope } from "../types.js";
import { isThere } from "./dream-lock-owner.js";
import {
  asDreamWrite,
  type DreamChangeKind,
  type DreamWrite,
  dreamOfThisWrite,
} from "./dream-write.js";
import { type DreamCycleOptions, DreamingError, type DreamUndoSnapshot } from "./types.js";

/**
 * What a running dream changes, noted before it is changed. A finished dream saves its receipt and drops this; a dream that was stopped leaves it, and
 * it is then all a rollback needs. Each dream has a folder of its own beside the undo copies, sealed like them, with one file per change.
 *
 * A note is written inside the store's write lock, with the record as the lock finds it and the hash of what the dream makes of it. That is why the
 * undo can tell a change of the dream from one somebody else made, and why no copy is written of a memory that was erased: the erase takes the same
 * lock, and removes the copies written before it.
 */

export interface DreamChangesHeader {
  readonly dreamId: string;
  readonly startedAt: string;
  readonly trigger?: DreamCycleOptions["trigger"];
  readonly actorId?: string;
  readonly scope?: MemoryScope;
  readonly maxCostUsd: number;
  readonly maxTokens: number;
  readonly recordCount: number;
  readonly tokenEstimate: number;
  readonly priorStateSha256: string;
  readonly priorErasedRecordIds: readonly string[];
  readonly storeFilePath?: string;
}

/** One note. The first about a record holds its copy, unless the dream made that record; `afterSha256` is what the dream makes of it. */
interface DreamChangeNote {
  readonly id: string;
  readonly kind: DreamChangeKind;
  readonly before?: MemoryRecord;
  readonly afterSha256?: string;
  /** Of a store that does not ask: the record is removed. */
  readonly gone?: true;
}

/** Everything a dream did to one record. */
export interface DreamChange {
  /** The last kind of change. */
  readonly kind: DreamChangeKind;
  /** The record before the dream; absent for one the dream made. */
  readonly before?: MemoryRecord;
  /** Every state the dream gave it, the last one last. */
  readonly afterSha256: readonly string[];
  readonly gone?: true;
}

/** Where the folders are, and how the undo copies beside them are sealed. */
export interface DreamChangesFiles {
  readonly dir: string;
  /** Throws when the directory of `dir` was replaced: called right before each write, with its folder held, and each removal, and right after each read. */
  refuseMoved(operation: "read" | "write" | "erase"): void;
  /** Read the key, for notes that are written where nothing can be awaited. */
  sealer(): Promise<(plain: string) => string>;
  unseal(raw: string, filePath: string): Promise<unknown>;
}

const SUFFIX = ".open";
const HEADER = "header.enc";
const NOTE = /^\d{8}\.enc$/u;

function folderName(dreamId: string): string {
  return `${dreamId.replace(/[^A-Za-z0-9._-]/g, "_")}${SUFFIX}`;
}

function changesOf(notes: readonly DreamChangeNote[]): ReadonlyMap<string, DreamChange> {
  const changes = new Map<string, DreamChange>();
  for (const { id, kind, before, afterSha256, gone } of notes) {
    const known = changes.get(id);
    const first = known === undefined ? before : known.before;
    changes.set(id, {
      kind,
      ...(first !== undefined ? { before: first } : {}),
      afterSha256: [
        ...(known?.afterSha256 ?? []),
        ...(afterSha256 !== undefined ? [afterSha256] : []),
      ],
      ...(gone === true ? { gone } : {}),
    });
  }
  return changes;
}

/** A dream that has to be undoable stops here. `dreamId`: not all of it could be taken back, so a rollback of that dream has to finish it. */
export function dreamUndoTooLarge(dreamId?: string): DreamingError {
  return new DreamingError(
    "DREAM_UNDO_TOO_LARGE",
    `The dream was stopped: it would change more memories than one undo can hold (4 MiB). ${
      dreamId === undefined
        ? "The memories are as they were before it."
        : `Not everything it had changed could be taken back; roll back dream "${dreamId}" to finish that.`
    }`,
    dreamId === undefined ? undefined : { dreamId },
  );
}

export class DreamChanges implements DreamWrite {
  private readonly notes: DreamChangeNote[] = [];
  private readonly folder: string | undefined;
  /** Each record as the dream last saw or left it. */
  private readonly seen = new Map<string, string>();
  private readonly noted = new Set<string>();
  private readonly made = new Set<string>();
  private bytes = 0;
  private started = false;
  private seal: ((plain: string) => string) | undefined;
  /** Records that must still be as the dream saw them for the write that runs now. */
  private needed: readonly string[] = [];
  private failure: { readonly error: unknown } | undefined;

  constructor(
    readonly header: DreamChangesHeader,
    prior: Iterable<MemoryRecord>,
    private readonly sha256: (record: MemoryRecord) => string,
    private readonly files?: DreamChangesFiles,
    /** The most the copies may add up to; without it a dream runs on and has no undo in the end. */
    private readonly maxBytes?: number,
    /** Records whose digest is known already, with it. */
    seen: Iterable<readonly [id: string, sha256: string]> = [],
  ) {
    this.folder =
      files === undefined ? undefined : path.join(files.dir, folderName(header.dreamId));
    for (const record of prior) this.seen.set(record.id, sha256(record));
    for (const [id, digest] of seen) this.seen.set(id, digest);
  }

  /**
   * Run one write of the dream. The store asks {@link change} about each record inside its lock. `needed`: other records the write is made from, or
   * that it relies on; when one of them has changed, it is not made.
   */
  async write<T>(work: () => Promise<T>, needed: readonly string[] = []): Promise<T> {
    await this.start();
    this.seal = await this.files?.sealer();
    this.needed = needed;
    this.failure = undefined;
    try {
      const done = await asDreamWrite(this, work);
      if (this.failure === undefined) return done;
    } catch (error) {
      if (this.failure === undefined) throw error;
    }
    throw (this.failure as { readonly error: unknown }).error; // also when a sweep over many records went on after it
  }

  change(...[kind, current, next, held]: Parameters<DreamWrite["change"]>): boolean {
    const id = current?.id ?? (kind === "add" ? next?.id : undefined);
    if (id === undefined) return false;
    if (current !== undefined && this.seen.get(id) !== this.sha256(current)) return false;
    if (!this.neededAsSeen(held)) return false;
    try {
      this.note(id, kind, current, next);
    } catch (error) {
      this.failure ??= { error };
      throw error;
    }
    return true;
  }

  get neededIds(): readonly string[] {
    return this.needed;
  }

  neededAsSeen(held: Parameters<DreamWrite["change"]>[3]): boolean {
    return this.needed.every((id) => {
      const record = held.get(id);
      return (
        !this.seen.has(id) || (record !== undefined && this.sha256(record) === this.seen.get(id))
      );
    });
  }

  /** For a store that does not ask: what the change just made left of `id`. */
  done(kind: DreamChangeKind, id: string, record?: MemoryRecord): void {
    if (kind === "add" && this.seen.has(id)) return; // the store put it into a record it already had
    this.note(id, kind, undefined, record, record === undefined);
  }

  /** The hash of `id` as the dream left it, when the dream changed it. */
  leftSha256(id: string): string | undefined {
    return this.noted.has(id) ? this.seen.get(id) : undefined;
  }
  /** Whether the dream made the record. */
  added(id: string): boolean {
    return this.made.has(id);
  }

  changes(): ReadonlyMap<string, DreamChange> {
    return changesOf(this.notes);
  }

  get changed(): boolean {
    return this.notes.length > 0;
  }

  /** Whether `folder` holds the notes of this dream. */
  owns(folder: string): boolean {
    return this.folder === folder;
  }

  async drop(): Promise<void> {
    if (this.files !== undefined && this.folder !== undefined && this.started)
      await remove(this.files, this.folder);
  }

  private async start(): Promise<void> {
    if (this.started) return;
    if (this.files !== undefined && this.folder !== undefined) {
      this.files.refuseMoved("write");
      await mkdir(this.files.dir, { recursive: true });
      await remove(this.files, this.folder);
      await mkdir(this.folder);
      const header = (await this.files.sealer())(JSON.stringify(this.header));
      const files = this.files;
      const file = path.join(this.folder, HEADER);
      await writeChecked(
        () => files.refuseMoved("write"),
        () => writeFileAtomically(file, header),
      );
    }
    this.started = true;
  }

  private note(
    id: string,
    kind: DreamChangeKind,
    current: MemoryRecord | undefined,
    next: MemoryRecord | undefined,
    gone = false,
  ): void {
    const copy = current !== undefined && !this.noted.has(id);
    if (copy && this.maxBytes !== undefined) {
      this.bytes += Buffer.byteLength(JSON.stringify(current), "utf8");
      if (this.bytes > this.maxBytes) throw dreamUndoTooLarge();
    }
    const afterSha256 = next === undefined ? undefined : this.sha256(next);
    const note: DreamChangeNote = {
      id,
      kind,
      ...(copy ? { before: structuredClone(current) } : {}),
      ...(afterSha256 !== undefined ? { afterSha256 } : {}),
      ...(gone ? { gone } : {}),
    };
    if (this.folder !== undefined && this.seal !== undefined) {
      const sealed = this.seal(JSON.stringify(note));
      this.files?.refuseMoved("write");
      writeNote(
        path.join(this.folder, `${String(this.notes.length + 1).padStart(8, "0")}.enc`),
        sealed,
      );
    }
    this.notes.push(note);
    this.noted.add(id);
    if (kind === "add") this.made.add(id);
    if (afterSha256 !== undefined) this.seen.set(id, afterSha256);
  }
}

type Write = (...given: never[]) => Promise<unknown>;

/**
 * `store`, which does not ask a dream, asked for: each write of the dream reads the record right before it and says what it left right after. What
 * somebody does between those steps is not seen, as with everything else such a store does.
 */
export function askingStore(store: MemoryStore, dream: DreamChanges): MemoryStore {
  const inner = store as unknown as Record<string, Write | undefined>;
  const read = async (ids: readonly string[]): Promise<ReadonlyMap<string, MemoryRecord>> => {
    const held = new Map<string, MemoryRecord>();
    for (const id of ids) {
      const record = (await inner["get"]?.call(store, id as never)) as MemoryRecord | undefined;
      if (record !== undefined) held.set(id, record);
    }
    if (held.size === new Set(ids).size) return held;
    const all = await store.list(undefined, { allTenants: true });
    return new Map(all.map((record) => [record.id, record]));
  };
  const changing =
    (name: string, refused: undefined | false) =>
    async (id: string, ...given: never[]): Promise<unknown> => {
      const erases = name === "delete" && ownField(given[0] ?? {}, "redactContent") === true;
      const kind =
        name === "tombstone" ? name : name !== "delete" ? "update" : erases ? "erase" : "purge";
      const held = await read([id, ...dream.neededIds]);
      if (!dream.change(kind, held.get(id), undefined, held)) return refused;
      const done = await inner[name]!.call(store, id as never, ...given);
      if (done !== undefined && done !== false)
        dream.done(kind, id, kind === "update" ? (done as MemoryRecord) : undefined);
      return done;
    };
  const writes: Record<string, unknown> = {
    put: async (...given: Parameters<MemoryStore["put"]>) => {
      if (!dream.neededAsSeen(await read(dream.neededIds)))
        throw new Error("A memory this one is made from has changed since the dream read it.");
      const saved = await store.put(...given);
      dream.done("add", saved.id, saved);
      return saved;
    },
    update: changing("update", undefined),
    applyTemporalEnvelope: changing("applyTemporalEnvelope", undefined),
    tombstone: changing("tombstone", undefined),
    delete: changing("delete", false),
  };
  // Not over the store itself: a Proxy has to answer with the very value of a member that can never change, and a program's own store may have such members.
  return new Proxy(Object.create(Object.getPrototypeOf(store) as object | null) as MemoryStore, {
    get(_target, name) {
      const own: unknown = Reflect.get(store, name, store);
      if (typeof own !== "function") return own;
      return (typeof name === "string" ? ownField(writes, name) : undefined) ?? own.bind(store);
    },
    has: (_target, name) => Reflect.has(store, name),
    getOwnPropertyDescriptor(_target, name) {
      const own = Reflect.getOwnPropertyDescriptor(store, name);
      return own === undefined ? undefined : { ...own, configurable: true };
    },
    ownKeys: () => Reflect.ownKeys(store),
  });
}

/** On disk before it returns, or not there. A process that is killed meanwhile leaves a part of it, and has then not changed anything after it. */
function writeNote(file: string, text: string): void {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = openSync(file, flags, 0o600);
  try {
    writeFileSync(handle, text);
    fsyncSync(handle);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  } finally {
    closeSync(handle);
  }
}

async function remove(files: DreamChangesFiles, entry: string): Promise<void> {
  files.refuseMoved("erase");
  await rm(entry, { recursive: true, force: true });
}

async function entries(files: DreamChangesFiles, dir: string): Promise<readonly string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  } finally {
    files.refuseMoved("read");
  }
}

/** Whether a file that could not be read is cut or changed; a missing key says nothing about the file. */
export function damagedDreamFile(error: unknown): boolean {
  return error instanceof SyntaxError || ownField(error, "code") === "sealed_damaged";
}

/** What `filePath` holds: `undefined` when it is not there, and `"damaged"` for one that is cut or changed. */
async function readEntry(files: DreamChangesFiles, filePath: string): Promise<unknown> {
  try {
    return await files.unseal(await readFile(filePath, "utf8"), filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (damagedDreamFile(error)) return "damaged";
    throw error;
  } finally {
    files.refuseMoved("read");
  }
}

function noteOf(value: unknown): DreamChangeNote | undefined {
  if (value === null || typeof value !== "object") return undefined;
  return typeof ownField(value, "id") === "string" ? (value as DreamChangeNote) : undefined;
}

/** The dreams that left their changes behind, newest first. A folder that cannot be read is not a dream anybody can roll back, so it is left out. */
export async function openDreamChanges(
  files: DreamChangesFiles,
): Promise<readonly DreamChangesHeader[]> {
  const found: DreamChangesHeader[] = [];
  for (const name of await entries(files, files.dir)) {
    if (!name.endsWith(SUFFIX)) continue;
    const header = (await readEntry(files, path.join(files.dir, name, HEADER)).catch(
      () => undefined,
    )) as DreamChangesHeader | undefined;
    if (
      typeof header?.dreamId === "string" &&
      folderName(header.dreamId) === name &&
      typeof header.startedAt === "string"
    )
      found.push(header);
  }
  files.refuseMoved("read"); // a header that could not be read was left out above
  return found.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
}

/** What a stopped dream did. A note that is cut or changed is left out: the last one is of a change that was never made, any other cannot be undone. */
export async function readDreamChanges(
  files: DreamChangesFiles,
  dreamId: string,
): Promise<ReadonlyMap<string, DreamChange>> {
  const folder = path.join(files.dir, folderName(dreamId));
  const notes: DreamChangeNote[] = [];
  for (const name of await entries(files, folder)) {
    const note = NOTE.test(name)
      ? noteOf(await readEntry(files, path.join(folder, name)))
      : undefined;
    if (note !== undefined) notes.push(note);
  }
  return changesOf(notes);
}

export async function dropDreamChanges(files: DreamChangesFiles, dreamId: string): Promise<void> {
  await remove(files, path.join(files.dir, folderName(dreamId)));
}

/** How long a file may be half written by a process that is there. */
const HALF_WRITTEN_MS = 200;
/** After this a temporary file is of a write that was stopped. */
const LEFT_TEMP_MS = 60_000;

/** Remove what stopped writes left in `dir`: temporary files whose process is gone, or that are old. The name holds the process id. */
async function removeLeftTemps(files: DreamChangesFiles, dir: string, prefix = ""): Promise<void> {
  const left = async (name: string): Promise<boolean> => {
    const pid = Number(/\.(\d+)\.\d+\.[0-9a-f]+\.tmp$/u.exec(name)?.[1]);
    const written = (await stat(path.join(dir, name)).catch(() => undefined))?.mtimeMs;
    if (written === undefined) return false;
    if (Date.now() - written > LEFT_TEMP_MS) return true;
    // This process may have the id of one that was stopped before it, as in a container.
    return pid === process.pid ? written < Date.now() - process.uptime() * 1_000 : !isThere(pid);
  };
  const found: string[] = [];
  for (const name of await entries(files, dir))
    if (name.startsWith(prefix) && name.endsWith(".tmp") && (await left(name))) found.push(name);
  if (found.length === 0) return;
  await wait(HALF_WRITTEN_MS); // a process of another machine or container may be about to rename it
  for (const name of found) await remove(files, path.join(dir, name));
}

/**
 * Remove every copy of the records in `gone`, which were erased or trimmed. A dream that removes a record itself keeps its copy, for its undo. A file
 * that cannot be read may hold such a record, so it goes too; so does what a stopped write left.
 */
export async function eraseFromDreamChanges(
  files: DreamChangesFiles,
  gone: ReadonlySet<string>,
): Promise<void> {
  const dream = dreamOfThisWrite();
  await removeLeftTemps(files, files.dir);
  await removeLeftTemps(files, path.dirname(files.dir), `${path.basename(files.dir, ".undo")}.`); // of the receipts, which are beside the folder
  for (const name of await entries(files, files.dir)) {
    const folder = path.join(files.dir, name);
    if (!name.endsWith(SUFFIX) || (dream instanceof DreamChanges && dream.owns(folder))) continue;
    for (const entry of await entries(files, folder)) {
      if (!NOTE.test(entry)) continue;
      const filePath = path.join(folder, entry);
      let note = await readEntry(files, filePath);
      if (note === "damaged") {
        await wait(HALF_WRITTEN_MS);
        note = await readEntry(files, filePath);
      }
      if (note !== undefined && gone.has(noteOf(note)?.id ?? "")) await remove(files, filePath);
      else if (note === "damaged") await remove(files, filePath);
    }
  }
}

/** What the store says now, for the undo of a dream that did not finish. */
export interface DreamStoreNow {
  readonly records: readonly MemoryRecord[];
  readonly erasureCounts: ReadonlyMap<string, number> | undefined;
  /** Whether it was the dream that removed `id`, and nobody has erased it since. */
  removedByDream(id: string, change: DreamChange): boolean;
  sha256(record: MemoryRecord): string;
}

/**
 * The undo of a dream that did not finish; `undefined` when nothing of it is left. It takes back only what is still as the dream left it. A record that
 * somebody changed or removed since is named in `updatedRecordIds` without a copy, which is how a rollback learns to leave it and say so.
 */
export function undoOfDreamChanges(
  header: DreamChangesHeader,
  changes: ReadonlyMap<string, DreamChange>,
  now: DreamStoreNow,
): DreamUndoSnapshot | undefined {
  const current = new Map(now.records.map((record) => [record.id, record]));
  const priorRecords: MemoryRecord[] = [];
  const addedRecordIds: string[] = [];
  const updatedRecordIds: string[] = [];
  const tombstonedRecordIds: string[] = [];
  const purgedRecordIds: string[] = [];
  const erasedByDreamRecordIds: string[] = [];
  const updatedRecordAfterSha256: Record<string, string> = {};
  const erasedByDreamCounts: Record<string, number> = {};
  for (const [id, change] of changes) {
    const { kind, before, afterSha256 } = change;
    const record = current.get(id);
    if (record !== undefined) {
      const sha256 = now.sha256(record);
      if (before !== undefined && sha256 === now.sha256(before)) continue; // not changed yet, or taken back already
      if (!afterSha256.includes(sha256)) {
        updatedRecordIds.push(id);
        continue;
      }
      updatedRecordAfterSha256[id] = sha256;
      if (before === undefined) addedRecordIds.push(id);
      else updatedRecordIds.push(id);
    } else if (before === undefined) {
      continue; // made by the dream and gone
    } else if (kind === "tombstone") {
      tombstonedRecordIds.push(id);
      const last = afterSha256.at(-1);
      updatedRecordAfterSha256[id] = last ?? now.sha256(before);
    } else if ((kind === "purge" || kind === "erase") && now.removedByDream(id, change)) {
      purgedRecordIds.push(id);
      if (kind === "erase") {
        erasedByDreamRecordIds.push(id);
        const count = now.erasureCounts?.get(id);
        if (count !== undefined) erasedByDreamCounts[id] = count;
      }
    } else {
      updatedRecordIds.push(id);
      continue;
    }
    if (before !== undefined) priorRecords.push(before);
  }
  // A store that does not ask can be stopped between making a record and saying so. One that nobody has changed since is the dream's all the same.
  for (const record of now.records) {
    if (record.metadata?.["dreamId"] !== header.dreamId || changes.has(record.id)) continue;
    if (record.createdAt === record.updatedAt) addedRecordIds.push(record.id);
    else updatedRecordIds.push(record.id);
  }
  if (addedRecordIds.length === 0 && priorRecords.length === 0 && updatedRecordIds.length === 0)
    return undefined;
  return {
    capturedAt: header.startedAt,
    priorStateSha256: header.priorStateSha256,
    ...(header.storeFilePath !== undefined ? { storeFilePath: header.storeFilePath } : {}),
    priorRecords,
    addedRecordIds,
    updatedRecordIds,
    tombstonedRecordIds,
    purgedRecordIds,
    updatedRecordAfterSha256,
    priorErasedRecordIds: header.priorErasedRecordIds,
    erasedByDreamRecordIds,
    ...(now.erasureCounts !== undefined ? { erasedByDreamCounts } : {}),
  };
}

/** Whether an undo of {@link undoOfDreamChanges} has anything to put back or remove, and not only records to name. */
export function undoChangesSomething(undo: DreamUndoSnapshot): boolean {
  return undo.addedRecordIds.length > 0 || undo.priorRecords.length > 0;
}
