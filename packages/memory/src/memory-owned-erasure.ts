/**
 * One erase for every caller that forgets a memory on behalf of a tenant: the MCP tool `omega_forget`, the Supermemory and
 * Cognee compat classes, the action ledger and the `/v1/memories` routes of a server. It erases only what the identity owns, removes the text from the record and
 * from the change history with {@link verifiablyDeleteMemories}, and says for each memory what was confirmed.
 */

import {
  eraseRegisteredRemoteMirrors,
  MEMORY_ERASED_KEYED_COPY_REASON,
  remoteMemoryMirrorCount,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { tenantViewTenancy } from "./internal/tenant-view-tenancy.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import {
  isMemoryConnector,
  memoryCallerMayDelete,
  reportsPhysicalErasureResidual,
  supportsMemoryOperationRedaction,
  type MemoryOperation,
  type MemoryScopeIdentity,
  type MemoryStore,
} from "./stores/memory.js";
import {
  memoryOperationHasErasureResidual,
  memoryOperationHeldUnknownOrgInPlace,
  memoryOperationHoldsErasedText,
  memoryTombstoneAuditEntryIds,
} from "./stores/memory-audit-erasure.js";
import { memoryErasedDigestBacking } from "./stores/memory-audit-digests.js";
import {
  captureErasureCopyScope,
  erasedRecordPlace,
  erasureCouldOwn,
  erasureIdentityOf,
  erasureOwnDeletePlace,
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
} from "./stores/memory-audit-erasure-copy.js";
import { memoryParkedRecords } from "./stores/memory-tombstones.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/** One memory whose erase was not confirmed: what is left to do for it, with no text of the memory. */
export interface MemoryErasureUnfinished {
  readonly recordId: string;
  /** `true` when the record itself is gone and only the rest of the erase is not confirmed. */
  readonly recordDeleted: boolean;
  /** Why the erase is not confirmed. */
  readonly reason: string;
}

/** What the erase of one owned memory did. */
export interface OwnedMemoryErasure {
  readonly recordId: string;
  /** The record is no longer stored. */
  readonly recordDeleted: boolean;
  /**
   * The record is gone, and its text is gone from the store's change history too. A store that offers no change history confirms
   * the record alone; `verified` is then `false` and `reason` says so.
   */
  readonly erased: boolean;
  /** `erased`, and no remote copy and no other stored memory of the same owner is known to hold the text. */
  readonly verified: boolean;
  /** Why `verified` is `false`. */
  readonly reason?: string;
  /** `true` when a remote mirror of the store did not confirm the erase; `remoteDetail` is what it said. */
  readonly remoteResidual?: boolean;
  readonly remoteDetail?: string;
}

/**
 * Says whether a copy outside the store, such as a backup, still holds a memory that is erased: the reason to give, with no text
 * of the memory, or `undefined` when none does. `content` is absent when the text is not known any more. The answer goes to the
 * caller, so it must not tell what other people's memories in the copy hold: look only at those of `owner`.
 */
export type MemoryCopyLeft = (erased: {
  readonly id: string;
  readonly content?: string;
  readonly owner: MemoryScopeIdentity;
}) => string | undefined | Promise<string | undefined>;

/**
 * The value every answer gives as `cryptographicErasure`. The word means that data became unreadable because its key was
 * destroyed. An erase removes the text and destroys no key, so it is `false`; `erased` and `verified` tell the result.
 */
export const CRYPTOGRAPHIC_ERASURE: boolean = false;

const HISTORY_NOT_CONFIRMED =
  "The store could not confirm that its change history no longer holds the text.";
const FILES_NOT_CONFIRMED = "The store could not confirm that its files no longer hold the text.";
/** The reason when only a remote copy is not confirmed. */
export const REMOTE_NOT_CONFIRMED = "A remote copy could not be confirmed as removed.";
const NO_HISTORY =
  "The record is removed. This store offers no change history to look at, so no more than that is confirmed.";
