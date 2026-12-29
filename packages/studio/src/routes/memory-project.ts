// the project memory routes over the store the operator named at startup (`omega serve --memory-store <path>`,
// the file `omega chat --memory-store <path>` writes): GET /studio/v1/memory/records, GET /studio/v1/memory/blocks and
// POST /studio/v1/memory/erase (a set erase that answers one deletion receipt per record). A request selects records by
// owner, workspace or session; it cannot name a store or a path. Without a store each route answers 404
// memory_store_not_configured. Under omega serve all three are the deployment operator's (agent-server's action table).
// Records are answered as stored: a value the store masked stays masked.

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  FileSystemMediaVault, memoryDeletionReceiptToJson, memorySupersessionMarks, normalizeMediaVaultTenant, playbooksOfUsers, verifiablyDeleteMemories, type JsonObject, type MediaVaultTenant, type MemoryBlock, type MemoryRecord, type MemoryStore,
  type MemorySupersessionMark
} from "@omega/core";
import {
  StudioProtocolError, type StudioProjectMemoryBlock, type StudioProjectMemoryErased, type StudioProjectMemoryKind, type StudioProjectMemoryRecord
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { recordMemoryKind } from "../runs/memory-list.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

const SCOPES: readonly StudioProjectMemoryRecord["scope"][] = ["global", "org", "workspace", "agent", "user", "session"];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_ID = 256;
const MAX_SESSION_IDS = 500;

const invalid = (message: string) => new StudioProtocolError("invalid_request", message, 400);
const unavailable = () => new StudioProtocolError("storage_unavailable", "The project memory store could not complete this request.", 503);

/** The store the operator named at startup, or the 404 every project memory route answers without one. */
function projectStore(context: StudioRouteContext): MemoryStore {
  const store = Object.hasOwn(context.state, "projectMemory") ? context.state.projectMemory : undefined;
  if (store === undefined) {
    throw new StudioProtocolError("memory_store_not_configured",
      "This server has no project memory store: start omega serve with --memory-store <path> to serve one.", 404);
  }
  return store;
}

/** A store failure answers one stock 503: a store's own error text may name a host path or a record's content. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error: unknown) {
    if (error instanceof StudioProtocolError) throw error;
    throw unavailable();
  }
}

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

/** One query parameter: absent, or exactly once with 1–256 characters. */
function queryValue(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length > 1 || values[0]!.length < 1 || values[0]!.length > MAX_ID) throw invalid(`Give ${name} once, as 1–${MAX_ID} characters.`);
  return values[0];
}

function refuseUnknownQuery(params: URLSearchParams, known: readonly string[]): void {
  for (const name of params.keys()) if (!known.includes(name)) throw invalid(`Unknown query parameter ${JSON.stringify(name)}.`);
}

/** The session a record belongs to: its own, else the one its metadata names (a non-session write keeps it there). */
function sessionOf(record: MemoryRecord): string | undefined {
  return text(own(record, "sessionId")) ?? text(own(own(record, "metadata"), "sessionId"));
}

/**
 * What wrote a record, from the tags and metadata the runtime and `omega chat` write: a remembered or extracted fact
 * (`user-fact` tag, or `metadata.fact`), the runtime's automatic turn writes (`metadata.turnRole` user or assistant), else other.
 */
export function projectMemoryKind(record: MemoryRecord): StudioProjectMemoryKind {
  const metadata = own(record, "metadata");
  const tags = own(record, "tags");
  if ((Array.isArray(tags) && tags.includes("user-fact")) || own(metadata, "fact") !== undefined) return "fact";
  const role = own(metadata, "turnRole");
  if (role === "user") return "user_turn";
  if (role === "assistant") return "assistant_reply";
  return "other";
}

const contentText = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content) ?? "";

