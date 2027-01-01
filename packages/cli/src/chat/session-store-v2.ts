/**
 * W2-10 — chat session store v2: one file per session record + a derived index + the shared
 * cross-process advisory lock. One concern: durable persistence of chat `DurableRunRecord`s with
 * per-session IO cost O(session), not O(store) — the legacy store was ONE JSON array
 * (`chat-sessions.json`, observed at 185MB) re-written whole on every turn checkpoint. V2 keeps
 * the exact `DurableRunStore` contract (so the fix-pass rebind semantics — `/new`/`/clear` rebind
 * and per-record alias redirects in `session-switch.ts`, keyed by THIS store instance — behave
 * identically) and changes only the layout: `<store>.v2/records/<record-id>.json` (one durable
 * record per file), `<store>.v2/index.json` (derived summary index, always rebuildable from
 * records/), `<store>.v2/migration.json` (one-shot legacy-migration receipt).
 * Fix-pass durability conventions: atomic 0600 tmp+rename writes; corrupt files quarantined to
 * `*.corrupt-<ts>` (kept, never deleted); a corrupt index rebuilds from the record files with a
 * printed proof line. Legacy migration runs on first load, idempotent (skip-existing by record id
 * — never clobbers newer v2 state) and crash-safe (receipt LAST); the legacy file is never touched.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants, mkdirSync, statSync } from "node:fs"; import { access, chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  checkpointDurableRunRecord,
  createDurableRunRecord,
  isDurableRunRecord,
  patchDurableRunRecord,
  withFileStoreLock,
  renameWithRetry,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore,
  type JsonObject,
  type Message
} from "@omega/core";
import { ensureOmegaDirGitignoreFor } from "./omega-dir-gitignore.js"; import { mayClose } from "./omega-dir.js";
import { CHAT_SESSION_USER_METADATA_KEY, sessionUserMatches } from "./chat-user-id.js";
import { chatSessionStoreV2Root } from "./session-store-root.js";
import { chatSessionFirstMessage, chatSessionLastMessage, chatSessionWasCutOff } from "./session-first-message.js";
import { countTranscriptTurns, validCompactedTurns } from "./transcript-turns.js";
import { assertHeldSecretAdmission, createRedactionMemo, knownSecretValues, maskingAhead, sameSecretValues, stringifyRedacted } from "../connect/known-secret-values.js"; import { copyOf, fileMarkNow, isSameFile, type KeptRecord, RecordParts } from "./kept-record.js";
import { ownField } from "../own-fields.js"; import { removeStepsLeft } from "./running-steps.js"; import { emptyRecordOf, erasedChatAt, noteNotesTaken, notesTaken, type NotesTaken } from "./erased-chats.js";

export const CHAT_SESSION_INDEX_PROTOCOL = "omega-chat-session-index/v1" as const;
export const CHAT_SESSION_SEARCH_INDEX_PROTOCOL = "omega-chat-session-search-index/v3" as const;
export const CHAT_SESSION_MIGRATION_PROTOCOL = "omega-chat-session-store-migration/v1" as const;
const STORE_NAME = "chat session store v2";

/** One derived index row per persisted record — identity summaries only, never transcript content. */
export interface ChatSessionIndexEntry {
  readonly id: string;
  /** Actual file name inside `records/` (normally `chatSessionRecordFileName(id)`). */
  readonly file: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Content revision used to keep derived indexes incremental and stale-safe. */
  readonly revision: string;
  /** Bytes in the record file, for callers that need list sizing without opening records. */
  readonly size: number;
  /** When the record file was last written, in ms. A row whose size or time differs from the file's is out of date. */
  readonly mtimeMs?: number;
  /** Number of user-visible turns, including turns folded into compact summaries. */
  readonly turns: number;
  /** `metadata.chatSessionId` — the chat identity `--session <id>` stamps (session-controls contract). */
  readonly chatSessionId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly title?: string;
  /** The picker's label: the first question asked, one bounded line; `""` when there is none. */
  readonly firstMessage: string;
  /** What was asked last, in the same form. A row that an older version wrote has none, so its file is read once more. */
  readonly lastMessage?: string;
  /** Omega was closed in the middle of it. */
  readonly wasCutOff?: boolean;
}

interface ChatSessionIndexFile {
  readonly protocol: typeof CHAT_SESSION_INDEX_PROTOCOL;
  readonly updatedAt: string;
  readonly entries: readonly ChatSessionIndexEntry[];
}

interface ChatSessionSearchIndexEntry {
  readonly file: string;
  readonly revision: string;
  /** The small number that stands for this record in the gram lists. */
  readonly slot: number;
  readonly chatSessionId?: string;
  readonly projectId?: string;
  readonly userId?: string;
}

/**
 * The inverted text index: each lowercased 3-character gram, as itself, maps to the slots of the
 * records containing it. Grams are not hashed (a 3-character input hides nothing) and are stored once,
 * so the file stays near the size of the text it indexes.
 */
interface ChatSessionSearchIndexFile {
  readonly protocol: typeof CHAT_SESSION_SEARCH_INDEX_PROTOCOL;
  readonly updatedAt: string;
  readonly entries: Readonly<Record<string, ChatSessionSearchIndexEntry>>;
  readonly grams: Readonly<Record<string, readonly number[]>>;
}

export interface ChatSessionSearchCandidates {
  readonly records: readonly DurableRunRecord[];
  readonly sessionsSearched: number;
  /** False means the query used the intentionally safe full-scan fallback. */
  readonly indexed: boolean;
}

/** Capability probe (used by session-controls): resolve a chat session id in O(session), not O(store). */
export interface ChatSessionRecordLookup {
  findBySessionId(sessionId: string): Promise<DurableRunRecord | undefined>;
}

/**
 * Capability probe (used by session-controls): a record held in memory until its first write, so a
 * session that ends before any turn leaves nothing on disk. Throws when the store cannot be written.
 */
export interface ChatSessionDeferredCreate {
  createDeferred(run: DurableRunCreate): Promise<DurableRunRecord>;
  /** Whether `id` is a record from {@link createDeferred} that is not written yet. */
  isUnwritten(id: string): boolean;
}

/** Capability probe for list/search surfaces: avoids loading every transcript file. */
export interface ChatSessionIndexLookup {
  listSessionIndexEntries(): Promise<readonly ChatSessionIndexEntry[]>;
  searchCandidates(query: string, projectId?: string, userId?: string): Promise<ChatSessionSearchCandidates>;
}

export interface ChatSessionStoreV2Options {
  /** Receives one-line proof notices (migration, corrupt-index rebuild, quarantines). Default: stderr. */
  readonly notify?: (line: string) => void;
}

export { chatSessionStoreV2Root };

/** Deterministic record-id → file name mapping (collision-proofed with a hash suffix when sanitized). */
export function chatSessionRecordFileName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]+/g, "-");
  return safe === id ? `${safe}.json` : `${safe}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}.json`;
}

/** Derive the index row for a record (mirrors session-controls' metadata key contract). `revision`: {@link recordRevision}, when it is known. */
export function chatSessionIndexEntry(record: DurableRunRecord, revision = recordRevision(record)): Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number } {
  const meta: JsonObject = Object.assign(Object.create(null) as JsonObject, record.metadata ?? {});
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  const userId = typeof meta["userId"] === "string" && meta["userId"].length > 0 ? meta["userId"] : undefined;
  const title = typeof meta["sessionTitle"] === "string" && meta["sessionTitle"].trim().length > 0
    ? meta["sessionTitle"].trim().slice(0, 120)
    : undefined;
  const turns = countTranscriptTurns(indexedTranscript(record));
  const firstMessage = chatSessionFirstMessage(meta["transcript"]) ?? "";
  return {
    id: record.id,
    file: chatSessionRecordFileName(record.id),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision,
    turns: turns.live + turns.summarized,
    firstMessage,
    lastMessage: chatSessionLastMessage(meta["transcript"]) ?? "",
    ...(chatSessionWasCutOff(meta["transcript"]) ? { wasCutOff: true } : {}),
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(title !== undefined ? { title } : {})
  } as Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number };
}

/** A folder of the session store is a symbolic link; the message names it relative to the store's parent. */
export class LinkedChatSessionStoreError extends Error {}

/**
 * Throws when a folder of the store at `root`, or the file an earlier release kept the chats in, is a symbolic link the person did not make. A checked-in `.omega` can carry one, and the store would
 * then read, quarantine (rename), chmod and erase files elsewhere. A person's own link (chats kept on another drive) is followed, as in 1.9.0: git
 * does not track it. So is a link to that file that stays in the repository. The tool-output folder is newer than 1.9.0 and may never be one: nothing is saved in it or erased from it through a link.
 */
