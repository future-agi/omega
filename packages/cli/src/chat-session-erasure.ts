/**
 * (S8): the saved chat sessions `omega memory erase --transcripts` erases, with one value-free receipt per session.
 *
 * The store is the one `omega chat` writes (chat/session-controls.ts `resolveSessionStorePath`): `.omega/chat-sessions.json`
 * relative to the current folder, or `--session-store <path>`. The chat keeps one file per session record beside it
 * (chat/session-store-v2.ts: `<store>.v2/records/<record>.json` and a derived `index.json`) and leaves the single-file store
 * an older chat wrote in place. An erase removes the selected record files, their index rows and their rows in that older
 * file, under the store's own lock.
 *
 * Selection (the same OR as the record selection, read from the fields the chat stamps on a session record):
 *  - `--user <id>`: a session whose metadata `userId` is that id (chat/chat-user-id.ts CHAT_SESSION_USER_METADATA_KEY);
 *  - `--workspace-id <project>`: a session of that chat project (its `projectId`);
 *  - `--sessions a,b`: a session with one of those chat session ids that names no other user, and, with `--workspace-id`,
 *    no other project. A session id is not unique across users, so a session id alone does not reach a user's session.
 *
 * A receipt is verified when the record is gone, the session does not load for its project and user, and no stored row
 * holds its transcript: no other session record whose transcript carries the same messages in the same order, no index row
 * naming its record, and no other file in the store folder (a quarantined copy, a stray temporary file) holding the text of
 * one of its messages. A holder is named by session id or file name; no transcript text is on a line or in a receipt.
 *
 * A file of the store that cannot be read does not stop the erase. What can be read is erased, `index.json` is written anew
 * from the records, and every other such file is a holder of each receipt: it can hold anything, so nothing is verified.
 *
 * Which sessions hold a receipt follows the record copy scope (fi-security ruling (A) on session holders): a session
 * the erasure could own (the same user, or no user in the same project or session) is named; another user's session holds it
 * only when it derives from the erased session (its fork lineage reaches it, so it carries the erased session's turns), and
 * the line and the receipt then give {@link CHAT_SESSION_DERIVED_HOLDER_REASON} with no session id and no user; another
 * user's session that carries the same text on its own is not counted and not named.
 *
 * A `--sessions` id reaches a session with no user, as a session id reaches a memory record with no owner.
 */
import { chmod, lstat, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDurableRunRecord, renameWithRetry, withFileStoreLock, type DurableRunRecord, type JsonObject, type Message } from "@omega/core";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat/chat-user-id.js";
import { CHAT_SESSION_METADATA_KEY, countTurns, loadSessionTranscript, restoreTranscript } from "./chat/session-controls.js";
import { withOwnSessionName } from "./chat/session-name.js"; import { sessionIsOfProject, sessionProjectRef, sessionProjectRefs, sessionStartFolder } from "./chat/session-project.js"; import { readFolderProjectId } from "./chat/workspace-id.js"; import { CHAT_SESSION_INDEX_PROTOCOL, ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root, chatsInLists, dropSetAsideRows, LinkedChatSessionStoreError, refuseLinkedChatSessionStore } from "./chat/session-store-v2.js";
import { removeSessionPrompts, unattributedPromptsLine } from "./chat/tui/input-history-store.js"; import { deletedPromptSession } from "./chat/deleted-prompt-session.js"; import { noteDeletedRecords } from "./chat/deleted-session-records.js";
import { TOOL_OUTPUT_DIRECTORY, savedToolOutputFiles, toolOutputSessionDirectory } from "./chat/tui/tool-output-artifacts.js";

/** The session store `omega chat` writes when no `--session-store` is given, relative to the current folder. */
export const DEFAULT_CHAT_SESSION_STORE = ".omega/chat-sessions.json";
export const CHAT_SESSION_ERASURE_PROTOCOL = "omega-chat-session-erasure/v1" as const;
/** The name the session store's own lock reports (chat/session-store-v2.ts STORE_NAME). */
const STORE_NAME = "chat session store v2";
/** Holders named on one line before the count of the rest. */
const SHOWN_HOLDERS = 3;
/** A message shorter than this is not looked for in a file that is not a session record: a short reply is too common to name a copy. */
const RAW_MATCH_MIN = 8;

export interface ChatSessionEraseSelection {
  readonly ownerId?: string;
  readonly workspaceId?: string;
  readonly sessionIds?: readonly string[];
}

/** One selected session, as the screen and the dry run show it. */
export interface ChatSessionMatch {
  readonly sessionId: string;
  readonly recordId: string;
  readonly turns: number;
  /** The files of long tool output saved for it, relative to the store folder; they are erased with the session. */
  readonly savedOutputs?: readonly string[];
}

