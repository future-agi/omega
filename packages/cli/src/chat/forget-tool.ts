import type { JsonObject, MemoryRecord, MemoryStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  derivedRecordCarriesFact,
  isSameText,
  isUserFactRecord,
  listProjectMemoryRecords,
  recordBelongsToProject,
  recordMatchesForgetQuery,
  recordMatchesRecallQuery,
  recordReferencesAnyId,
  type MemoryProjectScope,
} from "./memory-operator.js";

/**
 * What the chat's `forget` tool erases, and what it answers. An erase is for good, so the tool never erases what a
 * search merely found: it erases the memories whose ids the model names after it read them, or the one memory whose text
 * the request repeats. Everything else is an answer with the closest memories and their ids, and nothing erased.
 */

/** How many memories that match the request an answer offers, and how many the search adds when fewer match. */
const OFFERED_MATCHES = 20;
const OFFERED_IN_ALL = 10;
/** An answer stops offering when its texts are this long together, so many long memories do not fill the model's context. */
const OFFERED_CHARACTERS = 20_000;

/** The reason of an answer that erased nothing because it is not clear which memory is meant. */
export const FORGET_WHICH_MEMORY = "which_memory";

/** The memories `recall` and `forget` have shown in one chat: the text the model read, by id. */
export interface ShownMemories {
  add(id: string, text: string): void;
  get(id: string): string | undefined;
}

/** One list per chat session, so an id shown in another chat of the same process is not one this chat has read. */
export function createShownMemories(session: () => string | undefined): ShownMemories {
  const bySession = new Map<string, Map<string, string>>();
  return {
    add(id, text) {
      const key = session() ?? "",
        shown = bySession.get(key) ?? new Map<string, string>();
      bySession.set(key, shown.set(id, text));
    },
    get: (id) => bySession.get(session() ?? "")?.get(id),
  };
}

export interface ForgetToolContext extends MemoryProjectScope {
  readonly memory: MemoryStore;
  readonly shown: ShownMemories;
}

export interface ForgetPlan {
  /** The records to erase, as they are stored now. */
  readonly targets: readonly MemoryRecord[];
  /** Named ids that are not erased, each with the reason in plain words. */
  readonly refused: readonly { readonly id: string; readonly reason: string }[];
  /** The answer when nothing is to be erased. */
  readonly answer?: JsonObject;
}

/** The `ids` of a call, or undefined when it names none (then `query` decides). */
export function forgetIdsOf(input: unknown): readonly string[] | undefined {
  const given: unknown =
    input !== null && typeof input === "object"
      ? ownField(input as { ids?: unknown }, "ids")
      : undefined;
  if (given === undefined || given === null || (Array.isArray(given) && given.length === 0))
    return undefined;
  if (!Array.isArray(given) || given.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new Error("ids must be a list of memory ids, as recall returns them.");
  }
  return [...new Set(given as string[])];
}

/** Exactly the named memories: each one shown in this chat, still stored with the text that was shown, and this chat's to erase. */
export async function planForgetByIds(
  context: ForgetToolContext,
  ids: readonly string[],
): Promise<ForgetPlan> {
  const stored = new Map(
    (await context.memory.list()).map((record) => [record.id, record] as const),
  );
  const targets: MemoryRecord[] = [],
    refused: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const text = context.shown.get(id),
      record = stored.get(id);
    if (text === undefined)
      refused.push({
        id,
        reason: "this id was not shown in this chat; call recall first and use an id it returns",
      });
    else if (record === undefined) refused.push({ id, reason: ALREADY_GONE });
    else if (!isThisChatsRecord(record, context))
      refused.push({ id, reason: notErasableReason(record) });
    else if (record.content !== text)
      refused.push({
        id,
        reason: "its text has changed since it was shown; call recall and read it again",
      });
    else targets.push(record);
  }
  return { targets, refused };
}

/** The one memory whose text the request repeats, or an answer that offers the closest ones (what `/recall` shows for the words). */
export async function planForgetByQuery(
  context: ForgetToolContext,
  query: string,
  ranked: readonly MemoryRecord[],
): Promise<ForgetPlan> {
  const facts = (await listProjectMemoryRecords(context.memory, context)).filter(
    (record) =>
      isUserFactRecord(record) &&
      (isThisChatsRecord(record, context) || isSharedByOrganisation(record, context)),
  );
  const same = facts.filter((record) => isSameText(record.content, query));
  if (same.length === 1 && isThisChatsRecord(same[0]!, context))
    return { targets: same, refused: [] };
  // The closest first: the same text, then what holds every word of the request, then what holds half of them.
  const words = facts.filter((record) => recordMatchesRecallQuery(record, query));
  const matched = [
    ...new Set([
      ...same,
      ...words.filter((record) => recordMatchesForgetQuery(record, query)),
      ...words,
    ]),
  ];
  let characters = 0;
  const offered = new Map<string, MemoryRecord>();
  const offer = (record: MemoryRecord): void => {
    characters += record.content.length;
    if (offered.size === 0 || characters <= OFFERED_CHARACTERS) offered.set(record.id, record);
  };
  matched.slice(0, OFFERED_MATCHES).forEach(offer);
  const more = matched.length - offered.size;
  for (const record of ranked) {
    if (offered.size >= OFFERED_IN_ALL || more > 0) break;
    if (record.content.length > 0 && !offered.has(record.id)) offer(record);
  }
  if (offered.size === 0) {
    const note =
      facts.length === 0
        ? "nothing matched"
        : "nothing matched, so NOTHING was erased. If the person means a stored memory, call recall with other words for it.";
    return { targets: [], refused: [], answer: { ok: true, forgotten: 0, proof: [], note } };
  }
  return {
    targets: [],
    refused: [],
    answer: {
      ok: false,
      forgotten: 0,
      proof: [],
      reason: FORGET_WHICH_MEMORY,
      closest: [...offered.values()].map((record) => shownRow(context, record)),
      ...(more > 0 ? { more } : {}),
      note:
        "NOTHING was erased: the query is not the full text of one stored memory. Read the texts in closest: call forget with the ids of " +
        "the ones the person really means, or ask the person which. A memory with cannotErase stays stored: tell the person why. If none is " +
        "meant, tell the person that no such memory is stored." +
        (more > 0
          ? ` ${more} more match and are not listed: ask again with more of the memory's words.`
          : ""),
    },
  };
}