export async function refuseLinkedChatSessionStore(root: string): Promise<void> {
  const outputs = path.join(root, TOOL_OUTPUT_DIRECTORY);
  if (omegaLinkCameWithProject(root)) throw linkedByProject(".omega");
  // The single file of an earlier release, whose chats the store copies: `chat-sessions.json` beside `chat-sessions.v2`.
  const legacy = root.replace(/\.v2$/u, "");
  for (const dir of [root, path.join(root, "records"), outputs, `${legacy}.json`, legacy]) {
    const linked = await lstat(dir).then((info) => info.isSymbolicLink(), (error: unknown) => {
      if (isMissingFileError(error)) return false;
      throw error;
    });
    if (!linked || (dir !== outputs && !([legacy, `${legacy}.json`].includes(dir) ? isLinkOfProject(dir) : cameWithUntrustedFolder(dir, process.env, true)))) continue;
    // The folder by its name in `.omega` only: an error message reaches crash reports, a local path never should.
    const name = path.relative(path.dirname(root), dir);
    throw dir === outputs
      ? new LinkedChatSessionStoreError(`chat session store folder ${name} is a symbolic link; refusing to use it. Remove the link to start a fresh store.`)
      : linkedByProject(name);
  }
}

/** A link out of the repository that git tracks, in a folder nobody has trusted: what is behind it is not this project's. */
const isLinkOfProject = (file: string): boolean =>
  cameWithUntrustedFolder(file, process.env, true) && leadsOutOfRepository(file);

/** The names of the record files in `recordsDir`; `others` are such links. A person's own link to a saved chat is followed, as in 1.9.0. */
async function recordFileNames(recordsDir: string): Promise<{ readonly own: string[]; readonly others: string[] }> {
  const files = await readdir(recordsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissingFileError(error)) return [];
    throw error;
  });
  const own: string[] = [], others: string[] = [];
  for (const file of files) {
    if (!file.name.endsWith(".json")) continue;
    (file.isSymbolicLink() && isLinkOfProject(path.join(recordsDir, file.name)) ? others : own).push(file.name);
  }
  return { own, others };
}

/** What a look at the saved chats of a folder may read, without opening the store. */
export interface OwnChatFiles {
  readonly recordsDir: string;
  /** The record files, those behind a link that came with the project left out. */
  readonly names: readonly string[];
  /** The single file an earlier release kept the chats in; absent when it is such a link. */
  readonly legacy?: string;
  /** Set when a link keeps chats out: which one, and both ways on. */
  readonly note?: string;
}

/**
 * The files of the saved chats beside `storePath` that belong to this project. Every list that does not open the store
 * reads them from here, so a cloned project cannot show the chats of another one through a link it brought along.
 */
export async function ownChatFiles(storePath: string): Promise<OwnChatFiles> {
  const root = chatSessionStoreV2Root(storePath);
  const recordsDir = path.join(root, "records");
  const behind = omegaLinkCameWithProject(root)
    ? ".omega"
    : [root, recordsDir].find((dir) => isLink(dir) && cameWithUntrustedFolder(dir, process.env, true));
  if (behind !== undefined) {
    const name = behind === ".omega" ? behind : path.relative(path.dirname(root), behind);
    return { recordsDir, names: [], note: linkedByProject(name).message };
  }
  const { own, others } = await recordFileNames(recordsDir);
  const legacy = path.resolve(storePath);
  const isLegacyOwn = !(isLink(legacy) && isLinkOfProject(legacy));
  const linked = others[0] !== undefined ? path.relative(path.dirname(root), path.join(recordsDir, others[0])) : isLegacyOwn ? undefined : path.basename(legacy);
  return {
    recordsDir,
    names: own,
    ...(isLegacyOwn ? { legacy } : {}),
    ...(linked !== undefined ? { note: linkedByProject(linked).message } : {})
  };
}

function userIdOf(record: DurableRunRecord): string | undefined {
  const value = record.metadata === undefined ? undefined : ownField(record.metadata, CHAT_SESSION_USER_METADATA_KEY);
  return typeof value === "string" ? value : undefined;
}

/** Unwritten records per store root, shared by every instance in this process that opens the same store. */
const PENDING_RECORDS_BY_ROOT = new Map<string, Map<string, DurableRunRecord>>();
/** Per store root: unwritten record id → the record already on disk for the same session that it merged into. */
const ADOPTED_IDS_BY_ROOT = new Map<string, Map<string, string>>();

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function linkedByProject(name: string): LinkedChatSessionStoreError {
  // A chat shows the first 120 characters (background-runtime.ts), so both ways out come first.
  return new LinkedChatSessionStoreError(`chat ${name.endsWith(".json") ? "file" : "folder"} ${name} is a symbolic link. Remove it, or run \`omega permissions trust-directory trusted\`. It may have come with this project, so nothing is read or saved through it.`);
}

/** What this program knows of the bytes of one chat's file. */
export interface ChatFileState {
  readonly file: string;
  /** A window of this program has the chat, or had it and still runs. */
  isOpen?: boolean;
  /** Their sum when the chat was opened, before this program wrote it. */
  opened?: string | undefined;
  /** Their sum when this program read them last, in a chat that its window left. */
  read?: string | undefined;
  /** Their sum when this program wrote the file last, and before that when a window took the chat. */
  written?: string | undefined;
  /** Runs after each write, inside the lock of the store. */
  whenWritten?: (() => void) | undefined;
}
/** By the path of the file: a chat can be opened again through another store of the same folder. */
const chatFiles = new Map<string, ChatFileState>();
/** Of a record that this program has just written: its file at that moment ({@link ChatSessionStoreV2.fileMark}). */
const fileMarks = new WeakMap<DurableRunRecord, string | undefined>();
export const fileMarkOf = (record: DurableRunRecord): string | undefined => fileMarks.get(record);
const sumOf = (text: string): string => createHash("sha256").update(text).digest("hex");

export class ChatSessionStoreV2 implements DurableRunStore, ChatSessionRecordLookup, ChatSessionIndexLookup, ChatSessionDeferredCreate {
  private readonly legacyPath: string;
  private readonly root: string;
  private readonly recordsDir: string;
  private readonly indexPath: string;
  private readonly searchIndexPath: string;
  private readonly migrationPath: string;
  private readonly notify: (line: string) => void;
  private ready = false;
  /** Records from {@link createDeferred} not written yet: listed in this process, not on disk. */
  private readonly pending: Map<string, DurableRunRecord>;
  private readonly adopted: Map<string, string>;
  /** Retain earlier values and include credentials resolved after this store opened. */
  private secretValues: Promise<string[]> | undefined;
  /** Masked forms kept between writes, so a write scans the new strings, not the whole chat. The index has its own: the two alternate. */
  private readonly recordMemo = createRedactionMemo();
  private readonly indexMemo = createRedactionMemo();
  /** The record this store wrote or opened last, as it stands in its file: while that is the same file nothing is read (kept-record.ts). */
  private kept: (KeptRecord & { readonly filePath: string }) | undefined; private readonly parts = new RecordParts();

  constructor(storePath: string, options: ChatSessionStoreV2Options = {}) {
    this.legacyPath = path.resolve(storePath);
    this.root = chatSessionStoreV2Root(storePath);
    this.recordsDir = path.join(this.root, "records");
    this.indexPath = path.join(this.root, "index.json");
    this.searchIndexPath = path.join(this.root, "search-index.json");
    this.migrationPath = path.join(this.root, "migration.json");
    this.notify = options.notify ?? ((line) => { process.stderr.write(`${line}\n`); });
    const pending = PENDING_RECORDS_BY_ROOT.get(this.root) ?? new Map<string, DurableRunRecord>();
    PENDING_RECORDS_BY_ROOT.set(this.root, pending);
    this.pending = pending;
    const adopted = ADOPTED_IDS_BY_ROOT.get(this.root) ?? new Map<string, string>();
    ADOPTED_IDS_BY_ROOT.set(this.root, adopted);
    this.adopted = adopted;
  }

  chatFile(id: string): ChatFileState {
    return this.stateOf(path.join(this.recordsDir, chatSessionRecordFileName(this.storedId(id))));
  }

  private stateOf(filePath: string): ChatFileState {
    const state = chatFiles.get(filePath) ?? { file: filePath };
    chatFiles.set(filePath, state);
    return state;
  }

  /** Where the chats are kept. */
  get folder(): string { return this.root; }