/** The receipt of one erased session: ids, counts and verdicts, no transcript text. */
export interface ChatSessionErasureReceipt {
  readonly kind: "chat-session";
  readonly protocol: typeof CHAT_SESSION_ERASURE_PROTOCOL;
  readonly sessionId: string;
  readonly recordId: string;
  readonly turnsRemoved: number;
  /** The record file is gone from the store. */
  readonly erased: boolean;
  /** The session still loads for its project and user. */
  readonly loads: boolean;
  /** The stored rows holding its transcript: other sessions by session id, other files by file name or {@link CHAT_SESSION_UNNAMED_FILE_HOLDER}. */
  readonly heldBy: readonly string[];
  /** Present when a session of another user derived from this one holds its transcript; it names no session and no user. */
  readonly heldReason?: typeof CHAT_SESSION_DERIVED_HOLDER_REASON | typeof CHAT_SESSION_COPY_REASON;
  readonly verified: boolean;
  /** Its prompts are still in the prompt history: the file could not be changed. */
  readonly promptsKept?: true;
  /** Entries of the prompt history that name no session, or another one, and may be from the erased ones. */
  readonly promptsUnattributed?: number;
  /** Some of those are likely from this erase: a session was compacted, so its older prompts could not be found by their text. */
  readonly promptsIncomplete?: true;
  readonly reason: string;
  readonly requestedBy: string;
  readonly erasedAt: string;
}

/**
 * The session records of the store at `storePath`, read without opening the store, so a dry run writes nothing (opening it
 * makes its folder and copies the single-file store's rows into it): every record file of the per-session folder, then each
 * row of the single-file store whose id no record file holds (a row the one-shot copy did not carry over).
 */