/** A record on the wire; `mark` (memorySupersessionMarks) adds `supersededBy` and `supersedes` when a correction links it. */
function wireRecord(record: MemoryRecord, mark: MemorySupersessionMark | undefined): StudioProjectMemoryRecord {
  const sessionId = sessionOf(record), workspaceId = text(own(record, "workspaceId")), ownerId = text(own(record, "ownerId"));
  return {
    id: record.id, scope: record.scope,
    ...(sessionId === undefined ? {} : { sessionId }), ...(workspaceId === undefined ? {} : { workspaceId }), ...(ownerId === undefined ? {} : { ownerId }),
    kind: projectMemoryKind(record), content: contentText(record.content), createdAt: record.createdAt,
    ...(mark?.supersededBy === undefined ? {} : { supersededBy: mark.supersededBy }), ...(mark?.supersedes === undefined ? {} : { supersedes: mark.supersedes })
  };
}

function wireBlock(block: MemoryBlock): StudioProjectMemoryBlock {
  const limit = own(block, "limit");
  return {
    id: block.id, label: block.label, scope: block.scope, ...(typeof limit === "number" ? { limit } : {}),
    length: block.content.length, version: block.version, content: block.content
  };
}

const timeOf = (value: string): number => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; };

/** The erase body: at least one selector, and nothing else (a body cannot name a store or a path). */
function eraseSelectors(body: unknown): { readonly ownerId?: string; readonly workspaceId?: string; readonly sessionIds?: ReadonlySet<string> } {
  const message = `Give at least one of ownerId, workspaceId (1–${MAX_ID} characters) or sessionIds (1–${MAX_SESSION_IDS} ids), and nothing else.`;
  if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["ownerId", "workspaceId", "sessionIds"].includes(key))) throw invalid(message);
  const id = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID) throw invalid(message);
    return value;
  };
  const ownerId = id(own(body, "ownerId")), workspaceId = id(own(body, "workspaceId"));
  const sessions = own(body, "sessionIds");
  if (sessions !== undefined && (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > MAX_SESSION_IDS)) throw invalid(message);
  const sessionIds = sessions === undefined ? undefined : new Set((sessions as unknown[]).map((value) => id(value)!));
  if (ownerId === undefined && workspaceId === undefined && sessionIds === undefined) throw invalid(message);
  return { ...(ownerId === undefined ? {} : { ownerId }), ...(workspaceId === undefined ? {} : { workspaceId }), ...(sessionIds === undefined ? {} : { sessionIds }) };
}