  /**
   * Whether the folder of the records is there. It is `gone` when only it, or the `.omega` around it, was removed, and
   * `place-gone` when the project or the disk that held it is not there either: nothing is to be made in that place.
   */
  whereabouts(): "there" | "gone" | "place-gone" {
    if (existsSync(this.recordsDir)) return "there";
    const around = path.dirname(this.root);
    return existsSync(path.basename(around) === ".omega" ? path.dirname(around) : around) ? "gone" : "place-gone";
  }

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    if (this.ready && this.whereabouts() === "gone") this.ready = false; // removed while the chat runs: made again below
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const record = await this.markSave(undefined, createDurableRunRecord(run));
      await this.writeRecordLocked(record);
      return record;
    });
  }

  async createDeferred(run: DurableRunCreate): Promise<DurableRunRecord> {
    if (this.ready && this.whereabouts() === "gone") this.ready = false; // as in create
    await this.ensureReady();
    await access(this.recordsDir, fsConstants.W_OK);
    const record = createDurableRunRecord(run);
    this.pending.set(record.id, record);
    return record;
  }

  isUnwritten(id: string): boolean {
    return this.pending.has(id);
  }

  /** O(1): the file name is derived from the id — no index read, no other records touched. */
  async get(id: string): Promise<DurableRunRecord | undefined> {
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      return pending;
    }
    await this.ensureReady();
    return this.readRecordFile(chatSessionRecordFileName(this.storedId(id)), true);
  }

  /** O(store) by contract (returns full records) — reads record files directly, never trusts the index. */
  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    await this.ensureReady();
    const records: DurableRunRecord[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file);
      if (record !== undefined && (!status || record.status === status)) {
        records.push(record);
      }
    }
    for (const record of this.pending.values()) {
      if ((!status || record.status === status) && !records.some((listed) => listed.id === record.id)) records.push(record);
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * List identity and picker fields without opening a transcript record whose row is up to date. The rows are checked
   * against the names, sizes and times of the record files first: a turn writes its record and then the index, so a crash
   * or a full disk between the two leaves an old row, or none for a new session.
   */
  async listSessionIndexEntries(): Promise<readonly ChatSessionIndexEntry[]> {
    await this.ensureReady();
    let read = await this.readIndex();
    if (!read.ok || indexNeedsSummaryFields(read.index?.entries) || indexIsOutOfDate(read.index.entries, await this.statRecordFiles())) {
      await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
        const current = await this.readIndex();
        if (!current.ok || indexNeedsSummaryFields(current.index?.entries)) {
          await this.rebuildIndexLocked("missing");
        } else {
          await this.reconcileIndexLocked();
        }
      });
      read = await this.readIndex();
    }
    return read.ok
      ? read.index.entries.slice().sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      : [];
  }

  /**
   * The records of one chat, the oldest first, as {@link list} gives them. A record never changes the chat it belongs to, so the
   * index says which files to read; one that it does not know yet is read to see.
   */
  async recordsOfSession(sessionId: string): Promise<DurableRunRecord[]> {
    await this.ensureReady();
    const read = await this.readIndex();
    const known = new Map(read.ok ? read.index.entries.map((row) => [row.file, row.chatSessionId]) : []);
    const records: DurableRunRecord[] = [];
    for (const file of await this.listRecordFiles()) {
      if (known.has(file) && known.get(file) !== sessionId) continue;
      const record = await this.readRecordFile(file);
      if (record?.metadata?.["chatSessionId"] === sessionId) records.push(record);
    }
    for (const record of this.pending.values()) {
      if (record.metadata?.["chatSessionId"] === sessionId && !records.some((listed) => listed.id === record.id)) records.push(record);
    }
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Return only records whose indexed text can contain a query. Queries shorter than three characters
   * deliberately use the authoritative full scan because an n-gram index cannot safely narrow them.
   */
  async searchCandidates(query: string, projectId?: string, userId?: string): Promise<ChatSessionSearchCandidates> {
    await this.ensureReady();
    const index = await this.listSessionIndexEntries();
    const eligible = index.filter((row) => row.chatSessionId !== undefined &&
      (projectId === undefined || row.projectId === projectId) &&
      sameOptionalUser(Object.hasOwn(row, "userId") ? row.userId : undefined, userId));
    const normalized = query.trim().toLowerCase();
    if (normalized.length < SEARCH_GRAM_LENGTH) {
      return { records: await this.list(), sessionsSearched: eligible.length, indexed: false };
    }
    let search: { ok: true; index: ChatSessionSearchIndexFile } | { ok: false };
    /** Chats written since the search index was: they are looked through themselves, whatever it says of them. */
    let written: ReadonlyMap<string, ChatSessionIndexEntry> | undefined;
    try {
      search = await this.readSearchIndex();
      written = search.ok ? fewWrittenSince(search.index, index) : undefined;
      if (written === undefined) {
        await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
          const current = await this.readIndex();
          if (current.ok) await this.ensureSearchIndexLocked(current.index);
        });
        search = await this.readSearchIndex();
      }
    } catch {
      // An index that cannot be built or written (a full disk, a store past V8's string limit) must
      // never turn a search into "0 sessions searched": the authoritative scan still finds the hits.
      search = { ok: false };
    }
    if (!search.ok) {
      return { records: await this.list(), sessionsSearched: eligible.length, indexed: false };
    }
    const idsBySlot = new Map<number, string>();
    for (const [id, entry] of Object.entries(search.index.entries)) idsBySlot.set(entry.slot, id);
    let candidateSlots: Set<number> | undefined;
    for (const gram of stringGrams(normalized)) {
      const slots = new Set(Object.hasOwn(search.index.grams, gram) ? search.index.grams[gram] : []);
      candidateSlots = candidateSlots === undefined ? slots : intersectSlots(candidateSlots, slots);
      if (candidateSlots.size === 0) break;
    }
    const eligibleIds = new Set(eligible.map((row) => row.id));
    const records: DurableRunRecord[] = [];
    for (const slot of candidateSlots ?? []) {
      const id = idsBySlot.get(slot);
      if (id === undefined || !eligibleIds.has(id) || written?.has(id) === true) continue;
      const entry = search.index.entries[id];
      const record = entry === undefined ? undefined : await this.readRecordFile(entry.file);
      if (record !== undefined) records.push(record);
    }
    for (const row of written?.values() ?? []) {
      const record = eligibleIds.has(row.id) ? await this.readRecordFile(row.file) : undefined;
      if (record === undefined) continue;
      const held = new Set(searchGrams(record));
      if (stringGrams(normalized).every((gram) => held.has(gram))) records.push(record);
    }
    return { records, sessionsSearched: eligible.length, indexed: true };
  }
  /** The search index holds pieces of every chat's text. The next search builds it again from the records. */ async dropSearchIndex(): Promise<void> { try { await withFileStoreLock(this.indexPath, STORE_NAME, () => rm(this.searchIndexPath, { force: true })); } catch (error) { if (isDiskFull(error)) await rm(this.searchIndexPath, { force: true }); else if (await fileExists(this.searchIndexPath)) throw error; } }
  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => patchDurableRunRecord(current, patch));
  }

  /**
   * Whether a write of `metadata` would change nothing but `updatedAt`: the file on disk is the one this store wrote last,
   * masked with every credential known now, and holds exactly these values. False once another window wrote the record or
   * a credential was learned, because that write masks the whole record again.
   */
  async holdsMetadata(id: string, metadata: JsonObject): Promise<boolean> {
    const filePath = path.join(this.recordsDir, chatSessionRecordFileName(this.storedId(id)));
    const now = await this.currentSecretValues();
    const last = this.keptNow(filePath);
    // One that was only read can hold a value that nobody has masked yet.
    if (last?.values === undefined || !sameSecretValues(last.values, now)) {
      return false;
    }
    const held = last.record.metadata ?? {};
    return Object.entries(metadata).every(([key, value]) => isDeepStrictEqual(ownField(held, key), value));
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => checkpointDurableRunRecord(current, checkpoint));
  }

  /**
   * O(session): index lookup → one record file read; the newest record wins when several carry the
   * same chat session id (the legacy list-scan's ordering). A miss reconciles the index against the
   * record files once and retries, so a stale index can never fork a session identity.
   */
  async findBySessionId(sessionId: string): Promise<DurableRunRecord | undefined> {
    const pending = [...this.pending.values()].reverse().find((record) => record.metadata?.["chatSessionId"] === sessionId);
    if (pending !== undefined) {
      return pending;
    }
    await this.ensureReady();
    const found = await this.lookupBySessionId(sessionId);
    if (found !== undefined) {
      return found;
    }
    await withFileStoreLock(this.indexPath, STORE_NAME, () => this.reconcileIndexLocked());
    return this.lookupBySessionId(sessionId);
  }

  private async mutateRecord(id: string, mutate: (current: DurableRunRecord) => DurableRunRecord): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const { current, onDisk } = await this.recordToWriteLocked(id);
      const updated = await this.markSave(onDisk, mutate(current));
      await this.writeRecordLocked(updated);
      this.pending.delete(id);
      return updated;
    });
  }

  /**
   * The record a write starts from, and what of it is on disk. An unwritten record ({@link createDeferred}) has nothing
   * on disk yet, unless another process wrote the same session meanwhile: then that record is written instead.
   */
  private async recordToWriteLocked(id: string): Promise<{ readonly current: DurableRunRecord; readonly onDisk: DurableRunRecord | undefined }> {
    const pending = this.pending.get(id);
    if (pending === undefined) {
      const current = await this.requireRecordLocked(id);
      return { current, onDisk: current };
    }
    const existing = await this.adoptExistingLocked(pending);
    if (existing !== undefined) this.adopted.set(id, existing.id);
    return { current: existing ?? pending, onDisk: existing };
  }

  /**
   * One chat session id has one record across processes: before an unwritten record's first write,
   * the newest record on disk for the same session, project and user (written meanwhile by another
   * process) is taken instead, as it would have been reopened had it existed at startup.
   */
  private async adoptExistingLocked(pending: DurableRunRecord): Promise<DurableRunRecord | undefined> {
    const { chatSessionId, projectId } = chatSessionIndexEntry(pending);
    if (chatSessionId === undefined) {
      return undefined;
    }
    // Repair a stale index first (findBySessionId does on a miss), so an unindexed record still counts.
    await this.reconcileIndexLocked();
    const read = await this.readIndex();
    const rows = (read.ok ? read.index.entries : [])
      .filter((row) => row.chatSessionId === chatSessionId && row.projectId === projectId && row.id !== pending.id)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    for (const row of rows) {
      const existing = await this.readRecordFile(row.file);
      if (existing !== undefined && sessionUserMatches(userIdOf(existing), userIdOf(pending))) {
        return existing;
      }
    }
    return undefined;
  }

  private async lookupBySessionId(sessionId: string): Promise<DurableRunRecord | undefined> {
    const read = await this.readIndex();
    if (!read.ok) {
      // Unreadable index → miss; findBySessionId's locked reconcile pass rebuilds it, then retries.
      return undefined;
    }
    const entry = read.index.entries
      .filter((row) => row.chatSessionId === sessionId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    return entry === undefined ? undefined : this.readRecordFile(entry.file, true);
  }

  /** First-load gate: dirs, one-shot legacy migration, and an index that parses (lock held once). */
  private ensureReady(): Promise<void> { return this.readying ??= this.makeReady().catch((error: unknown) => { this.readying = undefined; throw error; }); }
  /** One wait for all who ask before it is ready, so that the saves of a chat go on in the order in which they came. */
  private readying: Promise<void> | undefined;
  private async makeReady(): Promise<void> {
    await refuseLinkedChatSessionStore(this.root); // before the lock, which makes a folder and a file behind such a link
    mkdirSync(this.root, { recursive: true, mode: 0o700 }); await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      await this.ensureDirsLocked();
      await this.migrateLegacyLocked();
      let read = await this.readIndex();
      if (!read.ok) {
        read = { ok: true, index: await this.rebuildIndexLocked(read.reason) };
      } else if (indexNeedsSummaryFields(read.index.entries)) {
        read = { ok: true, index: await this.rebuildIndexLocked("missing") };
      }
    });
    this.ready = true;
  }

  private async ensureDirsLocked(): Promise<void> {
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 }); const around = path.dirname(this.root);
    await refuseLinkedChatSessionStore(this.root);
    // mkdir's mode is unreliable (umask/recursive quirks) — tighten explicitly (owner-only transcripts). Others may use the folder around them.
    for (const dir of [...(mayClose(around) ? [around] : []), this.root, this.recordsDir]) {
      // Never through a link: chmod would change the folder it points at.
      if (!(await lstat(dir).then((info) => info.isSymbolicLink(), () => true))) await chmod(dir, 0o700).catch(() => undefined);
    }
    // Transcripts are the first thing chat writes into `<workspace>/.omega/` (even a launch-and-quit
    // creates this store), so this is where the self-ignoring `.omega/.gitignore` lands.
    ensureOmegaDirGitignoreFor(this.root);
  }

  /**
   * Copy each legacy record to its per-record file unless that file already exists (never clobbers
   * newer v2 state), rebuild the index, write the receipt LAST. Unreadable legacy → reported, kept.
   */
  private async migrateLegacyLocked(): Promise<void> {
    if (await fileExists(this.migrationPath)) {
      return;
    }
    let legacyRecords: DurableRunRecord[] = [];
    let outcome: "legacy_store" | "no_legacy_store" | "legacy_unreadable" = "legacy_store";
    try {
      const parsed = JSON.parse(await readFile(this.legacyPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        legacyRecords = parsed.filter(isDurableRunRecord);
      } else {
        outcome = "legacy_unreadable";
      }
    } catch (error) {
      outcome = isMissingFileError(error) ? "no_legacy_store" : "legacy_unreadable";
    }
    let migrated = 0;
    let skipped = 0;
    for (const record of legacyRecords) {
      const file = chatSessionRecordFileName(record.id);
      if (await fileExists(path.join(this.recordsDir, file))) {
        skipped += 1;
        continue;
      }
      await this.writeJsonAtomic(path.join(this.recordsDir, file), record);
      migrated += 1;
    }
    if (migrated > 0) {
      await this.rebuildIndexLocked("missing");
    }
    await this.writeJsonAtomic(this.migrationPath, {
      protocol: CHAT_SESSION_MIGRATION_PROTOCOL,
      migratedAt: new Date().toISOString(),
      source: this.legacyPath,
      outcome, migrated, skipped
    });
    if (outcome === "legacy_unreadable") {
      this.notify(`▲ legacy session store ${path.basename(this.legacyPath)} unreadable — left untouched; starting per-session store empty`);
    } else if (migrated > 0) {
      this.notify(`↺ migrated ${migrated} session record${migrated === 1 ? "" : "s"} from ${path.basename(this.legacyPath)} to the per-session store (original kept)`);
    }
  }

  /** Write one record file atomically, then upsert its index row (lock held by the caller). */
  private async writeRecordLocked(record: DurableRunRecord): Promise<DurableRunRecord> { // as it is on disk now, masked
    if (!this.ready) {
      await this.ensureDirsLocked();
    }
    const file = chatSessionRecordFileName(record.id);
    const targetPath = path.join(this.recordsDir, file);
    let written: KeptRecord & { readonly revision?: string };
    try {
      written = await this.writeRecordFile(targetPath, record);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      await this.ensureDirsLocked();
      written = await this.writeRecordFile(targetPath, record);
    }
    const state = this.stateOf(targetPath);
    state.written = written.sum;
    state.whenWritten?.(); this.cleared.delete(record.id);
    const read = await this.readIndex();
    const index = read.ok ? read.index : await this.rebuildIndexLocked(read.reason);
    // The row is cut from the masked record on disk: a label cut from the raw one could end inside a key and keep its start.
    const masked = copyOf(written.record), entry = await this.indexEntryForRecord(masked, file, written.revision); fileMarks.set(masked, await this.fileMark(record.id).catch(() => undefined));
    const kept = index.entries.filter((row) => row.id !== entry.id && row.file !== file);
    // The search index is refreshed when a search needs it, so a turn's write stays O(session).
    await this.writeIndexLocked([...kept, entry]); return masked;
  }

  private async requireRecordLocked(asked: string): Promise<DurableRunRecord> {
    const id = this.storedId(asked), record = await this.readRecordFile(chatSessionRecordFileName(id)) ?? this.cleared.get(id);
    if (record === undefined) {
      throw new Error(`Durable run not found: ${id}`);
    }
    return record;
  }

  /**
   * Read + validate one record file; a corrupt file is quarantined (kept) and reported, never thrown. Only a plain
   * record file name inside `records/` is read: a name from the index that leads elsewhere is a miss, never opened.
   */
  private async readRecordFile(file: string, opens = false): Promise<DurableRunRecord | undefined> {
    if (!isRecordFileName(file)) {
      return undefined;
    }
    const filePath = path.join(this.recordsDir, file);
    if (isLink(filePath) && isLinkOfProject(filePath)) return undefined; // the chat of another project
    try {
      const kept = this.keptNow(filePath), mark = fileMarkNow(filePath); // before it is read: what is written meanwhile gives it another one
      const text = kept === undefined ? await readFile(filePath, "utf8") : "", parsed = kept?.record ?? (JSON.parse(text) as unknown);
      if (isDurableRunRecord(parsed)) {
        const state = opens ? this.stateOf(filePath) : chatFiles.get(filePath);
        if (state !== undefined && (opens || state.isOpen === false)) {
          state.read = kept?.sum ?? sumOf(text);
          if (opens && state.isOpen !== true && state.read !== state.written) state.opened = state.read; // else it is what this program wrote after it was opened
          if (opens && kept === undefined && mark !== undefined) this.kept = { filePath, mark, record: parsed, sum: state.read };
        }
        return copyOf(parsed);
      }
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
    const quarantined = await quarantineFile(filePath);
    const tail = quarantined !== undefined ? `quarantined to ${path.basename(quarantined)}` : "skipped (quarantine failed)";
    this.notify(`▲ session record ${file} unreadable — ${tail}`);
    return undefined;
  }

  private async listRecordFiles(): Promise<string[]> {
    return (await recordFileNames(this.recordsDir)).own.sort();
  }

  private async readIndex(): Promise<{ ok: true; index: ChatSessionIndexFile } | { ok: false; reason: "missing" | "corrupt" }> {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, "utf8")) as unknown;
      return isIndexFile(parsed) ? { ok: true, index: parsed } : { ok: false, reason: "corrupt" };
    } catch (error) {
      return { ok: false, reason: isMissingFileError(error) ? "missing" : "corrupt" };
    }
  }

  /**
   * Rebuild the derived index from the record files (the records are the truth). A CORRUPT index
   * is quarantined and the rebuild prints its proof line; a merely missing one rebuilds silently.
   */
  private async rebuildIndexLocked(reason: "missing" | "corrupt"): Promise<ChatSessionIndexFile> {
    const quarantined = reason === "corrupt" ? await quarantineFile(this.indexPath) : undefined;
    const entries: ChatSessionIndexEntry[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file).catch(unreadable);
      if (record !== undefined && record !== "unreadable") {
        entries.push(await this.indexEntryForRecord(record, file));
      }
    }
    await this.ensureDirsLocked();
    const index = await this.writeIndexLocked(entries);
    if (reason === "corrupt") {
      const tail = quarantined !== undefined ? ` — corrupt index quarantined to ${path.basename(quarantined)}` : "";
      this.notify(`↻ session index rebuilt from ${entries.length} record file${entries.length === 1 ? "" : "s"}${tail}`);
    }
    return index;
  }

  /** Cheap stale-index repair: read again the record files that have no up-to-date row, drop rows whose file vanished. */
  private async reconcileIndexLocked(): Promise<void> {
    const read = await this.readIndex();
    if (!read.ok) {
      await this.rebuildIndexLocked(read.reason);
      return;
    }
    const files = await this.statRecordFiles();
    const kept = read.index.entries.filter((row) => rowMatchesFile(row, files.get(row.file)));
    const upToDate = new Set(kept.map((row) => row.file)), old = new Map(read.index.entries.map((row) => [row.file, row]));
    const added: ChatSessionIndexEntry[] = [];
    for (const file of files.keys()) {
      if (!upToDate.has(file)) {
        const record = await this.readRecordFile(file).catch(unreadable), row = old.get(file);
        if (record === "unreadable" ? row !== undefined : record !== undefined) {
          added.push(record === "unreadable" ? row! : await this.indexEntryForRecord(record!, file)); // what cannot be read now keeps its last row
        }
      }
    }
    if (added.some((row) => row !== old.get(row.file)) || kept.length + added.length !== read.index.entries.length) {
      await this.writeIndexLocked([...kept, ...added]);
    }
  }

  /** Size and time of every record file, by name; "unreadable" for one that is there and cannot be looked at. */
  private async statRecordFiles(): Promise<ReadonlyMap<string, RecordFileStat | "unreadable">> {
    const files = new Map<string, RecordFileStat | "unreadable">();
    let sliceEnd = performance.now() + STAT_SLICE_MS;
    for (const file of await this.listRecordFiles()) {
      // One by one without a promise for each: with thousands of chats the promises took longer than the disk.
      const info = statOf(path.join(this.recordsDir, file));
      if (info !== undefined) files.set(file, info === "unreadable" ? info : { size: info.size, mtimeMs: info.mtimeMs });
      if (performance.now() < sliceEnd) continue;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      sliceEnd = performance.now() + STAT_SLICE_MS;
    }
    return files;
  }

  private async indexEntryForRecord(record: DurableRunRecord, file: string, revision?: string): Promise<ChatSessionIndexEntry> {
    const entry = chatSessionIndexEntry(record, revision);
    const { size, mtimeMs } = await stat(path.join(this.recordsDir, file)).catch(() => ({ size: 0, mtimeMs: 0 }));
    return { ...entry, file, size, mtimeMs };
  }

  private async writeIndexLocked(entries: readonly ChatSessionIndexEntry[]): Promise<ChatSessionIndexFile> {
    const index: ChatSessionIndexFile =
      { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries };
    await this.writeJsonAtomic(this.indexPath, index);
    return index;
  }

  private async readSearchIndex(): Promise<{ ok: true; index: ChatSessionSearchIndexFile } | { ok: false }> {
    try {
      const parsed = JSON.parse(await readFile(this.searchIndexPath, "utf8")) as unknown;
      return isSearchIndexFile(parsed) ? { ok: true, index: parsed } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  private async ensureSearchIndexLocked(index: ChatSessionIndexFile): Promise<void> {
    const current = await this.readSearchIndex();
    if (!current.ok || searchIndexNeedsRefresh(current.index, index.entries)) {
      await this.rebuildSearchIndexLocked(index, current.ok ? current.index : undefined);
    }
  }

  /**
   * Rows whose file and revision are unchanged keep their grams; only changed records are read again,
   * and a changed record's old slot is taken out of every gram list first. A removed record (erase,
   * delete) rebuilds the index from the remaining records.
   */
  private async rebuildSearchIndexLocked(
    index: ChatSessionIndexFile,
    previous?: ChatSessionSearchIndexFile
  ): Promise<ChatSessionSearchIndexFile> {
    const expected = new Set(index.entries.map((row) => row.id));
    const base = previous !== undefined && Object.keys(previous.entries).every((id) => expected.has(id)) ? previous : undefined;
    const entries: Record<string, ChatSessionSearchIndexEntry> = { ...(base?.entries ?? {}) };
    const grams: Record<string, number[]> = {};
    for (const [gram, slots] of Object.entries(base?.grams ?? {})) grams[gram] = [...slots];
    let nextSlot = Object.values(entries).reduce((highest, entry) => Math.max(highest, entry.slot + 1), 0);
    const staleSlots = new Set<number>();
    const added: Array<{ readonly slot: number; readonly grams: readonly string[] }> = [];
    for (const row of index.entries) {
      const kept = Object.hasOwn(entries, row.id) ? entries[row.id] : undefined;
      if (kept?.file === row.file && kept.revision === row.revision) continue;
      if (kept !== undefined) staleSlots.add(kept.slot);
      const record = await this.readRecordFile(row.file);
      if (record === undefined) {
        delete entries[row.id];
        continue;
      }
      const slot = kept?.slot ?? nextSlot++;
      entries[row.id] = searchIndexEntry(record, row.file, slot);
      added.push({ slot, grams: searchGrams(record) });
    }
    if (staleSlots.size > 0) {
      for (const [gram, slots] of Object.entries(grams)) {
        const remaining = slots.filter((slot) => !staleSlots.has(slot));
        if (remaining.length > 0) grams[gram] = remaining;
        else delete grams[gram];
      }
    }
    for (const record of added) {
      for (const gram of record.grams) (grams[gram] ??= []).push(record.slot);
    }
    const next: ChatSessionSearchIndexFile = {
      protocol: CHAT_SESSION_SEARCH_INDEX_PROTOCOL,
      updatedAt: new Date().toISOString(),
      entries,
      grams
    };
    // Compact: indenting every slot of every gram list would make the derived file several times larger.
    await this.writeJsonAtomic(this.searchIndexPath, next, 0);
    return next;
  }

  /** Every credential value known now, and every one this store has masked before. */
  private currentSecretValues(): Promise<string[]> {
    // Reconnect/rotation can resolve credentials after this store's first write.
    // Keep the old snapshot as well: refreshing must never remove protection.
    this.secretValues = Promise.all([this.secretValues ?? Promise.resolve([]), knownSecretValues()])
      .then(([previous, current]) => [...new Set([...previous, ...current])]);
    return this.secretValues;
  }

  /** The record of `filePath` as this store holds it, while the file is the one that it wrote or read. */
  private keptNow(filePath: string): KeptRecord | undefined {
    const kept = this.kept;
    return kept?.filePath === filePath && kept.mark === fileMarkNow(filePath) ? kept : undefined;
  }

  /** Writes a record file: only what is new in it is masked and spelled out, unless a private key stands in it. */
  private async writeRecordFile(filePath: string, record: DurableRunRecord): Promise<KeptRecord & { readonly revision?: string }> {
    const values = await this.currentSecretValues();
    assertHeldSecretAdmission();
    const made = this.parts.textOf(record, values, this.recordMemo);
    const text = made === undefined ? `${stringifyRedacted(record, values, 2, this.recordMemo)}\n` : undefined;
    assertHeldSecretAdmission();
    const mark = await this.writeAtomic(filePath, text ?? made!.bytes);
    made?.done();
    const written = made ?? { record: JSON.parse(text!) as DurableRunRecord, sum: sumOf(text!) };
    const kept = { record: written.record, sum: written.sum, values, mark: mark ?? "" };
    this.kept = mark === undefined ? undefined : { ...kept, filePath };
    return made === undefined ? kept : { ...kept, revision: made.revision };
  }

  /** Masked text for a file that is written whole. */
  private async writeJsonAtomic(filePath: string, value: unknown, space = 2): Promise<void> {
    // A key typed into a prompt or printed by a tool must not outlive the turn in a plaintext file: each string is
    // masked by shape and by the values of the keys this process holds (env and connect store).
    const values = await this.currentSecretValues();
    assertHeldSecretAdmission();
    // The derived search index gets no memo: it would push the chat's own strings out of the record's.
    const memo = filePath === this.indexPath ? this.indexMemo : filePath === this.searchIndexPath ? undefined : this.recordMemo;
    const text = `${stringifyRedacted(value, values, space, memo)}\n`;
    assertHeldSecretAdmission();
    await this.writeAtomic(filePath, text);
  }

  /** Fix-pass write convention: 0600 tmp + rename, never a partial file at the final path. Gives the mark of the file when nobody else can have written it since. */
  private async writeAtomic(filePath: string, text: string | Buffer): Promise<string | undefined> {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
      await chmod(tmpPath, 0o600).catch(() => undefined);
      const written = fileMarkNow(tmpPath);
      await renameWithRetry(tmpPath, filePath);
      const mark = fileMarkNow(filePath);
      return isSameFile(written, mark) ? mark : undefined;
    } catch (error) { // a full disk leaves a part of it, which holds what was said and takes the last room
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Remove the long tool outputs saved beside one record, and their cards in it. The folder of a session name that another
   * record has too stays, and so does a file that another record lists.
   */
  async removeToolOutputs(id: string): Promise<void> {
    await this.ensureReady();
    try {
      await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
        const record = await this.requireRecordLocked(id), failure = await this.removeOutputFiles(record);
        if (ownField(record.metadata ?? {}, CHAT_TOOL_OUTPUTS_METADATA_KEY) !== undefined) {
          await this.writeRecordLocked(patchDurableRunRecord(record, { metadata: { [CHAT_TOOL_OUTPUTS_METADATA_KEY]: [] } }));
        }
        if (failure !== undefined) throw failure;
      });
    } catch (error) {
      if (!isDiskFull(error)) throw error;
      // The lock is a file too. What takes the room can go without it.
      const record = await this.requireRecordLocked(id), failure = await this.removeOutputFiles(record);
      if (failure !== undefined) throw failure;
    }
  }

  /** The files of the long outputs of `record`; the first thing that failed, if any. */
  private async removeOutputFiles(record: DurableRunRecord): Promise<unknown> {
    const outputRoot = path.join(this.root, TOOL_OUTPUT_DIRECTORY), name = sessionNameOf(record);
    if ((await lstat(outputRoot).catch(() => undefined))?.isDirectory() !== true) return undefined; // nothing is written through a link
    let failure: unknown;
    const others: DurableRunRecord[] = [];
    for (const file of await this.listRecordFiles()) {
      const other = await this.readRecordFile(file);
      if (other !== undefined && other.id !== record.id) others.push(other);
    }
    const listed = new Set(others.flatMap((other) => restoreToolOutputArtifacts(other).map(({ outputPath }) => path.resolve(outputPath))));
    const isShared = name === "" || others.some((other) => sessionNameOf(other) === name);
    const files = savedToolOutputFiles(outputRoot, isShared ? "" : name, record).map((file) => path.resolve(file));
    const attempt = (work: Promise<void>): Promise<void> => work.catch((error: unknown) => { failure ??= error; });
    for (const file of files) if (!listed.has(file)) await attempt(rm(file, { force: true }));
    if (!isShared && !files.some((file) => listed.has(file))) {
      await attempt(rm(toolOutputSessionDirectory(outputRoot, name), { recursive: true, force: true }));
    }
    return failure;
  }

  /** Records that were cleared without room on the disk, as the next write of them finds them. */
  private readonly cleared = new Map<string, DurableRunRecord>();

  /**
   * Clears a chat that is deleted while the disk is full. There is no room for the lock of this store then, nor for a second copy of
   * the record, so nobody else can write here either. What is to go makes the room: the long outputs, the record, and the list with
   * its title and first words, which the next write makes again from the records. Returns what the record is from now on.
   */
  async clearWithoutRoom(asked: string, deletedAt: string): Promise<DurableRunRecord | undefined> {
    const id = this.storedId(asked), name = chatSessionRecordFileName(id), record = await this.readRecordFile(name) ?? this.cleared.get(id);
    if (record === undefined) return undefined;
    await this.removeOutputFiles(record); // `/delete` looks at them once more, and says what stays
    const emptied = patchDurableRunRecord(record, { metadata: { transcript: [], editHistory: null, unreadMessages: null, [CHAT_TOOL_OUTPUTS_METADATA_KEY]: [], deletedAt } });
    const parts = (await readdir(this.recordsDir).catch(() => [])).filter((file) => file.startsWith(`${name}.`) && file.endsWith(".tmp"));
    // The record goes last: until then the chat is whole, and once it is gone nothing is left that can fail.
    for (const file of [...parts.map((part) => path.join(this.recordsDir, part)), this.indexPath, path.join(this.recordsDir, name)]) await rm(file, { force: true });
    this.cleared.set(id, emptied);
    return emptied;
  }

  /**
   * Masks `texts` before the record write that will hold them, a few milliseconds at a time, so that write finds them
   * done. `next` runs before every slice; false ends the work. Nothing is written, and a failure only ends it: the write
   * masks what is missing and reports what is wrong.
   */
  async maskAhead(texts: readonly string[], next: () => Promise<boolean>): Promise<void> {
    try {
      if (!(await next())) return;
      const mask = maskingAhead(this.recordMemo, await this.currentSecretValues());
      let sliceEnd = 0;
      for (const text of texts) {
        // One text is masked in one go, so one that can take long is left to the write.
        if (text.length > MASK_AHEAD_TEXT_CHARS || holdsLongWord(text) || holdsManyFlags(text)) continue;
        if (performance.now() >= sliceEnd) {
          if (!(await next())) return;
          sliceEnd = performance.now() + MASK_AHEAD_SLICE_MS;
        }
        if (!mask(text)) return;
      }
    } catch {
      // The write does it all.
    }
  }

  /**
   * Read, change and write one record under the store lock, so a change computed from the record cannot overwrite what
   * another process saved in between. Returns the record as it reads back: masked values included.
   */
  async updateFrom(id: string, patch: (current: DurableRunRecord) => DurableRunPatch): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const { current, onDisk: before } = await this.recordToWriteLocked(id);
      const next = await this.markSave(before, patchDurableRunRecord(current, patch(current)));
      try {
        const written = await this.writeRecordLocked(next);
        this.pending.delete(id);
        removeStepsLeft(this.toolOutputFolder(sessionNameOf(current)), current.metadata?.["transcript"], written.metadata?.["transcript"]);
        return written;
      } catch (error) {
        // The record file is written before its index row. Once the change is on disk it is saved: a caller that
        // retried it would add its rows twice. The next lookup repairs the index.
        const onDisk = await this.readRecordFile(chatSessionRecordFileName(current.id));
        if (onDisk === undefined || onDisk.updatedAt === current.updatedAt || onDisk.updatedAt !== next.updatedAt) throw error;
        this.pending.delete(id);
        return onDisk;
      }
    });
  }

  /** The empty record in the place of one that was erased (erased-chats.ts). Undefined when the record is there, or is missing for another reason. */
  async againAfterErase(made: DurableRunRecord): Promise<DurableRunRecord | undefined> {
    await this.ensureReady();
    const id = this.storedId(made.id), file = path.join(this.recordsDir, chatSessionRecordFileName(id));
    if (await fileExists(file)) return undefined;
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const at = (await fileExists(file)) ? undefined : await erasedChatAt(this.root, id);
      return at === undefined ? undefined : await this.writeRecordLocked(emptyRecordOf({ ...made, id }, at));
    });
  }

  /** Of the file of a chat what changes with each write; "" when it is not there. Throws when the disk does not say. */
  async fileMark(id: string): Promise<string> {
    const info = await stat(path.join(this.recordsDir, chatSessionRecordFileName(this.storedId(id)))).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    return info === undefined ? "" : `${info.ino} ${info.size} ${info.mtimeMs}`;
  }

  /** When `omega memory erase` took a chat away; undefined when it did not. */
  async erasedAt(id: string): Promise<string | undefined> {
    return erasedChatAt(this.root, this.storedId(id));
  }

  /** How far memory is with the notes of chats that an earlier version had erased (erased-chats.ts). */
  async notesTaken(user: string | undefined): Promise<NotesTaken | undefined> {
    return notesTaken(this.root, user);
  }

  async noteNotesTaken(user: string | undefined, taken: NotesTaken): Promise<void> {
    await withFileStoreLock(this.indexPath, STORE_NAME, () =>
      noteNotesTaken(this.root, user, taken, (file, value) => this.writeJsonAtomic(file, value)),
    );
  }

  /** Where the long outputs of a chat stand, and the steps of its running turn (running-steps.ts). */
  toolOutputFolder(sessionId: string): string {
    return toolOutputSessionDirectory(path.join(this.root, TOOL_OUTPUT_DIRECTORY), sessionId);
  }

  private async markSave(current: DurableRunRecord | undefined, next: DurableRunRecord): Promise<DurableRunRecord> {
    const older = current === undefined ? undefined : olderVersionSavedAt(current);
    const last = current !== undefined && current.metadata?.["transcript"] === next.metadata?.["transcript"]
      ? ownField(current.metadata ?? {}, LAST_MESSAGE_METADATA_KEY)
      : lastMessageMark(next, this.kept?.values ?? (await this.currentSecretValues()));
    return {
      ...next,
      metadata: {
        ...next.metadata,
        [SAVED_AT_METADATA_KEY]: next.updatedAt,
        ...(typeof last === "string" ? { [LAST_MESSAGE_METADATA_KEY]: last } : {}),
        ...(older !== undefined ? { [OLDER_VERSION_SAVED_AT_METADATA_KEY]: older } : {})
      }
    };
  }

  /** The id a record is kept under: an unwritten record that merged into one on disk ({@link recordToWriteLocked}) is that one. */
  private storedId(id: string): string {
    return this.adopted.get(id) ?? id;
  }
}