/** The other memories that still say what an erased one said: a copy in this chat's own notes, a lesson, an older version. */
export async function stillStoredCopies(
  context: ForgetToolContext,
  erased: readonly MemoryRecord[],
): Promise<{ readonly named: readonly JsonObject[]; readonly more: number }> {
  if (erased.length === 0) return { named: [], more: 0 };
  const rest = await listProjectMemoryRecords(context.memory, context).catch(
    () => [] as MemoryRecord[],
  );
  const gone = new Set(erased.map((record) => record.id));
  const copies = rest.filter(
    (record) =>
      !gone.has(record.id) &&
      (isThisChatsRecord(record, context) || isSharedByOrganisation(record, context)) &&
      (recordReferencesAnyId(record, gone) ||
        erased.some(
          (fact) =>
            recordReferencesAnyId(fact, new Set([record.id])) ||
            isSameText(record.content, fact.content) ||
            (!isUserFactRecord(record) &&
              (derivedRecordCarriesFact(record, fact) ||
                recordMatchesForgetQuery(record, fact.content))),
        )),
  );
  return {
    named: copies.slice(0, OFFERED_IN_ALL).map((record) => shownRow(context, record)),
    more: Math.max(0, copies.length - OFFERED_IN_ALL),
  };
}

/** What the answer adds when a memory it did not erase still says the same. */
export const FORGET_STILL_STORED_NOTE =
  " STILL STORED: the memories in stillStored say the same or belong to it. Call forget with the ids of " +
  "those the person also means, or tell the person that they are still stored. One with cannotErase stays.";

/** What it adds when there are more of them than it names. */
export const forgetMoreStoredNote = (more: number): string =>
  more > 0
    ? ` ${more} more are stored and not listed: they are named when the ones in stillStored are forgotten.`
    : "";

export const ALREADY_GONE = "it is no longer stored; something else has already erased it";
const NOT_THIS_CHATS =
  "it belongs to another person, agent or project, so this chat cannot erase it; it is still stored";
const SHARED = "the whole organisation shares it, so this chat cannot erase it; it is still stored";

function notErasableReason(record: MemoryRecord): string {
  return ownField(record, "orgId") !== undefined ? SHARED : NOT_THIS_CHATS;
}

/** Why a memory the store did not delete is not in `erased`: another chat erased it in the meantime, or it is still stored. */
export async function notDeletedReason(memory: MemoryStore, id: string): Promise<string> {
  const left = await memory.list().catch(() => undefined);
  return left !== undefined && left.every((record) => record.id !== id)
    ? ALREADY_GONE
    : "the store did not delete the record";
}

function shownRow(
  context: ForgetToolContext,
  record: MemoryRecord,
): JsonObject & { id: string; text: string } {
  context.shown.add(record.id, record.content);
  return {
    id: record.id,
    text: record.content,
    ...(isThisChatsRecord(record, context) ? {} : { cannotErase: notErasableReason(record) }),
  };
}

/** Whether the record is one the whole organisation shares with this project: this chat shows it in `/memory`, but cannot erase it. */
function isSharedByOrganisation(record: MemoryRecord, scope: MemoryProjectScope): boolean {
  return (
    ownField(record, "orgId") !== undefined &&
    ownField(record, "ownerId") === undefined &&
    recordBelongsToProject(record, scope)
  );
}

/** Whether the record is this chat's to erase: of this project and agent, and no other person's. The person's own facts may name no project. */
function isThisChatsRecord(record: MemoryRecord, scope: MemoryProjectScope): boolean {
  const owner = ownField(record, "ownerId");
  if (
    ownField(record, "orgId") !== undefined ||
    (owner !== undefined && owner !== ownField(scope, "userId"))
  )
    return false;
  return (
    recordBelongsToProject(record, scope) ||
    (record.scope === "user" &&
      owner !== undefined &&
      ownField(record, "workspaceId") === undefined &&
      (ownField(record, "agentId") ?? scope.agentId) === scope.agentId)
  );
}