const STILL_STORED = "The record is still stored.";
const NOT_CONFIRMED = "The store could not confirm the erase.";
/** The reasons of a receipt that found the text, or a trace of the record, somewhere else in the store. */
const FOUND_ELSEWHERE: readonly (string | undefined)[] = [
  MEMORY_ERASED_AUDIT_RESIDUAL_REASON,
  MEMORY_ERASED_KEYED_COPY_REASON,
];

/**
 * Erases the memories that `select` names (ids, or a test of the record) and that `identity` owns. A memory that is not
 * stored, or that is another tenant's or a shared one, has no entry in the answer: both look the same to the caller. A record
 * deleted earlier whose text the change history still holds counts as the owner's memory and is erased from the history. An id
 * the owner erased earlier has an entry when a remote copy can be asked again: a mirror is registered, or `remote` is set.
 * Throws only when the store failed before anything was erased. `copyLeft` is asked about every memory that is gone: with a copy
 * left outside the store, the erase is not `verified`.
 */
export async function eraseOwnedMemories(
  store: MemoryStore,
  identity: MemoryScopeIdentity,
  select: readonly string[] | ((record: MemoryRecord) => boolean),
  options: { readonly remote?: boolean; readonly copyLeft?: MemoryCopyLeft } = {},
): Promise<OwnedMemoryErasure[]> {
  const tenancy = tenantViewTenancy(store, undefined);
  const view = createTenantScopedMemoryStore(store, identity);
  const wanted = typeof select === "function" ? undefined : new Set(select);
  const selected = (record: MemoryRecord): boolean =>
    typeof select === "function" ? select(record) : wanted!.has(record.id);
  const owned = (record: MemoryRecord): boolean =>
    memoryCallerMayDelete(record, { identity }, tenancy);

  const texts = new Map<string, string>(); // what to look for once the records are gone
  const live = (await view.list()).filter((record) => selected(record) && owned(record));
  for (const record of live) texts.set(record.id, textOf(record));
  // Records that are no longer live: deleted ones whose text the history holds, and evicted ones the store can bring back.
  // The history is read first: a store may tidy it while it answers for the evicted ones.
  const unseen = wanted === undefined || [...wanted].some((id) => !texts.has(id));
  const copies = unseen ? await copiesInHistory(store) : new Map<string, readonly MemoryRecord[]>();
  const logged = (id: string): boolean => (copies.get(id) ?? []).some(selected);
  // An id is all that a link, or a remote copy, holds of a record.
  const named =
    wanted === undefined || !unseen
      ? new Set<string>()
      : options.remote === true || remoteMemoryMirrorCount(store) > 0
        ? wanted
        : await linkedIds(store);
  const placeOf = copies.size + named.size > 0 ? await placesOf(store) : undefined;
  const past =
    placeOf === undefined
      ? []
      : [...new Set([...copies.keys(), ...named])].filter((id) => {
          const place = logged(id) || (named.has(id) && wanted!.has(id)) ? placeOf(id) : undefined;
          return place !== undefined && owned(place);
        });
  for (const id of past)
    texts.set(
      id,
      textOf(
        (copies.get(id) ?? []).filter((copy) => copy.content !== undefined).at(-1) ??
          emptyRecord(id),
      ),
    );
  if (unseen)
    for (const record of await parkedRecords(store, view, selected))
      if (!texts.has(record.id)) texts.set(record.id, textOf(record));
  if (texts.size === 0) return [];

  const ids = [...texts.keys()],
    shared = tenancy === "multi-tenant";
  const done = shared
    ? await eraseThroughView(store, view, texts, new Set(past))
    : await eraseInStore(store, view, ids);
  const erased = await besideCopies(
    store,
    done,
    texts,
    shared ? (await view.list()).filter(owned) : undefined,
  );
  if (options.copyLeft === undefined) return erased;
  const out: OwnedMemoryErasure[] = [];
  for (const entry of erased) {
    const text = texts.get(entry.recordId);
    const left = entry.recordDeleted
      ? await options.copyLeft({
          id: entry.recordId,
          ...(text ? { content: text } : {}),
          owner: identity,
        })
      : undefined;
    out.push(
      left === undefined ? entry : { ...entry, verified: false, reason: entry.reason ?? left },
    );
  }
  return out;
}