export const projectMemoryRoutes: readonly StudioRoute[] = [{
  method: "GET", path: "/studio/v1/memory/records", group: "api", operationId: "listProjectMemoryRecords",
  handle: async (context) => {
    const params = context.url.searchParams;
    refuseUnknownQuery(params, ["workspaceId", "ownerId", "sessionId", "scope", "limit"]);
    const workspaceId = queryValue(params, "workspaceId"), ownerId = queryValue(params, "ownerId"), sessionId = queryValue(params, "sessionId");
    const scope = queryValue(params, "scope");
    if (scope !== undefined && !SCOPES.includes(scope as StudioProjectMemoryRecord["scope"])) throw invalid(`scope must be one of ${SCOPES.join(", ")}.`);
    const limitText = queryValue(params, "limit");
    if (limitText !== undefined && !/^[1-9][0-9]{0,2}$/.test(limitText)) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
    const limit = limitText === undefined ? DEFAULT_LIMIT : Number(limitText);
    if (limit > MAX_LIMIT) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
    const store = projectStore(context);
    const listed = await guarded(() => store.list());
    // a correction marks both records, counted over the whole store but only between records of one tenant (same
    // scope, owner, organization, workspace and agent), so a mark names only a record of the same tenant.
    const marks = memorySupersessionMarks(listed);
    const records = listed.map((record) => ({ ...wireRecord(record, marks.get(record.id)), ...memoryKindOf(record) }))
      .filter((record) => (workspaceId === undefined || record.workspaceId === workspaceId) && (ownerId === undefined || record.ownerId === ownerId) &&
        (sessionId === undefined || record.sessionId === sessionId) && (scope === undefined || record.scope === scope))
      .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt))
      .slice(0, limit);
    context.reply.json(200, { records });
  }
}, {
  method: "GET", path: "/studio/v1/memory/blocks", group: "api", operationId: "listProjectMemoryBlocks",
  handle: async (context) => {
    const params = context.url.searchParams;
    refuseUnknownQuery(params, ["workspaceId"]);
    const workspaceId = queryValue(params, "workspaceId");
    const store = projectStore(context);
    const connector = store as MemoryStore & { listBlocks?: (filter: { readonly workspaceId?: string }) => Promise<MemoryBlock[]> };
    // A store that keeps no shared blocks has none to list.
    if (typeof connector.listBlocks !== "function") { context.reply.json(200, { blocks: [] }); return; }
    const blocks = await guarded(() => connector.listBlocks!(workspaceId === undefined ? {} : { workspaceId }));
    context.reply.json(200, { blocks: blocks.map(wireBlock) });
  }
}, {
  method: "POST", path: "/studio/v1/memory/erase", group: "api", operationId: "eraseProjectMemory",
  handle: async (context) => {
    const selectors = eraseSelectors(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
    const store = projectStore(context);
    // The selection erase-user.mjs makes: the owner's records, the workspace's, and those of the named sessions (a record
    // written at another scope keeps its session in its metadata, as the runtime writes it). Before them go the playbooks that name
    // no user and are made of a selected task: once the task is gone, nothing says whose words such a playbook has.
    const selectedRecords = await guarded(async () => { const stored = await store.list(), selected = stored.filter((record) => {
      const sessionId = sessionOf(record);
      return (selectors.ownerId !== undefined && own(record, "ownerId") === selectors.ownerId) ||
        (selectors.workspaceId !== undefined && own(record, "workspaceId") === selectors.workspaceId) ||
        (selectors.sessionIds !== undefined && sessionId !== undefined && selectors.sessionIds.has(sessionId));
    }); return [...playbooksOfUsers(stored, selected), ...selected]; }), ids = selectedRecords.map((record) => record.id);
    let answer: StudioProjectMemoryErased & { readonly mediaFiles?: readonly MediaFiles[] };
    try {
      refuseReadOnly(store);
      // Before the memories, which say whose the files are: an erase that stops part way finds both again.
      const files = await eraseOriginalFiles(store, context.state.project.root, selectedRecords), withKeptFile = new Set(files.filter((file) => !file.erased).flatMap((file) => file.recordIds));
      const receipts = await verifiablyDeleteMemories(store, ids, { reason: "Erasure request through the project memory erase route", requestedBy: studioReceiptActor(context) });
      const isVerified = (receipt: (typeof receipts)[number]): boolean => receipt.verified && !withKeptFile.has(receipt.recordId);
      const json: JsonObject[] = receipts.map((receipt) => ({
        ...memoryDeletionReceiptToJson({ ...receipt, verified: isVerified(receipt) }), ...mediaBody(files.filter((file) => file.recordIds.includes(receipt.recordId)))
      }));
      answer = { erased: receipts.filter((receipt) => receipt.deleted).length, verified: receipts.filter(isVerified).length, receipts: json, ...mediaBody(files) };
    } catch (error: unknown) { if (own(error, "name") === "MemoryFileReadOnlyError") throw new StudioProtocolError("storage_unavailable", "This server only reads the project memory file. Nothing was erased; the line omega serve printed at start says why.", 503);
      // A store that fails part way has erased some of the selection: say how many (counts only, of the operator's own
      // selection), so the operator erases again with the same selection to finish and receive the remaining receipts.
      const left = await store.list().then((records) => records.filter((record) => ids.includes(record.id)).length, () => undefined);
      throw new StudioProtocolError("storage_unavailable",
        "The project memory store stopped the erase part way; erase again with the same selection to finish.", 503,
        left === undefined ? { selected: ids.length } : { selected: ids.length, erased: ids.length - left, kept: left });
    }
    context.reply.json(200, answer);
  }
}];

