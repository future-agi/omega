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
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  checkpointDurableRunRecord,
  createDurableRunRecord,
  isDurableRunRecord,
  patchDurableRunRecord,
  redactSecretsInText,
  withFileStoreLock,
  renameWithRetry, writeFileAtomicSync,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore,
  type JsonObject,
  type Message
} from "@omega/core";
import { ensureOmegaDirGitignoreFor } from "./omega-dir-gitignore.js";
import type { ChatSessionRetentionStore } from "./session-retention.js";
import { forgetSessionRecord } from "./session-record-recovery.js"; import { noteDeletedRecords, recordWasDeleted } from "./deleted-session-records.js";
import { LIVING_BRIEF_MARKER } from "../living-brief-marker.js";
import { chatSessionFirstMessage } from "./session-first-message.js";
import { countTranscriptTurns, validCompactedTurns } from "./transcript-turns.js";
import { assertHeldSecretAdmission, sameSecretValues } from "../connect/known-secret-values.js";
import { ownField } from "../own-fields.js";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat-user-id.js";
import { indexedSession, projectKeyOfRef, sessionMayBeOfProject, sessionProjectRefs, withSessionProjectKey } from "./session-project.js"; import { withOwnSessionName } from "./session-name.js";

export const CHAT_SESSION_INDEX_PROTOCOL = "omega-chat-session-index/v1" as const;
export const CHAT_SESSION_SEARCH_INDEX_PROTOCOL = "omega-chat-session-search-index/v3" as const;
export const CHAT_SESSION_MIGRATION_PROTOCOL = "omega-chat-session-store-migration/v1" as const;
const STORE_NAME = "chat session store v2";
/** `updatedAt` of the last write by a version that keeps this mark. An older version changes `updatedAt` alone. */
const SAVED_AT_METADATA_KEY = "chatSavedAt";
/** When an older version wrote the record last, kept over the saves that follow. */
const OLDER_VERSION_SAVED_AT_METADATA_KEY = "chatOlderVersionSavedAt";
/** Which message was the last one when a version with the mark saved: its number and its length, never its words. */
const LAST_MESSAGE_METADATA_KEY = "chatSavedLastMessage";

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
  /** The hash of the project id, on a row whose project id is stored masked (session-project.ts). */
  readonly projectKey?: string;
  readonly userId?: string;
  readonly title?: string;
  /** The picker's label: the first question asked, one bounded line; `""` when there is none. */
  readonly firstMessage: string;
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

/** What {@link ChatSessionStoreV2.importRecords} did with each record it was given. */
export interface ChatSessionImport {
  /** The ids of the records that were added. */
  readonly copied: readonly string[];
  /** Records this store has already; they stay as they are here. */
  readonly present: number;
  /** Records a person deleted from this store; they stay deleted. */
  readonly deleted: number;
  /** The names of sessions left out because another chat here has the same name, project and user: only one of the two could be opened by it. */
  readonly sameName: readonly string[];
}

/** Capability used by destructive chat-session surfaces to remove a record and its index row. */
export interface ChatSessionRecordDeletion {
  deleteRecord(id: string): Promise<boolean>;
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

/** The v2 root directory (`<store minus .json>.v2`) derived from the configured legacy store path. */
export function chatSessionStoreV2Root(storePath: string): string {
  const resolved = path.resolve(storePath);
  return resolved.endsWith(".json") ? `${resolved.slice(0, -".json".length)}.v2` : `${resolved}.v2`;
}

/** Deterministic record-id → file name mapping (collision-proofed with a hash suffix when sanitized). */
export function chatSessionRecordFileName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]+/g, "-");
  return safe === id ? `${safe}.json` : `${safe}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}.json`;
}