/** The entries of `erasures` whose erase was not confirmed, as an answer gives them. */
export function unfinishedErasures(
  erasures: readonly OwnedMemoryErasure[],
): MemoryErasureUnfinished[] {
  return erasures
    .filter((entry) => !entry.erased)
    .map(({ recordId, recordDeleted, reason }) => ({
      recordId,
      recordDeleted,
      reason: reason ?? NOT_CONFIRMED,
    }));
}

/** A single-organization store erases the owned ids itself: links go too, and a file store writes its file once. */
async function eraseInStore(
  store: MemoryStore,
  view: MemoryStore,
  ids: readonly string[],
): Promise<OwnedMemoryErasure[]> {
  try {
    const out: OwnedMemoryErasure[] = [];
    for (const receipt of await verifiablyDeleteMemories(store, ids))
      out.push(await outcomeOf(store, receipt));
    return out;
  } catch (error) {
    // The store stopped part way. What it left stored is tried one by one; what is gone is not confirmed.
    const left = await liveIds(view, error);
    if (ids.length === 1 && left.has(ids[0]!)) throw error;
    return await eraseEach(ids, view, error, async (id) => {
      if (!left.has(id)) throw error;
      return await outcomeOf(store, await verifiablyDeleteMemory(store, id));
    });
  }
}

/** A store that organizations share is erased through the tenant's own view, which confirms only what that tenant may know. */
async function eraseThroughView(
  store: MemoryStore,
  view: MemoryStore,
  texts: ReadonlyMap<string, string>,
  past: ReadonlySet<string>,
): Promise<OwnedMemoryErasure[]> {
  return await eraseEach([...texts.keys()], view, undefined, async (id) =>
    past.has(id)
      ? await eraseHistoryOf(store, id, texts.get(id))
      : await outcomeOf(store, await verifiablyDeleteMemory(view, id, { verifyAttempts: 1 }), true),
  );
}

/**
 * The last look, when every selected memory is gone: does the owner's text still stand somewhere else in the store? A stored memory
 * that holds it makes the erase `verified: false`. An entry of the change history that holds it, and is not explained by such a
 * memory, makes it `erased: false`. Only places the erased memory's owner has count, so an answer tells nothing about other people's
 * texts. `own` are the owner's stored memories when organizations share the store: then only their entries are read, and an entry
 * whose organization is not known counts unread ({@link historyOf}).
 */
async function besideCopies(
  store: MemoryStore,
  done: readonly OwnedMemoryErasure[],
  texts: ReadonlyMap<string, string>,
  own?: readonly MemoryRecord[],
): Promise<OwnedMemoryErasure[]> {
  if (!isMemoryConnector(store) || !done.some((entry) => entry.erased)) return [...done];
  const words = <T>(value: T, parts: readonly unknown[]) => ({ value, strings: stringsIn(parts) });
  const records = (own ?? (await store.list())).map((record) =>
    words(record, [record.content, record.tags, record.metadata]),
  );
  const ownIds = own === undefined ? undefined : new Set(own.map((record) => record.id));
  const entries = (await store.listOperations())
    .filter(
      ({ memoryId }) => memoryId !== undefined && (ownIds === undefined || ownIds.has(memoryId)),
    )
    .map((operation) => words(operation, [operation]));
  const out: OwnedMemoryErasure[] = [];
  for (const entry of done) {
    const text = texts.get(entry.recordId) ?? "",
      holds = ({ strings }: { readonly strings: readonly string[] }): boolean =>
        strings.some((value) => value.includes(text));
    const stored = entry.erased && text !== "" ? records.filter(holds) : [],
      logged = entry.erased && text !== "" ? entries.filter(holds) : [];
    const copy =
      stored.length + logged.length === 0
        ? undefined
        : await captureErasureCopyScope(store, entry.recordId); // from the place the store kept for the erased id
    if (stored.length + logged.length === 0) {
      out.push(entry);
      continue;
    }
    if (copy === undefined) {
      out.push({ ...entry, erased: false, verified: false, reason: HISTORY_NOT_CONFIRMED });
      continue;
    }
    const holders = new Set(
      stored
        .filter(({ value }) => {
          const place = erasureIdentityOf(value);
          return place === undefined || erasureCouldOwn(copy.identity, place);
        })
        .map(({ value }) => value.id),
    );
    const unexplained = logged.some(
      ({ value }) =>
        !holders.has(value.memoryId!) &&
        memoryOperationHoldsErasedText(value, entry.recordId, text, copy),
    );
    out.push(
      unexplained
        ? { ...entry, erased: false, verified: false, reason: MEMORY_ERASED_AUDIT_RESIDUAL_REASON }
        : holders.size > 0
          ? { ...entry, verified: false, reason: MEMORY_ERASED_KEYED_COPY_REASON }
          : entry,
    );
  }
  return out;
}