/** The record's own MemoryKind as `memoryKind`, a property of its own beside the writer classification `kind`; nothing when it has none. */
function memoryKindOf(record: MemoryRecord): Pick<StudioProjectMemoryRecord, "memoryKind"> {
  const memoryKind = recordMemoryKind(record);
  return memoryKind === undefined ? {} : { memoryKind };
}

// ---- the original files an ingest saved ----

/** What became of one original file. An answer names neither the file, whose name is the hash of its content, nor its folder. */
interface OriginalFile {
  /** The erased records that were made from it. */
  readonly recordIds: readonly string[];
  readonly erased: boolean;
  /** Why it is kept. */
  readonly reason?: string;
}

/** A file store that is only read fails every erase, and then its files must stay too. */
function refuseReadOnly(store: MemoryStore): void {
  const { fileRefusal } = store as { readonly fileRefusal?: (use: "write") => Error | undefined };
  const refusal = typeof fileRefusal === "function" ? fileRefusal.call(store, "write") : undefined;
  if (refusal !== undefined) throw refusal;
}

/** The references (`mmv1:<tenant hash>:<sha256>`) in a record that was made from a saved file. */
const referencesIn = (record: MemoryRecord): readonly string[] => [...new Set(JSON.stringify(record).match(/mmv1:[a-f0-9]{24}:[a-f0-9]{64}/gu) ?? [])];

/** The tenant that an ingest saved the file of `record` for: the record's own place. */
function vaultTenantOf(record: MemoryRecord): MediaVaultTenant {
  const place = Object.fromEntries((["orgId", "workspaceId", "ownerId", "agentId", "sessionId"] as const).flatMap((key) => {
    const id = text(own(record, key));
    return id === undefined ? [] : [[key, id]];
  }));
  return { scope: record.scope, ...place };
}

/** The media vaults that exist: the one beside the store's file and the project's own, each once. */
function mediaVaults(store: MemoryStore, root: string): FileSystemMediaVault[] {
  const file = text(own(store, "filePath"));
  const folders = [path.join(root, ".omega", "media-vault"), ...(file === undefined ? [] : [path.join(path.dirname(path.resolve(file)), "media-vault")])];
  return [...new Set(folders.filter((folder) => existsSync(folder)).map((folder) => realpathSync(folder)))].map((folder) => new FileSystemMediaVault(folder));
}

/**
 * Erases the PDFs, images and recordings that `records` were made from, right before the records: each goes with the last memory that
 * uses it. A file stays, and its records do not read as verified, when another memory uses it or when that cannot be ruled out. An
 * ingest that replaces a document leaves the old ids in the file's list, so an id counts as gone only when the store logged its delete;
 * one this store does not know may be in another memory file of the project. It never throws.
 */