/** So long the files of the chats are looked at before keys and the screen get their turn. */
const STAT_SLICE_MS = 5;

/** Undefined only for a file that is gone: one that cannot be looked at, as without the right to, is still there. */
function statOf(filePath: string): RecordFileStat | "unreadable" | undefined {
  try {
    return statSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code)) ? undefined : "unreadable";
  }
}

/** A key press waits for one slice at most: this long, plus the text that crosses the end of it. */
const MASK_AHEAD_SLICE_MS = 6;
const MASK_AHEAD_TEXT_CHARS = 32_000;
const LONG_WORD_CHARS = 1_000;
const MANY_FLAGS = 500;

/**
 * Whether `text` holds a run of {@link LONG_WORD_CHARS} letters, digits, `_`, `.` or `-`. The rules for names of keys try a
 * name from every place inside such a run, so their time grows with the square of its length. A run that long holds one of
 * the places looked at here, so a text of ordinary words is hardly read.
 */
function holdsLongWord(text: string): boolean {
  for (let at = LONG_WORD_CHARS - 1; at < text.length; at += LONG_WORD_CHARS) {
    let start = at;
    while (start >= 0 && at - start < LONG_WORD_CHARS && isWordCharCode(text.charCodeAt(start)))
      start -= 1;
    let end = at + 1;
    while (
      end < text.length &&
      end - start <= LONG_WORD_CHARS &&
      isWordCharCode(text.charCodeAt(end))
    )
      end += 1;
    if (start < at && end - start > LONG_WORD_CHARS) return true;
  }
  return false;
}