export async function listChatSessionRecords(storePath: string): Promise<DurableRunRecord[]> {
  const recordsDir = path.join(chatSessionStoreV2Root(storePath), "records");
  const byId = new Map<string, DurableRunRecord>();
  for (const name of (await names(recordsDir)).filter((file) => file.endsWith(".json"))) {
    const record = await readJson(path.join(recordsDir, name));
    if (isDurableRunRecord(record) && !byId.has(record.id)) byId.set(record.id, record);
  }
  const legacy = await readJson(storePath);
  if (Array.isArray(legacy)) for (const row of legacy) if (isDurableRunRecord(row) && !byId.has(row.id)) byId.set(row.id, row);
  return [...byId.values()].map(withOwnSessionName)
    .filter((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** The files of the store at `storePath` that are there and cannot be read, by name: their sessions are not in {@link listChatSessionRecords}. */
export async function unreadableChatSessionFiles(storePath: string): Promise<string[]> {
  return (await closedChatFiles(storePath)).map((file) => path.basename(file));
}

/** The paths of those files, and of their folder when it cannot be listed. */
async function closedChatFiles(storePath: string): Promise<string[]> {
  const recordsDir = path.join(chatSessionStoreV2Root(storePath), "records"), { files, unread } = await filesOf(recordsDir);
  return [...unread, ...await closedOf([storePath, ...files.filter((name) => name.endsWith(".json")).map((name) => path.join(recordsDir, name))])];
}

/** The ones of `files` that are there and are no file that this user can open. */
async function closedOf(files: readonly string[]): Promise<string[]> {
  const closed: string[] = [];
  for (const file of files) {
    try {
      const handle = await open(file);
      try { if (!(await handle.stat()).isFile()) closed.push(file); } finally { await handle.close(); }
    } catch (error) {
      if (!isAbsent(error)) closed.push(file);
    }
  }
  return closed;
}

/**
 * Every file of the store at `storePath` that is there and cannot be read, with its path: a session's own, or the index or one that was set aside, which
 * hold the first words of each chat. An erase that cannot look into one cannot tell that the words are gone.
 */
export async function unreadableStoreFiles(storePath: string): Promise<string[]> {
  const root = chatSessionStoreV2Root(storePath), { files, unread } = await filesOf(root);
  return [...await closedChatFiles(storePath), ...unread, ...await closedOf(files.map((name) => path.join(root, name)))];
}

/**
 * The sessions of the store whose own file cannot be read: those that a list names (`listed`, without their messages), and the names of the files that no
 * list tells of (`unknown`). They stay, with what an erased session of the same name shares with them.
 */
export async function unreadableChats(storePath: string): Promise<{ readonly listed: DurableRunRecord[]; readonly unknown: string[] }> {
  const unread = await unreadableChatSessionFiles(storePath), chats = unread.length === 0 ? [] : await chatsInLists(chatSessionStoreV2Root(storePath));
  return {
    listed: chats.filter(({ file }) => unread.includes(file)).map(({ record }) => withOwnSessionName(record)),
    unknown: unread.filter((name) => !chats.some(({ file }) => file === name))
  };
}

/**
 * The sessions of the store that only a list still names, without their messages: their file is gone, their first words are not. `saved`: the records of
 * {@link listChatSessionRecords}.
 */
export async function chatsOnlyInLists(storePath: string, saved: readonly DurableRunRecord[]): Promise<DurableRunRecord[]> {
  // The lists first: a chat saves its record before its row, so one that is saved meanwhile has its file in the listing.
  const root = chatSessionStoreV2Root(storePath), chats = await chatsInLists(root), there: readonly string[] | undefined = await readdir(path.join(root, "records")).catch((error: unknown) => isAbsent(error) ? [] : undefined);
  if (there === undefined) return []; // whether a file is gone is not known
  const ids = new Set(saved.map(({ id }) => id)), files = new Set(there);
  return chats
    .filter(({ record: { id }, file }) => !ids.has(id) && !files.has(file) && !files.has(chatSessionRecordFileName(id)))
    .map(({ record }) => withOwnSessionName(record))
    .filter((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined);
}

function isAbsent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Whether `record` (a chat session record) is selected; see the module comment. */
export function chatSessionEraseSelects(record: DurableRunRecord, selection: ChatSessionEraseSelection): boolean {
  const sessionId = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY);
  if (sessionId === undefined) return false;
  const userId = nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY));
  const ofProject = (workspaceId: string): boolean => sessionIsOfProject(record, workspaceId);
  if (selection.ownerId !== undefined && userId === selection.ownerId) return true;
  if (selection.workspaceId !== undefined && ofProject(selection.workspaceId)) return true;
  return (selection.sessionIds ?? []).includes(sessionId)
    && (userId === undefined || userId === selection.ownerId)
    && (selection.workspaceId === undefined || sessionProjectRefs(record).length === 0 || ofProject(selection.workspaceId));
}

export function chatSessionMatch(record: DurableRunRecord): ChatSessionMatch {
  return { sessionId: metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "", recordId: record.id, turns: countTurns(restoreTranscript(record)) };
}

/**
 * {@link chatSessionMatch} with the saved output files the erase removes too, or why this store cannot be erased from: a
 * folder of it is a link ({@link refuseLinkedChatSessionStore}). A dry run asks the same, so it answers as the erase would.
 */
export async function chatSessionMatchesWithOutputs(storePath: string, records: readonly DurableRunRecord[]): Promise<ChatSessionMatch[] | string> {
  const root = chatSessionStoreV2Root(storePath);
  try {
    await refuseLinkedChatSessionStore(root);
  } catch (error) {
    if (error instanceof LinkedChatSessionStoreError) return error.message;
    throw error;
  }
  const others = await otherSessionNames(storePath, new Set(records.map(({ id }) => id)));
  return records.map((record) => {
    const match = chatSessionMatch(record);
    const files = savedToolOutputFiles(path.join(root, TOOL_OUTPUT_DIRECTORY), others.isAnyName || others.names.has(match.sessionId) ? "" : match.sessionId, record);
    return files.length === 0 ? match : { ...match, savedOutputs: files.map((file) => path.relative(root, file)) };
  });
}

/** The names of the sessions of the store that `ids` leaves. `isAnyName`: one of them cannot be read and no list names it, so it can have any name. */
async function otherSessionNames(storePath: string, ids: ReadonlySet<string>): Promise<{ readonly names: ReadonlySet<string>; readonly isAnyName: boolean }> {
  const { listed, unknown } = await unreadableChats(storePath);
  return { names: new Set([...await listChatSessionRecords(storePath), ...listed].filter(({ id }) => !ids.has(id)).map((record) => chatSessionMatch(record).sessionId)), isAnyName: unknown.length > 0 };
}

/** The receipt file of a session record: `<recordId>.json`, or the store's own safe file name for an id that is not one. */
export function chatSessionReceiptFile(receiptDir: string, recordId: string): string {
  const plain = path.basename(recordId) === recordId && recordId !== "." && recordId !== ".." && /^[A-Za-z0-9._-]+$/u.test(recordId);
  return path.join(receiptDir, plain ? `${recordId}.json` : chatSessionRecordFileName(recordId));
}

/**
 * Erase `records` from the store at `storePath` under its lock (the record files, their index rows and their rows in the
 * single-file store), then read the store back for each one and write its receipt to `receiptDir`.
 */
export async function eraseChatSessions(
  storePath: string,
  records: readonly DurableRunRecord[],
  receiptDir: string,
  options: { readonly reason: string; readonly requestedBy: string; readonly env?: NodeJS.ProcessEnv }
): Promise<ChatSessionErasureReceipt[]> {
  if (records.length === 0) return [];
  const doomed = records.map((record) => deletedPromptSession(record, chatSessionMatch(record).sessionId));
  const root = chatSessionStoreV2Root(storePath);
  const recordsDir = path.join(root, "records");
  const indexPath = path.join(root, "index.json");
  const ids = new Set(records.map((record) => record.id));
  const others = await withFileStoreLock(indexPath, STORE_NAME, async () => {
    await refuseLinkedChatSessionStore(root);
    // A session that stays can have the same name, and then the folder of its saved outputs is its too: only the files the record lists go.
    const others = await otherSessionNames(storePath, ids);
    noteDeletedRecords(root, [...ids]);
    for (const record of records) await rm(path.join(recordsDir, chatSessionRecordFileName(record.id)), { force: true });
    // A record file stored under another name goes too: each remaining record file is read for its id.
    for (const name of (await names(recordsDir)).filter((file) => file.endsWith(".json"))) {
      const stored = await readJson(path.join(recordsDir, name));
      if (isDurableRunRecord(stored) && ids.has(stored.id)) await rm(path.join(recordsDir, name), { force: true });
    }
    // A record file stored under another name (a row of the index names its file) goes too.
    const index = await readJson(indexPath);
    const rows = isObject(index) && Array.isArray(index["entries"]) ? index["entries"].filter(isObject) : undefined;
    if (rows !== undefined) {
      for (const row of rows) {
        if (typeof row["id"] === "string" && ids.has(row["id"]) && typeof row["file"] === "string" && path.basename(row["file"]) === row["file"]) {
          await rm(path.join(recordsDir, row["file"]), { force: true });
        }
      }
      const kept = rows.filter((row) => !(typeof row["id"] === "string" && ids.has(row["id"])));
      if (kept.length !== rows.length) await writeJsonAtomic(indexPath, { protocol: CHAT_SESSION_INDEX_PROTOCOL, updatedAt: new Date().toISOString(), entries: kept });
    } else if ((await lstat(indexPath).catch(() => undefined))?.isFile() === true) {
      // A list that cannot be read, or is none, can hold their first words. The store writes a missing one anew from the records; it would keep this one.
      // One that cannot be deleted stays, and is named like any other file that cannot be read.
      await rm(indexPath, { force: true }).catch(() => undefined);
    }
    await dropSetAsideRows(root, ids);
    // The complete long tool outputs a session saved beside the store go with it: the files the dry run names, then the
    // session's own folder (a folder that is a link is removed as a link; what it points at stays).
    const toolOutputRoot = path.join(root, TOOL_OUTPUT_DIRECTORY);
    for (const record of records) {
      const { sessionId: name } = chatSessionMatch(record), sessionId = others.isAnyName || others.names.has(name) ? "" : name;
      for (const file of savedToolOutputFiles(toolOutputRoot, sessionId, record)) await rm(file, { force: true });
      if (sessionId !== "") await rm(toolOutputSessionDirectory(toolOutputRoot, sessionId), { recursive: true, force: true });
    }
    // The derived search index names record ids: drop it, and the store rebuilds it from the remaining records.
    await rm(path.join(root, "search-index.json"), { force: true });
    // The single-file store an older chat wrote: its rows of these records go, the rest stay as they were.
    const legacy = await readJson(storePath);
    if (Array.isArray(legacy)) {
      const kept = legacy.filter((row) => !(isObject(row) && typeof row["id"] === "string" && ids.has(row["id"])));
      if (kept.length !== legacy.length) await writeJsonAtomic(await realpath(storePath), kept); // the file behind a link: a write puts a new file in the place of the link
    }
    return others;
  });
  const stored = await storedRows(storePath, records);
  const { promptsKept, promptsUnattributed, incomplete } = removeSessionPrompts(doomed, options.env);
  const fresh = openStore(storePath);
  // A file that cannot be read can stop this look. It is a holder of every receipt then, so none says more than is known.
  const unlessUnread = <T>(look: Promise<T>): Promise<T | undefined> => look.catch((error: unknown) => { if (stored.unread.length === 0) throw error; return undefined; });
  const erasedAt = new Date().toISOString();
  const receipts: ChatSessionErasureReceipt[] = [];
  for (const record of records) {
    const match = chatSessionMatch(record);
    const erased = (await unlessUnread(fresh.get(record.id))) === undefined && !stored.records.some((row) => row.id === record.id);
    const userId = nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY));
    const loaded = await unlessUnread(loadSessionTranscript(fresh, match.sessionId, sessionProjectRef(record), userId));
    const loads = loaded?.ok === true && loaded.recordId === record.id;
    const { heldBy, derived } = holdersOf(record, stored, records), outputs = toolOutputSessionDirectory(path.join(root, TOOL_OUTPUT_DIRECTORY), match.sessionId);
    if (others.isAnyName && !others.names.has(match.sessionId) && (await names(outputs)).length > 0) heldBy.push(`${path.relative(root, outputs)}, which can be of a session that cannot be read`);
    const receipt: ChatSessionErasureReceipt = {
      kind: "chat-session",
      protocol: CHAT_SESSION_ERASURE_PROTOCOL,
      sessionId: match.sessionId,
      recordId: record.id,
      turnsRemoved: match.turns,
      erased,
      loads,
      heldBy,
      ...(derived ? { heldReason: CHAT_SESSION_DERIVED_HOLDER_REASON } : {}),
      verified: erased && !loads && heldBy.length === 0 && !derived,
      ...(promptsKept ? { promptsKept: true as const } : {}),
      ...(promptsUnattributed > 0 ? { promptsUnattributed } : {}),
      ...(incomplete ? { promptsIncomplete: true as const } : {}),
      reason: options.reason,
      requestedBy: options.requestedBy,
      erasedAt
    };
    const file = chatSessionReceiptFile(receiptDir, record.id);
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(file, 0o644);
    receipts.push(receipt);
  }
  return receipts;
}