function textOf({ content }: Pick<MemoryRecord, "content">): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** Every string inside `parts`, at any depth. */
function stringsIn(parts: readonly unknown[]): string[] {
  const strings: string[] = [],
    pending = [...parts],
    seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") strings.push(value);
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    pending.push(...Object.values(value));
  }
  return strings;
}

/** Erases one id after the other. One that fails is reported and does not stop the others; when all failed and are stored, it throws. */
async function eraseEach(
  ids: readonly string[],
  view: MemoryStore,
  earlier: unknown,
  erase: (id: string) => Promise<OwnedMemoryErasure>,
): Promise<OwnedMemoryErasure[]> {
  const out: OwnedMemoryErasure[] = [];
  let failure = earlier;
  for (const id of ids) {
    try {
      out.push(await erase(id));
    } catch (error) {
      failure ??= error;
      const recordDeleted = !(await liveIds(view, error)).has(id);
      out.push({
        recordId: id,
        recordDeleted,
        erased: false,
        verified: false,
        reason: stoppedReason(error),
      });
    }
  }
  if (failure !== undefined && out.every((entry) => !entry.recordDeleted)) throw failure;
  return out;
}

/** The history step alone, for a record that is gone already. The remote mirrors are asked as for any erase. */
async function eraseHistoryOf(
  store: MemoryStore,
  id: string,
  text: string | undefined,
): Promise<OwnedMemoryErasure> {
  if (supportsMemoryOperationRedaction(store))
    await store.redactMemoryOperations(id, { includeLinks: true });
  const [, orgId, ownerId, workspaceId, agentId] = erasedRecordPlace(store, id) ?? [];
  const tenantId = [orgId, workspaceId, ownerId, agentId].find(
    (value) => value !== undefined && value !== "",
  );
  const remote = await eraseRegisteredRemoteMirrors(store, {
    recordId: id,
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(text !== undefined && text !== "" ? { contentSample: text } : {}),
  });
  return withRemote(await historyOf(store, id, true), remote.remoteResidual, remote.detail);
}

/** What the change history, the links and the files show now of a record that is gone. Nothing is changed. */
async function historyOf(
  store: MemoryStore,
  id: string,
  shared: boolean,
): Promise<OwnedMemoryErasure> {
  const exempt = await memoryTombstoneAuditEntryIds(store),
    copy = await captureErasureCopyScope(store, id);
  const linked =
    isMemoryConnector(store) &&
    (await store.listLinks()).some((link) => link.sourceId === id || link.targetId === id);
  const held =
    linked ||
    (await operationsOf(store)).some(
      (operation) =>
        memoryOperationHasErasureResidual(operation, id, exempt, copy) ||
        (operation.memoryId === id &&
          (operation.before !== undefined || operation.after !== undefined)) ||
        (shared && memoryOperationHeldUnknownOrgInPlace(operation, id, copy)),
    );
  const files = reportsPhysicalErasureResidual(store) && store.physicalErasureResidual();
  const erased = !held && !files;
  return {
    recordId: id,
    recordDeleted: true,
    erased,
    verified: erased,
    ...(erased ? {} : { reason: held ? HISTORY_NOT_CONFIRMED : FILES_NOT_CONFIRMED }),
  };
}