/** Whether `text` holds `--` more often than {@link MANY_FLAGS} times. Each one can start a flag that takes a key, and is looked at on its own. */
function holdsManyFlags(text: string): boolean {
  let at = -2;
  for (let found = 0; found <= MANY_FLAGS; found += 1) {
    at = text.indexOf("--", at + 2);
    if (at < 0) return false;
  }
  return true;
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 46 ||
    code === 45
  );
}

/** The chat session a record belongs to, `""` when it names none. */
function sessionNameOf(record: DurableRunRecord): string {
  const name = ownField(record.metadata ?? {}, "chatSessionId");
  return typeof name === "string" ? name : "";
}

const SEARCH_GRAM_LENGTH = 3;

/**
 * Read-only listing for callers that only look (tab completion, `--continue`, archive export):
 * the records `list()` would return, without creating, locking, migrating or quarantining
 * anything. A missing store reads as empty and an unreadable file is skipped; `onUnreadable` is
 * called once for each. A store not yet migrated also shows its legacy records, the ones its first
 * real open would copy in.
 */
export async function peekChatSessionRecords(storePath: string, onUnreadable?: () => void): Promise<DurableRunRecord[]> {
  const root = chatSessionStoreV2Root(storePath);
  const { recordsDir, names: files, legacy: legacyPath } = await ownChatFiles(storePath);
  const records: DurableRunRecord[] = [];
  for (const file of files) {
    const record = await peekJson(path.join(recordsDir, file));
    if (isDurableRunRecord(record)) records.push(record);
    else if (record !== PEEK_MISSING) onUnreadable?.();
  }
  if (legacyPath !== undefined && !(await fileExists(path.join(root, "migration.json")))) {
    const legacy = await peekJson(legacyPath);
    if (!Array.isArray(legacy) && legacy !== PEEK_MISSING) onUnreadable?.();
    const present = new Set(files);
    for (const record of Array.isArray(legacy) ? legacy : []) {
      if (!isDurableRunRecord(record)) { onUnreadable?.(); continue; }
      const file = chatSessionRecordFileName(record.id);
      if (!present.has(file)) {
        present.add(file);
        records.push(record);
      }
    }
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The same for a list alone: the rows of the store's index whose record is there, or all its records when the index does not
 * know each of them or is damaged. A row can be a little behind its record, in its age or its number of messages.
 */
export async function peekChatSessionList(storePath: string): Promise<{
  readonly entries?: readonly ChatSessionIndexEntry[];
  readonly records: readonly DurableRunRecord[];
}> {
  const root = chatSessionStoreV2Root(storePath);
  const index = await peekJson(path.join(root, "index.json"));
  if (isIndexFile(index) && !indexNeedsSummaryFields(index.entries) && (await fileExists(path.join(root, "migration.json")))) {
    const files = new Set(await readdir(path.join(root, "records")).catch(() => [] as string[]));
    const entries = index.entries.filter((entry) => files.has(entry.file) && isListable(entry));
    const known = new Set(entries.map((entry) => entry.file));
    if ([...files].every((file) => !file.endsWith(".json") || known.has(file))) return { entries, records: [] };
  }
  return { records: await peekChatSessionRecords(storePath) };
}

/** What {@link peekChatSessionRecords} gives of one chat, without reading the others when the store's index knows each record. */
export async function peekRecordsOfChatSession(storePath: string, sessionId: string): Promise<readonly DurableRunRecord[]> {
  const { entries, records } = await peekChatSessionList(storePath);
  if (entries === undefined) return records;
  const folder = path.join(chatSessionStoreV2Root(storePath), "records");
  const found = await Promise.all(filesOfSession(entries, sessionId).map((file) => peekJson(path.join(folder, file))));
  return found.filter(isDurableRunRecord).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** In the order in which a store's own list reads them, so that of two records of one chat both ways give the same one first. */
const filesOfSession = (entries: readonly ChatSessionIndexEntry[], sessionId: string): string[] =>
  entries.filter((row) => row.chatSessionId === sessionId).map((row) => row.file).sort();

/** Whether a list can show this row. The file may lie in a folder that somebody else wrote, so its fields can hold anything. */
function isListable(row: ChatSessionIndexEntry): boolean {
  return (["chatSessionId", "projectId", "title"] as const).every((key) => {
    const value: unknown = ownField(row, key);
    return value === undefined || typeof value === "string";
  });
}

const PEEK_MISSING = Symbol("no file");

/** The file's JSON, {@link PEEK_MISSING} when there is no file, or undefined when it cannot be read or parsed. */
async function peekJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    return isMissingFileError(error) ? PEEK_MISSING : undefined;
  }
}

function isIndexFile(value: unknown): value is ChatSessionIndexFile {
  const obj = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  if (obj === undefined || obj.protocol !== CHAT_SESSION_INDEX_PROTOCOL || !Array.isArray(obj.entries)) {
    return false;
  }
  return obj.entries.every((row) => row !== null && typeof row === "object" && !Array.isArray(row) &&
    ["id", "file", "createdAt", "updatedAt"].every((key) => typeof (row as Record<string, unknown>)[key] === "string") &&
    isRecordFileName((row as Record<string, unknown>)["file"] as string));
}

/** A record file name as `records/` holds it: one plain `.json` name, no folder part, so it cannot name a file elsewhere. */
function isRecordFileName(file: string): boolean {
  return /^[^/\\\0]+\.json$/.test(file);
}

interface RecordFileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

/** Whether a row was made from the file as it is now. A row an older version wrote has no time or no last message, so its file is read once more. */
function rowMatchesFile(row: ChatSessionIndexEntry, file: RecordFileStat | "unreadable" | undefined): boolean {
  return file === "unreadable" || file !== undefined && row.size === file.size && row.mtimeMs === file.mtimeMs && typeof row.lastMessage === "string";
}

function indexIsOutOfDate(entries: readonly ChatSessionIndexEntry[], files: ReadonlyMap<string, RecordFileStat | "unreadable">): boolean {
  return entries.length !== files.size || entries.some((row) => !rowMatchesFile(row, files.get(row.file)));
}

function indexNeedsSummaryFields(entries: readonly ChatSessionIndexEntry[] | undefined): boolean {
  return entries === undefined || entries.some((row) =>
    typeof row.revision !== "string" || typeof row.size !== "number" || !Number.isFinite(row.size) ||
    typeof row.turns !== "number" || !Number.isFinite(row.turns) || typeof row.firstMessage !== "string");
}

function isSearchIndexFile(value: unknown): value is ChatSessionSearchIndexFile {
  const obj = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  return obj !== undefined && obj.protocol === CHAT_SESSION_SEARCH_INDEX_PROTOCOL &&
    obj.entries !== null && typeof obj.entries === "object" && !Array.isArray(obj.entries) &&
    Object.values(obj.entries).every((entry) =>
      entry !== null && typeof entry === "object" && typeof (entry as Record<string, unknown>).slot === "number") &&
    obj.grams !== null && typeof obj.grams === "object" && !Array.isArray(obj.grams);
}

function searchIndexNeedsRefresh(
  search: ChatSessionSearchIndexFile,
  expected: readonly ChatSessionIndexEntry[],
  ignoredId?: string
): boolean {
  const expectedIds = new Set(expected.map((row) => row.id));
  for (const row of expected) {
    const indexed = search.entries[row.id];
    if (indexed === undefined || indexed.file !== row.file || indexed.revision !== row.revision) return true;
  }
  for (const id of Object.keys(search.entries)) {
    if (!expectedIds.has(id) && id !== ignoredId) return true;
  }
  return ignoredId === undefined
    ? Object.keys(search.entries).length !== expected.length
    : Object.keys(search.entries).length > expected.length + 1;
}

/** So many chats, and so many bytes of them, are read for a search sooner than the whole search index is made anew. */
const WRITTEN_AT_MOST = 40;
const WRITTEN_BYTES_AT_MOST = 4_000_000;

/**
 * The rows of chats that are new or changed since the search index was written, by record id. Undefined when it has to be made
 * anew: too many of them, or it still knows a chat that is gone, whose text may not stay in it.
 */
function fewWrittenSince(
  search: ChatSessionSearchIndexFile,
  expected: readonly ChatSessionIndexEntry[],
): ReadonlyMap<string, ChatSessionIndexEntry> | undefined {
  const written = new Map<string, ChatSessionIndexEntry>();
  let known = 0;
  let bytes = 0;
  for (const row of expected) {
    const indexed = Object.hasOwn(search.entries, row.id) ? search.entries[row.id] : undefined;
    if (indexed !== undefined) known += 1;
    if (indexed?.file === row.file && indexed.revision === row.revision) continue;
    written.set(row.id, row);
    bytes += row.size;
    if (written.size > WRITTEN_AT_MOST || bytes > WRITTEN_BYTES_AT_MOST) return undefined;
  }
  return Object.keys(search.entries).length > known ? undefined : written;
}

function searchIndexEntry(record: DurableRunRecord, file: string, slot: number): ChatSessionSearchIndexEntry {
  const meta: JsonObject = Object.assign(Object.create(null) as JsonObject, record.metadata ?? {});
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  const userId = typeof meta["userId"] === "string" && meta["userId"].length > 0 ? meta["userId"] : undefined;
  return {
    file,
    revision: recordRevision(record),
    slot,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {})
  };
}