/** `chat session dana-1 erased · 2 turns removed · verified ✓`, with what failed when it does not verify. */
export function summarizeChatSessionErasure(receipt: ChatSessionErasureReceipt, show: (value: string) => string): string {
  const parts = [`chat session ${show(receipt.sessionId)} ${receipt.erased ? "erased" : "NOT erased"}`, `${turnWords(receipt.turnsRemoved)} removed`];
  if (receipt.loads) parts.push("STILL LOADS ⚠");
  if (receipt.heldBy.length > 0) {
    const more = receipt.heldBy.length > SHOWN_HOLDERS ? ` and ${receipt.heldBy.length - SHOWN_HOLDERS} more` : "";
    parts.push(`held by ${receipt.heldBy.slice(0, SHOWN_HOLDERS).map(show).join(", ")}${more}`);
  }
  if (receipt.heldReason !== undefined) parts.push(receipt.heldReason); // no session id, no user, no count
  parts.push(receipt.verified ? "verified ✓" : "VERIFY FAILED ✗");
  return parts.join(" · ");
}

/** The dry run's line for a selected session: `chat session dana-1 · 2 turns`. */
export function chatSessionMatchLine(match: ChatSessionMatch, show: (value: string) => string): string {
  return `chat session ${show(match.sessionId)} · ${turnWords(match.turns)}`;
}