/** `outcome` with what the remote mirrors answered. */
function withRemote(
  outcome: OwnedMemoryErasure,
  residual: boolean | undefined,
  detail: string | undefined,
): OwnedMemoryErasure {
  if (residual !== true) return outcome;
  return {
    ...outcome,
    verified: false,
    reason: outcome.reason ?? REMOTE_NOT_CONFIRMED,
    remoteResidual: true,
    ...(detail !== undefined ? { remoteDetail: detail } : {}),
  };
}

/**
 * What a receipt confirms, in the words of the answers. A receipt is made while other records of the call are stored and while others
 * save, so one that found the text elsewhere is looked at again: here for the record's own traces, in {@link besideCopies} for its text.
 */
async function outcomeOf(
  store: MemoryStore,
  receipt: MemoryDeletionReceipt,
  shared = false,
): Promise<OwnedMemoryErasure> {
  const { recordId, verified } = receipt;
  if (verified) return { recordId, recordDeleted: true, erased: true, verified: true };
  const recordDeleted = receipt.deleted || !receipt.found; // an id that was gone before the call is gone
  const again =
    recordDeleted &&
    !receipt.physicalResidual &&
    receipt.danglingLinkIds.length === 0 &&
    FOUND_ELSEWHERE.includes(receipt.auditVerificationReason) &&
    isMemoryConnector(store);
  if (again)
    return withRemote(
      await historyOf(store, recordId, shared),
      receipt.remoteResidual,
      receipt.remoteResidualDetail,
    );
  const local = !recordDeleted
    ? STILL_STORED
    : receipt.physicalResidual
      ? FILES_NOT_CONFIRMED
      : !keepsHistory(store) &&
          receipt.auditVerificationReason === undefined &&
          receipt.danglingLinkIds.length === 0
        ? NO_HISTORY
        : receipt.auditVerificationReason !== undefined
          ? receipt.auditVerificationReason
          : receipt.auditContentResidual || receipt.danglingLinkIds.length > 0
            ? HISTORY_NOT_CONFIRMED
            : receipt.remoteResidual === true
              ? undefined
              : NOT_CONFIRMED;
  const erased = local === undefined || local === NO_HISTORY;
  return withRemote(
    {
      recordId,
      recordDeleted,
      erased,
      verified: false,
      ...(local !== undefined ? { reason: local } : {}),
    },
    receipt.remoteResidual,
    receipt.remoteResidualDetail,
  );
}

/** Whether the store offers a change history, or a way to clean one. The vector and graph stores offer neither. */
function keepsHistory(store: MemoryStore): boolean {
  return (
    supportsMemoryOperationRedaction(store) ||
    typeof (store as { readonly listOperations?: unknown }).listOperations === "function" ||
    memoryErasedDigestBacking(store) !== store
  );
}

/** A fixed text for an erase that threw. It carries the error's code and never its message, which may name a path. */
function stoppedReason(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return `The erase stopped with an error${typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? ` (${code})` : ""} before it was confirmed.`;
}

/** The ids the owner still sees. A store that cannot be read either gives the error that stopped the erase. */
async function liveIds(view: MemoryStore, error: unknown): Promise<ReadonlySet<string>> {
  try {
    return new Set((await view.list()).map((record) => record.id));
  } catch {
    throw error;
  }
}