/** Every distinct gram of the text a search can match in this record. */
function searchGrams(record: DurableRunRecord): string[] {
  const meta = record.metadata ?? {};
  return stringGrams([
    record.id,
    typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined,
    typeof meta["projectId"] === "string" ? meta["projectId"] : undefined,
    typeof meta["sessionTitle"] === "string" ? meta["sessionTitle"] : undefined,
    ...stringValues(meta),
    ...indexedTranscript(record).flatMap(searchedSummaryText)
  ].filter((value): value is string => value !== undefined).join("\n").toLowerCase());
}

/**
 * A `/compact` summary is stored as one JSON string (`"` as `\"`, curly quotes as `\u201c`), but the
 * search matches it decoded and sanitized (session-search.ts); index that text too.
 */
function searchedSummaryText(message: Message): string[] {
  if (message.role !== "user" || typeof message.content !== "string") return [];
  const text = sanitizeExternalTerminalText(readableCompactSummary(message.content) ?? message.content);
  return text === message.content ? [] : [text];
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => stringValues(entry));
  if (value !== null && typeof value === "object") return Object.values(value).flatMap((entry) => stringValues(entry));
  return [];
}

function stringGrams(value: string): string[] {
  if (value.length < SEARCH_GRAM_LENGTH) return [];
  const grams = new Set<string>();
  for (let index = 0; index <= value.length - SEARCH_GRAM_LENGTH; index += 1) {
    grams.add(value.slice(index, index + SEARCH_GRAM_LENGTH));
  }
  return [...grams];
}