/** Whether an erase of sessions left nothing it was asked to remove: every session verified, and its prompts gone from the prompt history. */
export function chatSessionsFullyErased(receipts: readonly ChatSessionErasureReceipt[]): boolean {
  return receipts.every((receipt) => receipt.verified && receipt.promptsKept !== true && receipt.promptsIncomplete !== true);
}

/** What the erase left of the prompts, in one line each; none when nothing is left. */
export function chatSessionPromptLines(receipts: readonly ChatSessionErasureReceipt[], historyFile: string): readonly string[] {
  const unattributed = receipts[0]?.promptsUnattributed ?? 0;
  return [
    ...(receipts.some((receipt) => receipt.promptsKept === true) ? [`its prompts are still in the prompt history: ${historyFile} could not be changed; delete the file to remove them`] : []),
    ...(unattributed > 0 ? [unattributedPromptsLine(unattributed)] : [])
  ];
}

/** The dry run's lines for the saved output of a selected session: `chat session dana-1 · saved output tool-output/…/….txt`. */
export function chatSessionOutputLines(match: ChatSessionMatch, show: (value: string) => string): string[] {
  return (match.savedOutputs ?? []).map((file) => `chat session ${show(match.sessionId)} · saved output ${show(file)}`);
}

/** `2 chat sessions erased, 2 verified · ` for the count line. */
export function chatSessionCountWords(receipts: readonly ChatSessionErasureReceipt[]): string {
  const erased = receipts.filter((receipt) => receipt.erased).length;
  return `${erased} chat session${erased === 1 ? "" : "s"} erased, ${receipts.filter((receipt) => receipt.verified).length} verified · `;
}

function turnWords(turns: number): string {
  return `${turns} turn${turns === 1 ? "" : "s"}`;
}

export interface StoredRows {
  /** Every session record the store folder and the single-file store hold, with where each was read. */
  readonly records: ReadonlyArray<DurableRunRecord & { readonly from: string }>;
  /** The record ids an index row names, each with the files that have it: `index.json`, or one that was set aside. */
  readonly indexed: ReadonlyMap<string, readonly string[]>;
  /** Every other file of the store folder, by name, with its text. */
  readonly other: ReadonlyArray<{ readonly name: string; readonly text: string }>;
  /** Each file that is there and cannot be read, by name: it may hold anything. A file of another folder, here and in `other`, has its path as its name. */
  readonly unread: readonly string[];
  /** The projects that save their records in the same folder and keep a list of them that was not found, and that folder. */
  readonly unfound?: { readonly place: string; readonly projects: readonly string[] };
}

/**
 * Everything the store keeps on disk after the erase: the single-file store, the folder's files and its record files. With them the lists of the same chats
 * that other projects keep, whose folders the records name: also those of `removed`, which are gone.
 */