async function eraseOriginalFiles(store: MemoryStore, root: string, records: readonly MemoryRecord[]): Promise<readonly OriginalFile[]> {
  if (records.length === 0) return [];
  const answers: OriginalFile[] = [], seen = new Set<string>(), unread = new Set<string>();
  const leaving = new Set(records.map((record) => record.id));
  let usedBecause: ((file: string, listed: readonly string[]) => string | undefined) | undefined;
  try {
    const tenants = new Map(records.flatMap((record) => {
      const tenant = vaultTenantOf(record);
      try { return [[normalizeMediaVaultTenant(tenant).tenantKey, tenant] as const]; } catch { return []; } // no file was saved for such a place
    }));
    for (const vault of mediaVaults(store, root)) for (const [tenantKey, tenant] of tenants) {
      let saved: Awaited<ReturnType<FileSystemMediaVault["list"]>>;
      try { saved = await vault.list(tenant); } catch { unread.add(tenantKey); continue; }
      for (const { artifactRef, recordIds: listed } of saved) {
        const recordIds = records.filter((record) => listed.includes(record.id) || referencesIn(record).includes(artifactRef)).map((record) => record.id);
        if (recordIds.length === 0) continue;
        seen.add(artifactRef);
        let reason: string | undefined;
        try {
          usedBecause ??= await readUses(store, leaving);
          reason = usedBecause(artifactRef, listed);
          if (reason === undefined && !(await vault.eraseArtifact(artifactRef, tenant))) reason = "it could not be removed";
        } catch (error: unknown) {
          reason = usedBecause === undefined ? "the memory store could not be read, so another memory may use it" : `it could not be removed${codeOf(error)}`;
        }
        answers.push({ recordIds, erased: reason === undefined, ...(reason === undefined ? {} : { reason }) });
      }
    }
  } catch (error: unknown) {
    answers.push({ recordIds: records.filter((record) => referencesIn(record).some((ref) => !seen.has(ref))).map((record) => record.id), erased: false, reason: `the media vault could not be read${codeOf(error)}` });
    return answers.filter((answer) => answer.recordIds.length > 0);
  }
  for (const record of records) {
    if (referencesIn(record).every((ref) => seen.has(ref))) continue;
    const isUnread = unread.size > 0 && unread.has(normalizeMediaVaultTenant(vaultTenantOf(record)).tenantKey);
    answers.push({ recordIds: [record.id], erased: false, reason: isUnread ? "the media vault of its tenant could not be read" : "it is not in the media vault read here: an erase that was stopped can have taken it before, or it was saved in another vault folder and is still there" });
  }
  return answers;
}

/** Reads the store once, and answers why a file is still in use, or undefined when no memory uses it. */
async function readUses(store: MemoryStore, leaving: ReadonlySet<string>): Promise<(file: string, listed: readonly string[]) => string | undefined> {
  const more = store as MemoryStore & {
    listTombstones?: (options: { readonly allTenants: true }) => Promise<readonly { readonly id: string }[]>;
    listOperations?: (query: { readonly kind: "record.delete" }) => Promise<readonly { readonly memoryId?: string }[]>;
  };
  const others = (await store.list(undefined, { allTenants: true })).filter((record) => !leaving.has(record.id));
  const inUse = new Set(others.map((record) => record.id)), named = new Set(others.flatMap(referencesIn));
  const parked = new Set(typeof more.listTombstones === "function" ? (await more.listTombstones({ allTenants: true })).map((tombstone) => tombstone.id) : []);
  const deleted = new Set([...leaving, ...(typeof more.listOperations === "function" ? (await more.listOperations({ kind: "record.delete" })).map((operation) => operation.memoryId) : [])]);
  return (file, listed) => {
    if (named.has(file) || listed.some((id) => inUse.has(id))) return "another memory still uses it";
    if (listed.some((id) => parked.has(id))) return "a parked memory still uses it";
    return listed.some((id) => !deleted.has(id)) ? "it lists a memory that this store does not hold, which another store may hold" : undefined;
  };
}

/** The system's code of a failure. Its message may name a host path. */
function codeOf(error: unknown): string {
  const code = own(error, "code");
  return typeof code === "string" ? ` (${code})` : "";
}

/** The original files with one outcome, as the answer has them. */
type MediaFiles = { readonly files: number; readonly recordIds: string[]; readonly erased: boolean; readonly reason?: string };

/** The `mediaFiles` field of the answer and of a receipt: per outcome, how many files. Nothing when no original file belongs to the records. */
function mediaBody(files: readonly OriginalFile[]): { readonly mediaFiles?: MediaFiles[] } {
  const groups = new Map<string, OriginalFile[]>();
  for (const file of files) { const key = JSON.stringify([file.erased, file.reason]); groups.set(key, [...(groups.get(key) ?? []), file]); }
  const mediaFiles = [...groups.values()].map((group): MediaFiles => ({
    files: group.length, recordIds: [...new Set(group.flatMap((file) => file.recordIds))], erased: group[0]!.erased,
    ...(group[0]!.reason === undefined ? {} : { reason: group[0]!.reason })
  }));
  return mediaFiles.length > 0 ? { mediaFiles } : {};
}