function intersectSlots(left: Set<number>, right: Set<number>): Set<number> {
  const result = new Set<number>();
  for (const slot of left) if (right.has(slot)) result.add(slot);
  return result;
}

function sameOptionalUser(left: string | undefined, right: string | undefined): boolean {
  const normalize = (value: string | undefined): string | undefined => value === undefined || value.length === 0 ? undefined : value;
  return normalize(left) === normalize(right);
}

function recordRevision(record: DurableRunRecord): string {
  return createHash("sha256")
    .update(`${record.updatedAt}\u0000${JSON.stringify(record.metadata ?? null)}`)
    .digest("hex");
}

function indexedTranscript(record: DurableRunRecord): Message[] {
  const raw = record.metadata?.["transcript"];
  if (!Array.isArray(raw)) return [];
  const messages: Message[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const object = entry as Record<string, unknown>;
    const role = object["role"];
    const content = object["content"];
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const compactedTurns = validCompactedTurns(object["compactedTurns"]);
    messages.push({
      role,
      content,
      ...(compactedTurns !== undefined ? { metadata: { omegaCompactedTurns: compactedTurns } } : {})
    });
  }
  return messages;
}

async function quarantineFile(filePath: string): Promise<string | undefined> {
  const target = `${filePath}.corrupt-${Date.now()}`;
  return rename(filePath, target).then(() => target, () => undefined);
}