export async function storedRows(storePath: string, removed: readonly DurableRunRecord[] = []): Promise<StoredRows> {
  const root = chatSessionStoreV2Root(storePath);
  const records: Array<DurableRunRecord & { readonly from: string }> = [];
  const indexed = new Map<string, string[]>();
  const beside = await filesOf(root), own = await filesOf(path.join(root, "records"));
  const other: Array<{ name: string; text: string }> = [], unread = [...beside.unread, ...own.unread].map((folder) => path.basename(folder));
  const files = [
    { file: storePath, name: path.basename(storePath) },
    ...beside.files.map((name) => ({ file: path.join(root, name), name })),
    ...own.files.map((name) => ({ file: path.join(root, "records", name), name }))
  ];
  for (const { file, name } of files) {
    const text = await readFile(file, "utf8").catch((error: unknown) => { if (!isAbsent(error)) unread.push(name); return undefined; });
    if (text === undefined) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (isDurableRunRecord(parsed)) { records.push({ ...parsed, from: name }); continue; }
    if (Array.isArray(parsed) && parsed.every(isDurableRunRecord)) { records.push(...parsed.map((row) => ({ ...row, from: name }))); continue; }
    if (isObject(parsed) && parsed["protocol"] === CHAT_SESSION_INDEX_PROTOCOL && Array.isArray(parsed["entries"])) {
      for (const row of parsed["entries"]) if (isObject(row) && typeof row["id"] === "string") indexed.set(row["id"], [...new Set([...(indexed.get(row["id"]) ?? []), name])]);
      continue;
    }
    if (isObject(parsed) && typeof parsed["protocol"] === "string" && parsed["protocol"].startsWith("omega-chat-session-store-migration/")) continue;
    other.push({ name, text });
  }
  const { lists, unfound } = await listsApart(root, [...records, ...removed]);
  for (const file of lists) await readFile(file, "utf8").then((text) => other.push({ name: file, text }), (error: unknown) => { if (!isAbsent(error)) unread.push(file); });
  return { records, indexed, other, unread, ...(unfound !== undefined ? { unfound } : {}) };
}

/**
 * The stored rows that hold `erased`'s transcript, by session id (a session record) or file name (any other file), and whether
 * another user's session derived from it holds it (`derived`). a session record that carries the transcript counts
 * only when the erasure could own it ({@link sessionCouldOwn}), and is then named; another user's session counts only when it
 * derives from the erased session ({@link derivedFromErased}), and is then not named; any other is not counted or named.
 * `removed`: the records this erase removed, where a fork's lineage is looked up too.
 */
function holdersOf(erased: DurableRunRecord, stored: StoredRows, removed: readonly DurableRunRecord[]): { heldBy: string[]; derived: boolean } {
  const transcript = restoreTranscript(erased);
  const holders = new Set<string>();
  const subject = sessionPlace(erased);
  const pool: DurableRunRecord[] = [...stored.records, ...removed.filter((record) => !stored.records.some((row) => row.id === record.id))];
  let derived = false;
  for (const row of stored.records) {
    if (row.id === erased.id) { holders.add(fileHolder(`record file ${row.from}`, row.from, subject, pool)); continue; }
    const rowTranscript = transcript.length > 0 ? restoreTranscript(row) : undefined;
    if (rowTranscript !== undefined && !sessionCouldOwn(subject, sessionPlace(row))) { derived ||= derivedHolder(row, rowTranscript, erased, transcript, subject.owner, pool); continue; }
      const sessionId = metadataString(row.metadata, CHAT_SESSION_METADATA_KEY);
    if (rowTranscript !== undefined && holdsRun(rowTranscript, transcript)) {
      holders.add(sessionId !== undefined ? `session ${sessionId}` : fileHolder(`record file ${row.from}`, row.from, subject, pool)); }
  }
  for (const list of stored.indexed.get(erased.id) ?? []) holders.add(list);
  const texts = transcript.map((message) => typeof message.content === "string" ? message.content : "").filter((text) => text.length >= RAW_MATCH_MIN);
  for (const file of stored.other) {
    if (file.text.includes(erased.id) || texts.some((text) => file.text.includes(text) || file.text.includes(JSON.stringify(text).slice(1, -1)))) holders.add(fileHolder(`file ${file.name}${path.basename(file.name).startsWith("index.json.corrupt-") ? " (a damaged list of the chats, which nothing uses: delete it)" : ""}`, path.basename(file.name), subject, pool));
  }
  for (const name of stored.unread) holders.add(fileHolder(`file ${name}, which cannot be read`, path.basename(name), subject, pool));
  const own = sessionProjectRefs(erased);
  if (stored.unfound?.projects.some((ref) => !own.includes(ref)) === true) holders.add(`the list of the chats in ${stored.unfound.place} that another project keeps, which cannot be found`);
  return { heldBy: [...holders], derived };
}

/** Whether `history` carries every message of `run` (role and text) in the same order, one after the other. */
function holdsRun(history: readonly Message[], run: readonly Message[]): boolean {
  for (let start = 0; start + run.length <= history.length; start += 1) {
    if (run.every((message, offset) => history[start + offset]!.role === message.role && history[start + offset]!.content === message.content)) return true;
  }
  return false;
}

function openStore(storePath: string): ChatSessionStoreV2 {
  return new ChatSessionStoreV2(storePath, { notify: () => undefined });
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJson(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, "utf8")) as unknown; } catch { return undefined; }
}

/**
 * Projects that share the folder of the records alone, through a link, each keep a list of all the chats in it, with their first words. This erase writes only
 * the one of `root`. Those of the others are looked for beside the records and in the folders where their chats were started. `unfound` is there when the
 * link is in `root`: then it is known that each other project has such a list.
 */