/** The evicted records of the owner that are selected. The view lists whose they are; their text is read in the store, to select by it. */
async function parkedRecords(
  store: MemoryStore,
  view: MemoryStore,
  selected: (record: MemoryRecord) => boolean,
): Promise<MemoryRecord[]> {
  const list = (view as { readonly listTombstones?: unknown }).listTombstones;
  if (typeof list !== "function") return [];
  const own = (
    await (list as (this: MemoryStore) => Promise<readonly { readonly id: string }[]>).call(view)
  ).map((parked) => parked.id);
  if (own.length === 0) return [];
  let records = new Map<string, MemoryRecord>();
  try {
    records = new Map(
      memoryParkedRecords(memoryErasedDigestBacking(store)).map((record) => [record.id, record]),
    );
  } catch {
    // Not a store of this package: its evicted records are selected by id alone.
  }
  return own.map((id) => records.get(id) ?? emptyRecord(id)).filter(selected);
}

function emptyRecord(id: string): MemoryRecord {
  return {
    id,
    scope: "user",
    content: "",
    tags: [],
    importance: 0,
    createdAt: "",
    updatedAt: "",
  } as unknown as MemoryRecord;
}

async function operationsOf(store: MemoryStore): Promise<readonly MemoryOperation[]> {
  return isMemoryConnector(store) ? await store.listOperations() : [];
}

/** The copies of records that the change history holds, by record id. They name no organization, so they do not tell whose they are. */
async function copiesInHistory(store: MemoryStore): Promise<Map<string, readonly MemoryRecord[]>> {
  const copies = new Map<string, MemoryRecord[]>();
  for (const { memoryId, before, after } of await operationsOf(store)) {
    if (memoryId === undefined) continue;
    for (const copy of [before, after]) {
      if (copy === undefined) continue;
      const held = copies.get(memoryId) ?? [];
      held.push({ tags: [], metadata: {}, ...copy, id: memoryId } as unknown as MemoryRecord);
      copies.set(memoryId, held);
    }
  }
  return copies;
}

/** The ids that a link, or a link's entry in the change history, still names. */
async function linkedIds(store: MemoryStore): Promise<Set<string>> {
  if (!isMemoryConnector(store)) return new Set();
  const logged = (await operationsOf(store))
    .filter(({ linkId }) => linkId !== undefined)
    .flatMap(({ before, after }) => [before, after]);
  return new Set(
    [...(await store.listLinks()), ...logged]
      .flatMap((link) => [link?.sourceId, link?.targetId])
      .filter((id): id is string => typeof id === "string"),
  );
}

/**
 * Whose a deleted record was, as a record with ids and no text: read from the place the store itself kept for the id. For an id
 * with no such place it is not known, so the id is nobody's here and the caller learns nothing about it. An id that any live
 * record has now, of whatever tenant, is that record's and never a deleted one. `undefined` when the live records cannot be read.
 */
async function placesOf(
  store: MemoryStore,
): Promise<((id: string) => MemoryRecord | undefined) | undefined> {
  const operations = await operationsOf(store),
    records = await everyRecord(store);
  if (records === undefined) return undefined;
  const live = new Set(records.map((record) => record.id));
  return (id) => {
    if (live.has(id)) return undefined;
    const place =
      erasedRecordPlace(store, id) ??
      erasureOwnDeletePlace(store, id, operations, () => records, undefined);
    if (place === undefined) return undefined;
    const [scope, orgId, ownerId, workspaceId, agentId, sessionId] = place;
    const ids = Object.fromEntries(
      Object.entries({ orgId, ownerId, workspaceId, agentId, sessionId }).filter(
        ([, value]) => value !== "",
      ),
    );
    return { ...emptyRecord(id), scope: scope as MemoryRecord["scope"], ...ids };
  };
}

/** Every live record of the store, of all tenants, for a check of ids alone; `undefined` when the store does not give them. */
async function everyRecord(store: MemoryStore): Promise<readonly MemoryRecord[] | undefined> {
  try {
    return await store.list(undefined, { allTenants: true });
  } catch {
    return undefined;
  }
}