async function fileExists(filePath: string): Promise<boolean> {
  return stat(filePath).then(() => true, () => false);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { readableCompactSummary } from "./auto-compaction.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { CHAT_TOOL_OUTPUTS_METADATA_KEY, TOOL_OUTPUT_DIRECTORY, restoreToolOutputArtifacts, savedToolOutputFiles, toolOutputSessionDirectory } from "./tui/tool-output-artifacts.js";
import { cameWithUntrustedFolder, leadsOutOfRepository, omegaLinkCameWithProject } from "../project-data-gate.js"; import { existsSync, lstatSync } from "node:fs";

/** When a version that merges what several windows save wrote the record last: the same time as `updatedAt`. */
const SAVED_AT_METADATA_KEY = "chatSavedAt";
/** The last save by a version that writes its own window's messages over the others. */
const OLDER_VERSION_SAVED_AT_METADATA_KEY = "chatOlderVersionSavedAt";
/** Which message was the last one in that newer save, see {@link lastMessageMark}. */
const LAST_MESSAGE_METADATA_KEY = "chatSavedLastMessage";
/** Longer texts are not told apart by their length: masking them once more would cost the save time. */
const MARKED_TEXT_CHARS = 20_000;

/**
 * When a version without the merge of session-controls.ts saved this record last: it writes its own
 * window's transcript over what the others saved. Undefined when none did since the first save with the mark.
 */
export function olderVersionSavedAt(record: DurableRunRecord): string | undefined {
  const savedAt = ownField(record.metadata ?? {}, SAVED_AT_METADATA_KEY);
  if (typeof savedAt === "string" && savedAt !== record.updatedAt) return record.updatedAt;
  const kept = ownField(record.metadata ?? {}, OLDER_VERSION_SAVED_AT_METADATA_KEY);
  return typeof kept === "string" ? kept : undefined;
}

/**
 * Whether an older version saved the record without the last message a newer window had saved: it wrote over that
 * window's turns, and no newer window put them back.
 */
export function olderVersionRemovedTurns(record: DurableRunRecord): boolean {
  const mark = ownField(record.metadata ?? {}, LAST_MESSAGE_METADATA_KEY);
  if (typeof mark !== "string" || olderVersionSavedAt(record) === undefined) return false;
  const [number, message, answer] = mark.split(":");
  const now = lastMessageMark(record, [], Number(number))?.split(":");
  // The older version can have answered the message, never have taken its answer away.
  return now === undefined || now[1] !== message || (answer !== "0" && now[2] !== answer);
}

/**
 * "<number>:<length>:<length of its answer>" of the last user message, or of message `number`, as they are on disk;
 * undefined when there is no such message.
 */
function lastMessageMark(record: DurableRunRecord, secrets: readonly string[], number?: number): string | undefined {
  const saved = record.metadata?.["transcript"];
  const rows = (Array.isArray(saved) ? saved : []).flatMap((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return [];
    const content = ownField(row, "content");
    return typeof content === "string" ? [{ isUser: ownField(row, "role") === "user", content }] : [];
  });
  const asked = rows.flatMap((row, index) => (row.isUser ? [index] : []));
  const at = number ?? asked.length;
  const index = asked[at - 1];
  if (index === undefined) return undefined;
  const length = (text: string): string | number =>
    text.length > MARKED_TEXT_CHARS ? "long" : (JSON.parse(stringifyRedacted(text, secrets)) as string).length;
  const answer = rows[index + 1];
  return `${at}:${length(rows[index]!.content)}:${answer === undefined || answer.isUser ? 0 : length(answer.content)}`;
}

/** The folder of a chat's long outputs and running steps, for one who only looks and opens no store. */
export const sessionOutputsBeside = (storePath: string, sessionId: string | undefined): string | undefined =>
  sessionId === undefined ? undefined : toolOutputSessionDirectory(path.join(chatSessionStoreV2Root(storePath), TOOL_OUTPUT_DIRECTORY), sessionId);

/** The disk, or what this person may use of it, has no room left. */
export const isDiskFull = (error: unknown): boolean => {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOSPC" || code === "EDQUOT";
};

/** For the list of chats: a file without the right to read it says nothing about its chat. Every other failure is thrown on. */
function unreadable(error: unknown): "unreadable" {
  if (["EACCES", "EPERM"].includes(String((error as NodeJS.ErrnoException).code))) return "unreadable";
  throw error;
}