async function listsApart(root: string, records: readonly DurableRunRecord[]): Promise<{ readonly lists: readonly string[]; readonly unfound?: { readonly place: string; readonly projects: readonly string[] } }> {
  const real = (folder: string): Promise<string | undefined> => realpath(folder).catch(() => undefined);
  const [own, place] = await Promise.all([real(root), real(path.join(root, "records"))]);
  if (own === undefined || place === undefined) return { lists: [] };
  const isApart = path.dirname(place) !== own, roots = new Set(isApart ? [path.dirname(place)] : []), projects = new Set(records.flatMap(sessionProjectRefs)), looked = new Map<string, boolean>();
  for (const record of records) {
    const started = sessionStartFolder(record);
    if (started === undefined || !path.isAbsolute(started)) continue;
    if (!looked.has(started)) {
      const other = await real(path.join(started, ".omega", path.basename(root))), shares = other !== undefined && (await real(path.join(other, "records"))) === place;
      if (shares && other !== own) roots.add(other);
      looked.set(started, shares);
    }
    if (looked.get(started) === true) for (const ref of sessionProjectRefs(record)) projects.delete(ref);
  }
  if (isApart && path.basename(path.dirname(path.dirname(place))) === ".omega") {
    // The project that the link leads to has its list beside the records.
    const id = readFolderProjectId(path.dirname(path.dirname(path.dirname(place))));
    for (const record of records) if (sessionIsOfProject(record, id)) for (const ref of sessionProjectRefs(record)) projects.delete(ref);
  }
  const lists: string[] = [];
  for (const folder of roots) lists.push(...(await names(folder)).filter((name) => /^(?:search-)?index\.json(?:\.|$)/u.test(name)).map((name) => path.join(folder, name)));
  return { lists, ...(isApart && projects.size > 0 ? { unfound: { place, projects: [...projects] } } : {}) };
}

async function names(dir: string): Promise<string[]> {
  return (await filesOf(dir)).files;
}

/** The names of the files in `dir`. `unread` holds its path when it is there and cannot be listed. */
async function filesOf(dir: string): Promise<{ readonly files: string[]; readonly unread: string[] }> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => isAbsent(error) ? [] : undefined);
  return { files: (entries ?? []).filter((entry) => entry.isFile()).map((entry) => entry.name).sort(), unread: entries === undefined ? [dir] : [] };
}

/** 0600 temporary file and rename, the store's own write convention: no partial file at the final path. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.erase.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => undefined);
  try {
    await renameWithRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

// ---- follow-up a (fi-security ruling (A) covers session holders; the fix is scope): appended so no line above moves ----

/** The on-screen and receipt wording for a holder that is another user's session derived from the erased one. */
export const CHAT_SESSION_DERIVED_HOLDER_REASON = "a transcript derived from the erased record still holds the erased text";
/** Why a receipt is not verified when `/state move` copied the chats to a place that this erase could not clean or read. */
export const CHAT_SESSION_COPY_REASON = "a copy of the chats that /state move made is not known to be clean";
/** The session-record metadata key a fork records its base session in (chat/session-controls.ts createForkedSession). */
const FORKED_FROM_METADATA_KEY = "forkedFrom";

/** Where a session record sits for the copy scope: its user ("" for none), its one project ("" for none) and its session id. */
interface SessionPlace {
  readonly owner: string;
  readonly workspace: string;
  readonly session: string;
  /** false when the record names two different projects, so its place cannot be told. */
  readonly placed: boolean;
}

function sessionPlace(record: DurableRunRecord): SessionPlace {
  const projects = sessionProjectRefs(record);
  return {
    owner: nonEmpty(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY)) ?? "",
    workspace: projects.length === 1 ? projects[0]! : "",
    session: metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "",
    placed: projects.length <= 1
  };
}

/**
 * Whether the erasure of a session at `erased` could own a session at `other`: the record rule of
 * packages/memory erasureCouldOwn (memory-audit-erasure-copy.ts) on a session's own fields, which carry no org: the same user
 * (two sessions with no user have the same, absent user), or no user in the erased session's project or session. A session
 * with no user whose place cannot be told counts, as a record whose place cannot be told counts there.
 */
function sessionCouldOwn(erased: SessionPlace, other: SessionPlace): boolean {
  if (other.owner === erased.owner) return true;
  if (other.owner !== "") return false;
  return !other.placed || (erased.workspace !== "" && other.workspace === erased.workspace) || (erased.session !== "" && other.session === erased.session);
}

/** Whether two session records can share a project: they name a project in common, or either names none (its place cannot be told). */
function sameProject(left: DurableRunRecord, right: DurableRunRecord): boolean {
  const ours = sessionProjectRefs(left), theirs = sessionProjectRefs(right);
  return ours.length === 0 || theirs.length === 0 || theirs.some((project) => ours.includes(project));
}

/**
 * Whether `row` derives from the erased session record: its fork lineage (the `forkedFrom` a fork records, followed through the
 * forks in between, read from the stored rows and the records this erase removed) reaches the erased record. A fork starts from
 * the base session's turns, so it holds them: the shared chat of the ruling. A session id is unique per user in a project, so
 * a fork's base is the session of that id of the fork's own user when there is one, as the chat looks it up; otherwise every
 * session of that id in its project is followed, so the check fails closed and still names no one.
 */