/** Derive the index row for a record (mirrors session-controls' metadata key contract). */
export function chatSessionIndexEntry(record: DurableRunRecord): Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number } {
  const meta: JsonObject = Object.assign(Object.create(null) as JsonObject, record.metadata ?? {});
  const chatSessionId = typeof meta["chatSessionId"] === "string" ? meta["chatSessionId"] : undefined;
  const projectId = typeof meta["projectId"] === "string" ? meta["projectId"] : undefined;
  const projectKey = typeof meta["projectKey"] === "string" ? meta["projectKey"] : undefined;
  const userId = typeof meta["userId"] === "string" && meta["userId"].length > 0 ? meta["userId"] : undefined;
  const title = typeof meta["sessionTitle"] === "string" && meta["sessionTitle"].trim().length > 0
    ? textStart(meta["sessionTitle"].trim(), 120)
    : undefined;
  const turns = countTranscriptTurns(indexedTranscript(record));
  const firstMessage = chatSessionFirstMessage(meta["transcript"]) ?? "";
  return {
    id: record.id,
    file: chatSessionRecordFileName(record.id),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: recordRevision(record),
    turns: turns.live + turns.summarized,
    firstMessage,
    ...(chatSessionId !== undefined ? { chatSessionId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(title !== undefined ? { title } : {})
  } as Omit<ChatSessionIndexEntry, "size"> & { readonly size?: number };
}

/** A folder of the session store is a symbolic link; the message names it relative to the store's parent. */
export class LinkedChatSessionStoreError extends Error {}

/**
 * Throws when a folder of the store at `root`, or the file an earlier release kept the chats in, is a symbolic link the person did not make. A checked-in `.omega` can carry one, and the store would
 * then read, quarantine (rename), chmod and erase files elsewhere. A person's own link (chats kept on another drive) is followed, as in 1.9.0: git
 * does not track it. So is that file while its link stays in the repository, as in 1.9.0 and in a chat without `--session-store` (`linksOut`).
 * The tool-output folder is newer than 1.9.0 and may never be a link: nothing is saved in it or erased from it through one.
 */
export async function refuseLinkedChatSessionStore(root: string): Promise<void> {
  const outputs = path.join(root, TOOL_OUTPUT_DIRECTORY);
  // The single file of an earlier release, whose chats the store copies: `chat-sessions.json` beside `chat-sessions.v2`.
  const legacy = root.replace(/\.v2$/u, "");
  for (const dir of [root, path.join(root, "records"), outputs, `${legacy}.json`, legacy]) {
    const linked = await lstat(dir).then((info) => info.isSymbolicLink(), (error: unknown) => {
      if (isMissingFileError(error)) return false;
      throw error;
    });
    if (!linked || (dir !== outputs && !cameWithUntrustedFolder(dir))) continue;
    if ((dir === legacy || dir === `${legacy}.json`) && !leadsOutOfRepository(dir)) continue;
    // The folder by its name in `.omega` only: an error message reaches crash reports, a local path never should.
    const name = path.relative(path.dirname(root), dir);
    throw new LinkedChatSessionStoreError(dir === outputs
      ? `chat session store folder ${name} is a symbolic link; refusing to use it. Remove the link to start a fresh store.`
      // A chat shows the first 120 characters (background-runtime.ts), so both ways out come first.
      : `chat ${name.endsWith(".json") ? "file" : "folder"} ${name} is a symbolic link. Remove it, or run \`omega permissions trust-directory trusted\`. It may have come with this project, so nothing is read or saved through it.`);
  }
}

export class ChatSessionStoreV2 implements DurableRunStore, ChatSessionRecordLookup, ChatSessionRecordDeletion, ChatSessionRetentionStore, ChatSessionIndexLookup, ChatSessionUnusedRemoval {
  private readonly legacyPath: string;
  private readonly root: string;
  readonly recordsDir: string;
  private readonly indexPath: string;
  private readonly searchIndexPath: string;
  private readonly migrationPath: string;
  private readonly notify: (line: string) => void;
  private ready = false;
  /** Retain earlier values and include credentials resolved after this store opened. */
  private secretValues: Promise<string[]> | undefined;
  /** Masked forms kept between writes, so a write scans the new strings, not the whole chat. The index has its own: the two alternate. */
  private readonly recordMemo = createSavedTextMemo();
  private readonly indexMemo = createSavedTextMemo();
  /** The record file this store wrote last: its masked text and the values it was masked with (see {@link holdsMetadata}). */
  private lastRecordWrite: { readonly filePath: string; readonly text: string; readonly values: readonly string[] } | undefined;

  /** Where the chats are, for a message about a store that cannot be written. */
  get folder(): string {
    return this.root;
  }
  constructor(storePath: string, options: ChatSessionStoreV2Options = {}) {
    this.legacyPath = path.resolve(storePath);
    this.root = chatSessionStoreV2Root(storePath);
    this.recordsDir = path.join(this.root, "records");
    this.indexPath = path.join(this.root, "index.json");
    this.searchIndexPath = path.join(this.root, "search-index.json");
    this.migrationPath = path.join(this.root, "migration.json");
    this.notify = options.notify ?? ((line) => { process.stderr.write(`${line}\n`); });
  }

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const record = await this.markSave(undefined, createDurableRunRecord(run));
      await this.writeRecordLocked(record);
      return record;
    });
  }

  /** O(1): the file name is derived from the id — no index read, no other records touched. */
  async get(id: string): Promise<DurableRunRecord | undefined> {
    await this.ensureReady();
    return this.readRecordFile(chatSessionRecordFileName(id));
  }

  /** Whether the record's file is there, asked on the way out of a chat, where nothing can wait. */
  recordPresent(id: string): boolean {
    return existsSync(path.join(this.recordsDir, chatSessionRecordFileName(id)));
  }

  /** Whether a person deleted the record, in this process or another. */
  recordWasDeleted(id: string): boolean {
    return recordWasDeleted(this.root, id);
  }

  /** Remove one record, its derived index row, and any legacy copy left by migration. */
  private async deleteRecordUnderLock(id: string): Promise<boolean> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      let removed = false;
      const recordFile = path.join(this.recordsDir, chatSessionRecordFileName(id));
      await this.removeTracesLocked(new Set([id]));
      noteDeletedRecords(this.root, [id]);
      if (await fileExists(recordFile)) {
        await rm(recordFile, { force: true });
        removed = true;
      }
      const index = await this.readIndex();
      if (index.ok) {
        const kept = index.index.entries.filter((entry) => entry.id !== id);
        if (kept.length !== index.index.entries.length) {
          await this.writeIndexLocked(kept);
          removed = true;
        }
      }
      const legacy = await readJsonArray(this.legacyPath);
      if (legacy !== undefined) {
        const kept = legacy.filter((row) => !isRowOf(row, id));
        if (kept.length !== legacy.length) {
          await this.writeOlderChats(kept);
          removed = true;
        }
      }
      return removed;
    });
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
    return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Add records of another store, under one lock. Nothing here is replaced or brought back; the answer says what was left out. */
  async importRecords(records: readonly DurableRunRecord[]): Promise<ChatSessionImport> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const names = new Set((await this.list()).map(sessionIdentity)), sameName: string[] = [];
      const copied: string[] = [];
      let present = 0, deleted = 0;
      for (const record of records) {
        const file = path.join(this.recordsDir, chatSessionRecordFileName(record.id));
        if (await fileExists(file)) present += 1;
        else if (recordWasDeleted(this.root, record.id)) deleted += 1;
        else if (names.has(sessionIdentity(record))) sameName.push(sessionNameOf(record));
        else {
          await this.writeJsonAtomic(file, await this.withProjectKey(record));
          copied.push(record.id);
        }
      }
      if (copied.length > 0) await this.reconcileIndexLocked();
      return { copied, present, deleted, sameName };
    });
  }

  /** Remove selected chat records, their index rows, and matching legacy rows under one lock. */
  async removeSessionRecords(ids: readonly string[]): Promise<number> {
    await this.ensureReady();
    const requested = new Set(ids);
    if (requested.size === 0) return 0;
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const removed = new Set<string>();
      await this.removeTracesLocked(requested);
      for (const file of await this.listRecordFiles()) {
        const record = await this.readRecordFile(file).catch(undefinedIfUnreadable);
        if (record !== undefined && requested.has(record.id)) {
          await rm(path.join(this.recordsDir, file), { force: true });
          removed.add(record.id);
        }
      }

      const legacy = await readFile(this.legacyPath, "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined);
      if (Array.isArray(legacy)) {
        const kept = legacy.filter((entry) => !isDurableRunRecord(entry) || !requested.has(entry.id));
        if (kept.length !== legacy.length) {
          for (const entry of legacy) {
            if (isDurableRunRecord(entry) && requested.has(entry.id)) removed.add(entry.id);
          }
          await this.writeOlderChats(kept);
        }
      }

      const index = await this.readIndex();
      if (index.ok) {
        const kept = index.index.entries.filter((entry) => !requested.has(entry.id));
        if (kept.length !== index.index.entries.length) await this.writeIndexLocked(kept);
      }
      return removed.size;
    });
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
   * Return only records whose indexed text can contain a query. Queries shorter than three characters
   * deliberately use the authoritative full scan because an n-gram index cannot safely narrow them.
   */
  async searchCandidates(query: string, projectId?: string, userId?: string): Promise<ChatSessionSearchCandidates> {
    await this.ensureReady();
    const index = await this.listSessionIndexEntries();
    const eligible = index.filter((row) => row.chatSessionId !== undefined &&
      (projectId === undefined || sessionMayBeOfProject(indexedSession(row), projectId)) &&
      sameOptionalUser(Object.hasOwn(row, "userId") ? row.userId : undefined, userId));
    const normalized = query.trim().toLowerCase();
    if (normalized.length < SEARCH_GRAM_LENGTH) {
      return { records: await this.list(), sessionsSearched: eligible.length, indexed: false };
    }
    let search: { ok: true; index: ChatSessionSearchIndexFile } | { ok: false };
    try {
      search = await this.readSearchIndex();
      if (!search.ok || searchIndexNeedsRefresh(search.index, index)) {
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
      if (id === undefined || !eligibleIds.has(id)) continue;
      const entry = search.index.entries[id];
      const record = entry === undefined ? undefined : await this.readRecordFile(entry.file);
      if (record !== undefined) records.push(record);
    }
    return { records, sessionsSearched: eligible.length, indexed: true };
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    return this.mutateRecord(id, (current) => patchDurableRunRecord(current, patch));
  }

  /**
   * Read, change and write one record under the store lock, so a change computed from the record cannot overwrite what
   * another process saved in between. Returns the record as it reads back: masked values included.
   */
  async updateFrom(id: string, patch: (current: DurableRunRecord) => DurableRunPatch): Promise<DurableRunRecord> {
    await this.ensureReady();
    return withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const current = await this.requireRecordLocked(id);
      const next = await this.markSave(current, patchDurableRunRecord(current, patch(current)));
      try {
        await this.writeRecordLocked(next);
      } catch (error) {
        // The record file is written before its index row. Once the change is on disk it is saved: a caller that
        // retried it would add its rows twice. The next lookup repairs the index.
        const onDisk = await this.readRecordFile(chatSessionRecordFileName(id));
        if (onDisk === undefined || onDisk.updatedAt === current.updatedAt || onDisk.updatedAt !== next.updatedAt) throw error;
        return onDisk;
      }
      return this.requireRecordLocked(id);
    });
  }

  /**
   * Whether a write of `metadata` would change nothing but `updatedAt`: the file on disk is the one this store wrote last,
   * masked with every credential known now, and holds exactly these values. False once another window wrote the record or
   * a credential was learned, because that write masks the whole record again.
   */
  async holdsMetadata(id: string, metadata: JsonObject): Promise<boolean> {
    const filePath = path.join(this.recordsDir, chatSessionRecordFileName(id));
    const last = this.lastRecordWrite;
    if (last === undefined || last.filePath !== filePath || !sameSecretValues(last.values, await this.currentSecretValues())) {
      return false;
    }
    const text = await readFile(filePath, "utf8").catch(() => undefined);
    if (text !== last.text) {
      return false;
    }
    const held = (JSON.parse(text) as DurableRunRecord).metadata ?? {};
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
      const current = await this.requireRecordLocked(id);
      const updated = await this.markSave(current, mutate(current));
      await this.writeRecordLocked(updated);
      return updated;
    });
  }

  private async markSave(current: DurableRunRecord | undefined, next: DurableRunRecord): Promise<DurableRunRecord> {
    const older = current === undefined ? undefined : olderVersionSavedAt(current);
    const last =
      current !== undefined && current.metadata?.transcript === next.metadata?.transcript
        ? ownField(current.metadata ?? {}, LAST_MESSAGE_METADATA_KEY)
        : lastMessageMark(next, this.lastRecordWrite?.values ?? (await this.currentSecretValues()));
    return {
      ...next,
      metadata: {
        ...next.metadata,
        [SAVED_AT_METADATA_KEY]: next.updatedAt,
        ...(typeof last === "string" ? { [LAST_MESSAGE_METADATA_KEY]: last } : {}),
        ...(older !== undefined ? { [OLDER_VERSION_SAVED_AT_METADATA_KEY]: older } : {}),
      },
    };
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
    return entry === undefined ? undefined : this.readRecordFile(entry.file);
  }

  /** First-load gate: dirs, one-shot legacy migration, and an index that parses (lock held once). */
  private async ensureReady(): Promise<void> {
    if (this.ready) {
      return;
    }
    await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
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
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 });
    await refuseLinkedChatSessionStore(this.root);
    // mkdir's mode is unreliable (umask/recursive quirks) — tighten explicitly (owner-only transcripts).
    for (const dir of [path.dirname(this.root), this.root, this.recordsDir]) {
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
      await this.writeJsonAtomic(path.join(this.recordsDir, file), await this.withProjectKey(record));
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
  private async writeRecordLocked(given: DurableRunRecord): Promise<void> {
    const record = await this.withProjectKey(withoutLivingBrief(given));
    if (!this.ready) {
      await this.ensureDirsLocked();
    }
    const file = chatSessionRecordFileName(record.id);
    const targetPath = path.join(this.recordsDir, file);
    let written: string;
    try {
      written = await this.writeJsonAtomic(targetPath, record);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      await this.ensureDirsLocked();
      written = await this.writeJsonAtomic(targetPath, record);
    }
    const read = await this.readIndex();
    const index = read.ok ? read.index : await this.rebuildIndexLocked(read.reason);
    // The row is cut from the masked record on disk: a label cut from the raw one could end inside a key and keep its start.
    const entry = await this.indexEntryForRecord(withOwnSessionName(JSON.parse(written) as DurableRunRecord), file);
    const kept = index.entries.filter((row) => row.id !== entry.id && row.file !== file);
    // The search index is refreshed when a search needs it, so a turn's write stays O(session).
    await this.writeIndexLocked([...kept, entry]);
  }

  private async requireRecordLocked(id: string): Promise<DurableRunRecord> {
    const record = await this.readRecordFile(chatSessionRecordFileName(id));
    if (record === undefined) {
      throw new Error(`Durable run not found: ${id}`);
    }
    return record;
  }

  /**
   * Read + validate one record file; a corrupt file is quarantined (kept) and reported, never thrown. Only a plain
   * record file name inside `records/` is read: a name from the index that leads elsewhere is a miss, never opened.
   */
  private async readRecordFile(file: string): Promise<DurableRunRecord | undefined> {
    if (!isRecordFileName(file)) {
      return undefined;
    }
    const filePath = path.join(this.recordsDir, file);
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      if (isDurableRunRecord(parsed)) {
        return withOwnSessionName(parsed);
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
    try {
      return (await readdir(this.recordsDir)).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async readIndex(): Promise<{ ok: true; index: ChatSessionIndexFile } | { ok: false; reason: "missing" | "corrupt" | "unreadable" }> {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, "utf8")) as unknown;
      return isIndexFile(parsed) ? { ok: true, index: parsed } : { ok: false, reason: "corrupt" };
    } catch (error) {
      return { ok: false, reason: isMissingFileError(error) ? "missing" : isUnreadableFileError(error) ? "unreadable" : "corrupt" };
    }
  }

  /**
   * Rebuild the derived index from the record files (the records are the truth). A CORRUPT index
   * is quarantined and the rebuild prints its proof line; a merely missing one rebuilds silently. One that
   * may not be read is replaced: set aside, it would keep the first words of chats where no delete can look.
   */
  private async rebuildIndexLocked(reason: "missing" | "corrupt" | "unreadable"): Promise<ChatSessionIndexFile> {
    const quarantined = reason === "corrupt" ? await quarantineFile(this.indexPath) : undefined;
    const entries: ChatSessionIndexEntry[] = [];
    for (const file of await this.listRecordFiles()) {
      const record = await this.readRecordFile(file);
      if (record !== undefined) {
        entries.push(await this.indexEntryForRecord(record, file));
      }
    }
    await this.ensureDirsLocked();
    const index = await this.writeIndexLocked(entries);
    if (reason !== "missing") {
      const tail = reason === "unreadable" ? " — the old index could not be read and was replaced" : quarantined !== undefined ? ` — corrupt index quarantined to ${path.basename(quarantined)}` : "";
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
    const upToDate = new Set(kept.map((row) => row.file));
    const added: ChatSessionIndexEntry[] = [];
    for (const file of files.keys()) {
      if (!upToDate.has(file)) {
        const record = await this.readRecordFile(file);
        if (record !== undefined) {
          added.push(await this.indexEntryForRecord(record, file));
        }
      }
    }
    if (added.length > 0 || kept.length !== read.index.entries.length) {
      await this.writeIndexLocked([...kept, ...added]);
    }
  }

  /** Size and time of every record file, by name. */
  private async statRecordFiles(): Promise<ReadonlyMap<string, RecordFileStat>> {
    const files = new Map<string, RecordFileStat>();
    await Promise.all((await this.listRecordFiles()).map(async (file) => {
      const info = await stat(path.join(this.recordsDir, file)).catch(() => undefined); // removed since it was listed
      if (info !== undefined) files.set(file, { size: info.size, mtimeMs: info.mtimeMs });
    }));
    return files;
  }

  private async indexEntryForRecord(record: DurableRunRecord, file: string): Promise<ChatSessionIndexEntry> {
    const entry = chatSessionIndexEntry(record);
    const { size, mtimeMs } = await stat(path.join(this.recordsDir, file)).catch(() => ({ size: 0, mtimeMs: 0 }));
    return { ...entry, file, size, mtimeMs };
  }

  private async writeIndexLocked(entries: readonly ChatSessionIndexEntry[]): Promise<ChatSessionIndexFile> {
    const index: ChatSessionIndexFile =
      { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries };
    await this.writeJsonAtomic(this.indexPath, index);
    return index;
  }

  /**
   * Before records go: their saved tool outputs, and the search index, which holds pieces of their text and is built again
   * from the records that stay. A session name is not unique in a store, so the folder of a name another session has stays.
   * Also their rows in the lists that were set aside.
   */
  private async removeTracesLocked(ids: ReadonlySet<string>): Promise<void> {
    await dropSetAsideRows(this.root, ids);
    const outputRoot = path.join(this.root, TOOL_OUTPUT_DIRECTORY);
    if (await fileExists(outputRoot)) {
      const doomed: DurableRunRecord[] = [], kept = new Set<string>(), unread: string[] = [];
      for (const file of await this.listRecordFiles()) {
        const record = await this.readRecordFile(file).catch((error: unknown) => { unread.push(file); return undefinedIfUnreadable(error); });
        if (record === undefined) continue;
        if (ids.has(record.id)) doomed.push(record);
        else kept.add(sessionNameOf(record));
      }
      // A chat that cannot be read has its name in the list. When it has none there, it can have any name.
      const listed = unread.length === 0 ? [] : await chatsInLists(this.root);
      for (const { file, record } of listed) if (unread.includes(file)) kept.add(sessionNameOf(record));
      const isAnyName = unread.some((file) => !listed.some((chat) => chat.file === file));
      for (const record of doomed) {
        const name = sessionNameOf(record), shared = name === "" || isAnyName || kept.has(name);
        for (const file of savedToolOutputFiles(outputRoot, shared ? "" : name, record)) await rm(file, { force: true });
        if (!shared) await rm(toolOutputSessionDirectory(outputRoot, name), { recursive: true, force: true });
      }
    }
    await rm(this.searchIndexPath, { force: true });
  }

  /** Remove one record as {@link deleteRecordUnderLock} does, also on a disk with no room for the lock. */
  async deleteRecord(id: string): Promise<boolean> {
    const recordFile = path.join(this.recordsDir, chatSessionRecordFileName(id)), existed = await fileExists(recordFile);
    try {
      return await this.deleteRecordUnderLock(id);
    } catch (error) {
      if (!needsRoom(error)) throw error;
      // The lock and the index need room, taking the files away does not, and it frees some for them.
      await refuseLinkedChatSessionStore(this.root);
      await this.removeTracesLocked(new Set([id]));
      await rm(recordFile, { force: true });
      noteDeletedRecords(this.root, [id]);
      const removed = await this.deleteRecordUnderLock(id).catch(async (again: unknown) => {
        // Another window can have saved it again since, and the old one-file store can still hold it.
        if (await fileExists(recordFile) || (await readJsonArray(this.legacyPath))?.some((row) => isRowOf(row, id)) === true) throw again;
        return false;
      });
      return existed || removed;
    }
  }

  /** The record with what names its project when the write below masks the project id. */
  private async withProjectKey(record: DurableRunRecord): Promise<DurableRunRecord> {
    const values = await this.currentSecretValues();
    return withSessionProjectKey(record, (text) => redactSecretsInText(text, { values }));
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
    this.secretValues = Promise.all([this.secretValues ?? Promise.resolve([]), valuesToMaskWhenSaving()])
      .then(([previous, current]) => [...new Set([...previous, ...current])]);
    return this.secretValues;
  }

  /** The file of an earlier release without the removed chats. Through a link the person made, the file it leads to is written: a new file in its place would leave them in the old one. */
  private async writeOlderChats(kept: readonly unknown[]): Promise<void> {
    await this.writeJsonAtomic(await realpath(this.legacyPath).catch(() => this.legacyPath), kept);
  }

  /** Fix-pass write convention: 0600 tmp + rename, never a partial file at the final path. Returns the masked text written. */
  private async writeJsonAtomic(filePath: string, value: unknown, space = 2): Promise<string> {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    // A key typed into a prompt or printed by a tool must not outlive the turn in a plaintext file: each string is
    // masked by shape and by the values of the keys this process holds (env and connect store).
    const values = await this.currentSecretValues();
    assertHeldSecretAdmission();
    // The derived search index gets no memo: it would push the chat's own strings out of the record's.
    const memo = filePath === this.indexPath ? this.indexMemo : filePath === this.searchIndexPath ? undefined : this.recordMemo;
    const text = `${stringifyForSaving(value, values, space, memo)}\n`;
    assertHeldSecretAdmission();
    await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    try {
      await renameWithRetry(tmpPath, filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
    if (memo === this.recordMemo) {
      this.lastRecordWrite = { filePath, text, values };
    }
    return text;
  }

  /** Remove record `id` when it holds no message and nothing was saved in it since it was created; every other record stays. */
  async removeUnused(id: string): Promise<void> {
    await this.ensureReady();
    await withFileStoreLock(this.indexPath, STORE_NAME, async () => {
      const file = chatSessionRecordFileName(id);
      const record = await this.readRecordFile(file);
      if (record?.id !== id || record.updatedAt !== record.createdAt || indexedTranscript(record).length > 0) return;
      await rm(path.join(this.recordsDir, file), { force: true });
      await this.reconcileIndexLocked();
    });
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
        if (
          text.length > MASK_AHEAD_TEXT_CHARS ||
          (text.length > MASK_AHEAD_HIDDEN_TEXT_CHARS && HIDDEN_CHARACTER.test(text)) ||
          holdsLongWord(text) ||
          holdsManyFlags(text)
        )
          continue;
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
}

/** A key press waits for one slice at most: this long, plus the text that crosses the end of it. */
const MASK_AHEAD_SLICE_MS = 6;
const MASK_AHEAD_TEXT_CHARS = 32_000;
/** The same for a text that holds a {@link HIDDEN_CHARACTER}: the rules run over it more than once. */
const MASK_AHEAD_HIDDEN_TEXT_CHARS = 8_000;
/** A character that shows as nothing or as an odd blank, raw or as a JSON escape. */
const HIDDEN_CHARACTER =
  /(?![\t\n\r])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\u00a0\u202f\u2800]|\\u/u;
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

/** Capability probe: take back a record nothing was saved in since it was created. */
export interface ChatSessionUnusedRemoval {
  removeUnused(id: string): Promise<void>;
}

const SEARCH_GRAM_LENGTH = 3;

/** What a chat is opened by: its name, its project and its user. A record without a name is only itself. */
function sessionIdentity(record: DurableRunRecord): string {
  const name = sessionNameOf(record);
  if (name === "") return JSON.stringify([record.id]);
  const user = ownField(record.metadata ?? {}, CHAT_SESSION_USER_METADATA_KEY);
  return JSON.stringify([name, sessionProjectRefs(record).map(projectKeyOfRef).sort(), typeof user === "string" && user !== "" ? user : null]);
}

function sessionNameOf(record: DurableRunRecord): string {
  const name = ownField(record.metadata ?? {}, "chatSessionId");
  return typeof name === "string" ? name : "";
}

/**
 * Read-only listing for callers that only look (tab completion, `--continue`, archive export):
 * the records `list()` would return, without creating, locking, migrating or quarantining
 * anything. A missing store reads as empty and an unreadable file is skipped; `onUnreadable` is
 * called once for each. A store not yet migrated also shows its legacy records, the ones its first
 * real open would copy in.
 */
export async function peekChatSessionRecords(storePath: string, onUnreadable?: () => void): Promise<DurableRunRecord[]> {
  const root = chatSessionStoreV2Root(storePath);
  const recordsDir = path.join(root, "records");
  const files = await readdir(recordsDir).then(
    (names) => names.filter((name) => name.endsWith(".json")),
    (error: unknown) => { if (isMissingFileError(error)) return []; throw error; }
  );
  const records: DurableRunRecord[] = [];
  for (const file of files) {
    const record = await peekJson(path.join(recordsDir, file));
    if (isDurableRunRecord(record)) records.push(withOwnSessionName(record));
    else if (record !== PEEK_MISSING) onUnreadable?.();
  }
  if (!(await fileExists(path.join(root, "migration.json")))) {
    const legacy = await peekJson(path.resolve(storePath));
    if (!Array.isArray(legacy) && legacy !== PEEK_MISSING) onUnreadable?.();
    const present = new Set(files);
    for (const record of Array.isArray(legacy) ? legacy : []) {
      if (!isDurableRunRecord(record)) { onUnreadable?.(); continue; }
      const file = chatSessionRecordFileName(record.id);
      if (!present.has(file)) {
        present.add(file);
        records.push(withOwnSessionName(record));
      }
    }
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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

/** Whether a row was made from the file as it is now. A row an older version wrote has no time, so its file is read once more. */
function rowMatchesFile(row: ChatSessionIndexEntry, file: RecordFileStat | undefined): boolean {
  return file !== undefined && row.size === file.size && row.mtimeMs === file.mtimeMs;
}

function indexIsOutOfDate(entries: readonly ChatSessionIndexEntry[], files: ReadonlyMap<string, RecordFileStat>): boolean {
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

async function readJsonArray(filePath: string): Promise<unknown[] | undefined> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch (error) {
    return isMissingFileError(error) ? undefined : undefined;
  }
}

function needsRoom(error: unknown): boolean {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOSPC" || code === "EDQUOT";
}

function isRowOf(row: unknown, id: string): boolean {
  return row !== null && typeof row === "object" && !Array.isArray(row) && (row as Record<string, unknown>)["id"] === id;
}

/** Remove a session record when the backing store supports the v2 deletion capability. */
export async function deleteChatSessionRecord(store: DurableRunStore, recordId: string): Promise<boolean> {
  const candidate = store as Partial<ChatSessionRecordDeletion>;
  if (typeof candidate.deleteRecord !== "function") return false;
  const deleted = await candidate.deleteRecord.call(store, recordId);
  if (deleted) forgetSessionRecord(store, recordId);
  return deleted;
}

/**
 * The record without the memory brief a chat puts at the end of its instructions (living-memory-hook.ts). The brief quotes
 * remembered facts and is built again on every turn, so a saved copy would only outlive the facts when they are deleted.
 */
function withoutLivingBrief(record: DurableRunRecord): DurableRunRecord {
  const instructions: unknown = record.agent?.instructions;
  const start = typeof instructions === "string" ? instructions.indexOf(LIVING_BRIEF_MARKER) : -1;
  return start < 0 ? record : { ...record, agent: { ...record.agent, instructions: (instructions as string).slice(0, start).trimEnd() } };
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The file is there and this user may not read it. */
function isUnreadableFileError(error: unknown): boolean {
  return ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function undefinedIfUnreadable(error: unknown): undefined {
  if (!isUnreadableFileError(error)) throw error;
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { readableCompactSummary } from "./auto-compaction.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { TOOL_OUTPUT_DIRECTORY, savedToolOutputFiles, toolOutputSessionDirectory } from "./tui/tool-output-artifacts.js";
import { createSavedTextMemo, maskingAhead, stringifyForSaving, valuesToMaskWhenSaving } from "../saved-text-masking.js";
import { cameWithUntrustedFolder, leadsOutOfRepository } from "../project-data-gate.js";

/**
 * When a version without the merge of session-controls.ts (1.10.0 and before) saved this record last: it writes its own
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

/** Longer texts are not told apart by their length: masking them once more would cost the save time. */
const MARKED_TEXT_CHARS = 20_000;

/**
 * "<number>:<length>:<length of its answer>" of the last user message, or of message `number`, as they are on disk;
 * undefined when there is no such message.
 */
function lastMessageMark(record: DurableRunRecord, secrets: readonly string[], number?: number): string | undefined {
  const saved = record.metadata?.transcript;
  const rows = (Array.isArray(saved) ? saved : []).flatMap((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return [];
    const content = ownField(row, "content");
    return typeof content === "string" ? [{ user: ownField(row, "role") === "user", content }] : [];
  });
  const asked = rows.flatMap((row, index) => (row.user ? [index] : []));
  const at = number ?? asked.length;
  const index = asked[at - 1];
  if (index === undefined) return undefined;
  const length = (text: string): string | number =>
    text.length > MARKED_TEXT_CHARS ? "long" : (JSON.parse(stringifyForSaving(text, secrets)) as string).length;
  const answer = rows[index + 1];
  return `${at}:${length(rows[index]!.content)}:${answer === undefined || answer.user ? 0 : length(answer.content)}`;
}
import { textStart } from "../society/text-start.js";

/** A chat as a list of the store names it: what its row says, as a record without messages, and the name of its record file. */
export interface ListedChat {
  readonly record: DurableRunRecord;
  readonly file: string;
}

const isSetAsideList = (name: string): boolean => name.startsWith("index.json.corrupt-");

/**
 * The lists in the store folder `root` that can be read: `index.json`, then each one that was set aside as
 * `index.json.corrupt-<time>`. A row has the first words of its chat.
 */
async function listsOfChats(root: string, isWanted = (name: string): boolean => name === "index.json" || isSetAsideList(name)): Promise<Array<{ readonly name: string; readonly body: object; readonly rows: readonly unknown[] }>> {
  const files = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map(({ name }) => name).sort();
  const lists = [];
  for (const name of files.filter(isWanted)) {
    const body = await readFile(path.join(root, name), "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined);
    if (body === null || typeof body !== "object") continue;
    const rows = ownField(body as { entries?: unknown }, "entries");
    if (ownField(body as { protocol?: unknown }, "protocol") === CHAT_SESSION_INDEX_PROTOCOL && Array.isArray(rows)) lists.push({ name, body, rows });
  }
  return lists;
}

function rowText(row: unknown, name: string): string | undefined {
  const value = row !== null && typeof row === "object" ? ownField(row as Record<string, unknown>, name) : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Every chat that a list of the store in `root` names, each once. */
export async function chatsInLists(root: string): Promise<ListedChat[]> {
  const chats = new Map<string, ListedChat>();
  for (const row of (await listsOfChats(root)).flatMap(({ rows }) => rows)) {
    const id = rowText(row, "id"), file = rowText(row, "file");
    if (id === undefined || chats.has(id)) continue;
    const projectId = rowText(row, "projectId"), projectKey = rowText(row, "projectKey"), chatSessionId = rowText(row, "chatSessionId"), userId = rowText(row, "userId");
    const { metadata } = indexedSession({ ...(projectId !== undefined ? { projectId } : {}), ...(projectKey !== undefined ? { projectKey } : {}) });
    const record = {
      id, createdAt: rowText(row, "createdAt") ?? "", updatedAt: rowText(row, "updatedAt") ?? "",
      metadata: { ...metadata, ...(chatSessionId !== undefined ? { chatSessionId } : {}), ...(userId !== undefined ? { [CHAT_SESSION_USER_METADATA_KEY]: userId } : {}) }
    } as unknown as DurableRunRecord;
    chats.set(id, { record, file: file !== undefined && isRecordFileName(file) ? file : chatSessionRecordFileName(id) });
  }
  return [...chats.values()];
}

/** Takes the rows of `ids` out of the lists that were set aside. One that cannot be read or written stays as it is. */
export async function dropSetAsideRows(root: string, ids: ReadonlySet<string>): Promise<void> {
  for (const { name, body, rows } of await listsOfChats(root, isSetAsideList)) {
    const kept = rows.filter((row) => !ids.has(rowText(row, "id") ?? ""));
    if (kept.length === rows.length) continue;
    try {
      writeFileAtomicSync(path.join(root, name), `${JSON.stringify({ ...body, entries: kept }, null, 2)}\n`);
    } catch {
      // The delete goes on. An erase looks into the file again and names it.
    }
  }
}