function derivedFromErased(row: DurableRunRecord, erased: DurableRunRecord, pool: readonly DurableRunRecord[]): boolean {
  const seen = new Set<string>([row.id]);
  const queue: DurableRunRecord[] = [row];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    const from = metadataString(current.metadata, FORKED_FROM_METADATA_KEY);
    if (from === undefined) continue;
    const named = pool.filter((candidate) => candidate.id !== current!.id && metadataString(candidate.metadata, CHAT_SESSION_METADATA_KEY) === from && sameProject(candidate, current!));
    const owner = sessionPlace(current).owner;
    const own = named.filter((candidate) => sessionPlace(candidate).owner === owner);
    for (const base of own.length > 0 ? own : named) {
      if (base.id === erased.id) return true;
      if (!seen.has(base.id)) { seen.add(base.id); queue.push(base); }
    }
  }
  return false;
}

// ---- (fi-security ruling on store files): appended so no line above moves ----

/** The on-screen and receipt wording for a store file that holds the erased text and whose name is not shown. */
export const CHAT_SESSION_UNNAMED_FILE_HOLDER = "a file in the store folder";

/**
 * `label` (the holder that names the file `name`), or {@link CHAT_SESSION_UNNAMED_FILE_HOLDER} when the name could carry
 * something of another user: the session id, the user id or the record id (or its record file name) of a session record the
 * store knows (`known`: the stored rows and the records this erase removed) that the erasure could not own
 * ({@link sessionCouldOwn}). The match ignores case, so the check fails closed. The file still holds the receipt; only its
 * name is left out, of the line, --json and the receipt alike.
 */
function fileHolder(label: string, name: string, subject: SessionPlace, known: readonly DurableRunRecord[]): string {
  const shown = name.toLowerCase();
  for (const record of known) {
    const place = sessionPlace(record);
    if (sessionCouldOwn(subject, place)) continue;
    const marks = [place.session, place.owner, record.id, chatSessionRecordFileName(record.id).replace(/\.json$/u, "")];
    if (marks.some((mark) => mark.length > 0 && shown.includes(mark.toLowerCase()))) return CHAT_SESSION_UNNAMED_FILE_HOLDER;
  }
  return label;
}

// ---- (creation-time turn author): appended so no line above moves ----
import { chatTurnAuthorOf } from "./chat/session-controls.js";

function derivedHolder(
  row: DurableRunRecord,
  rowTranscript: readonly Message[],
  erased: DurableRunRecord,
  erasedTranscript: readonly Message[],
  erasedOwner: string,
  pool: readonly DurableRunRecord[]
): boolean {
  return (holdsRun(rowTranscript, erasedTranscript) && derivedFromErased(row, erased, pool))
    || holdsAuthoredErasedTurn(rowTranscript, erasedTranscript, erasedOwner);
}

/**
 * Whether `other` holds a USER-role turn whose creation-time author equals `erasedOwner` and whose text equals an erased
 * USER-role turn of at least {@link RAW_MATCH_MIN} characters. Assistant turns, turns authored by another user,
 * and unauthored turns from before authors were recorded do not match. Report-only: the caller sets the derived flag and
 * no path edits or deletes the other user's session.
 */
function holdsAuthoredErasedTurn(other: readonly Message[], erased: readonly Message[], erasedOwner: string): boolean {
  if (erasedOwner.length === 0) return false;
  const erasedUserTexts = new Set<string>();
  for (const message of erased) {
    if (message.role !== "user" || typeof message.content !== "string" || message.content.length < RAW_MATCH_MIN) continue;
    const author = chatTurnAuthorOf(message);
    if (author !== undefined && author !== erasedOwner) continue;
    erasedUserTexts.add(message.content);
  }
  if (erasedUserTexts.size === 0) return false;
  return other.some((message) =>
    message.role === "user" && typeof message.content === "string" && chatTurnAuthorOf(message) === erasedOwner && erasedUserTexts.has(message.content)
  );
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.

/**
 * The files of the store at `storePath` that do not tell which sessions they hold, by name: {@link unreadableChatSessionFiles},
 * and those with damaged content or behind a link, which {@link listChatSessionRecords} leaves out. For a store that stays.
 */
export async function unclearChatSessionFiles(storePath: string): Promise<string[]> {
  const recordsDir = path.join(chatSessionStoreV2Root(storePath), "records");
  const unclear = new Set(await unreadableChatSessionFiles(storePath));
  for (const entry of await readdir(recordsDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.endsWith(".json") && !(entry.isFile() && isDurableRunRecord(await readJson(path.join(recordsDir, entry.name))))) unclear.add(entry.name);
  }
  const rows = await readFile(storePath, "utf8").then(() => readJson(storePath), () => []); // a file that is not there holds none
  if (!Array.isArray(rows) || !rows.every(isDurableRunRecord)) unclear.add(path.basename(storePath));
  return [...unclear];
}
