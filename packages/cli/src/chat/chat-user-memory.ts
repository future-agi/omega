import type {
  MemoryBlock,
  MemoryListOptions,
  MemoryQuery,
  MemoryRecord,
  MemoryScope,
  MemorySearchResult,
  MemoryStore,
} from "@omega/core";
import type { SocietyBrain } from "../society/brain.js";
import { ownField } from "../own-fields.js";
import { isFixedMember } from "./fixed-member.js";
import type { WordsOfChats } from "./words-of-chats.js";

/** The bounded lookup a store may offer beside `list()`; standing rules and session digests read through it. */
const FIND_LIVE = Symbol.for("omega.memory.findLive");
/** The rule the store's own admission asks, so that another user's record is no candidate of any stage of a search (`memory-reader-rule.ts` in `@omega/memory`). */
const READER_RULE = Symbol.for("omega.memory.readerRule");
/** How many more rows a search asks for, once, when records of other users took places in its result. */
const REFILL_ROWS = 100;
/** Where the view keeps the store behind it, so that {@link unfilteredChatMemory} finds it through further proxies too. */
const UNFILTERED = Symbol("omega.chat.unfilteredMemory");

type OwnedPlace = { readonly ownerId?: string };

/** The user a record or block names, or undefined. An empty name is no user. */
function namedOwner(place: OwnedPlace): string | undefined {
  const owner: unknown = ownField(place, "ownerId");
  return typeof owner === "string" && owner.length > 0 ? owner : undefined;
}

/**
 * Whether a chat of `userId` (undefined: a chat without `--user`) may use a record or block. One that names a user
 * belongs to that user's chats only; one that names none is the project's, and every chat of the project may use it.
 */
export function chatUserMayUse(place: OwnedPlace, userId: string | undefined): boolean {
  const owner = namedOwner(place);
  return owner === undefined || owner === userId;
}

/** An own field of a value that may be no object. */
function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}

function livingOf(record: MemoryRecord): unknown {
  return fieldOf(fieldOf(fieldOf(record, "metadata"), "ingest"), "omegaLiving");
}

/** The rule for one reading: which records a chat of `userId` may use, given the records it starts from. `mayGo`: the rule for its words. */
function readerRule(
  userId: string | undefined,
  mayGo?: (record: MemoryRecord) => boolean | undefined,
): {
  readonly over: (records: readonly MemoryRecord[]) => void;
  readonly admits: (record: MemoryRecord) => boolean;
} {
  /** By episode id: whether a record the chat may use holds it. */
  const usable = new Map<string, boolean>();
  /** The same for the words: undefined when no record holds the episode. */
  const mayGoAlong = new Map<string, boolean>();
  /** For a record that was made of others: when it does not say of which, it stays. */
  const allMayGo = (made: readonly string[]): boolean =>
    made.length > 0 && made.every((id) => mayGoAlong.get(id) === true || id.startsWith(IMPORTED));
  return {
    over(records) {
      if (!records.some((record) => sourcesOf(record).length > 0)) return;
      for (const record of records) {
        if (mayGo !== undefined) mayGoAlong.set(record.id, mayGo(record) === true);
        const id: unknown = fieldOf(fieldOf(livingOf(record), "episode"), "episodeId");
        if (typeof id !== "string") continue;
        usable.set(id, usable.get(id) === true || chatUserMayUse(record, userId));
        if (mayGo !== undefined)
          mayGoAlong.set(id, mayGoAlong.get(id) !== false && mayGo(record) === true);
      }
    },
    admits: (record) =>
      chatUserMayUse(record, userId) &&
      playbookSources(record).every((id) => usable.get(id) !== false) &&
      (mayGo === undefined || (mayGo(record) ?? allMayGo(sourcesOf(record)))),
  };
}

/** What stands in place of an episode in a playbook that was imported as a skill. */
const IMPORTED = "gbrain-skill:";

/** The episodes a playbook without an owner was made from. In earlier releases a chat without `--user` could make one from a user's episodes. */
function playbookSources(record: MemoryRecord): readonly string[] {
  return namedOwner(record) === undefined &&
    fieldOf(livingOf(record), "kind") === "procedural_playbook"
    ? sourcesOf(record)
    : [];
}

/** What a record was made from: the episodes of a playbook, the records that a dream put together. */
function sourcesOf(record: MemoryRecord): readonly string[] {
  const dreamed: unknown = fieldOf(fieldOf(record, "metadata"), "consolidatedFrom");
  if (Array.isArray(dreamed)) return dreamed.filter((id): id is string => typeof id === "string");
  const living = livingOf(record);
  if (fieldOf(living, "kind") !== "procedural_playbook") return [];
  const ids: unknown = fieldOf(fieldOf(living, "playbook"), "provenanceEpisodeIds");
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/**
 * The chat's memory store as its user may read it: every read leaves out what names another user, whatever wrote it and
 * whatever the query asks. Writes, deletes and every other member go to `inner` unchanged, the ones outside the
 * `MemoryStore` interface too. A store that holds no record with an owner reads exactly as it did. With `words`
 * (words-of-chats.ts) a read also leaves out what was said in another place than the next request goes to, and a write is marked.
 */
export function withChatUserMemory<S extends MemoryStore>(
  inner: S,
  userId: string | undefined,
  words?: Pick<WordsOfChats, "admits" | "mark">,
): S {
  /** Keeps what the user may read. The episodes are listed only when a playbook without an owner is among the records. */
  const readable = async (
    records: readonly MemoryRecord[],
    all?: readonly MemoryRecord[],
  ): Promise<(record: MemoryRecord) => boolean> => {
    const rule = readerRule(userId, words?.admits());
    if (records.some((record) => sourcesOf(record).length > 0))
      rule.over(all ?? (await inner.list()));
    return rule.admits;
  };
  const keep = async <R extends MemoryRecord>(
    records: R[],
    all?: readonly MemoryRecord[],
  ): Promise<R[]> => {
    const may = await readable(records, all);
    return records.every(may) ? records : records.filter(may);
  };
  const search = async (query: MemoryQuery, ...rest: unknown[]): Promise<MemorySearchResult[]> => {
    const ask = async (
      asked: MemoryQuery,
    ): Promise<{ readonly all: MemorySearchResult[]; readonly kept: MemorySearchResult[] }> => {
      const ruled = { ...asked, [READER_RULE]: readerRule(userId, words?.admits()) };
      const all = await (
        inner.search as (...args: unknown[]) => Promise<MemorySearchResult[]>
      ).call(inner, ruled, ...rest);
      const may = await readable(all.map((hit) => hit.record));
      return {
        all,
        kept: all.every((hit) => may(hit.record)) ? all : all.filter((hit) => may(hit.record)),
      };
    };
    const first = await ask(query);
    if (first.kept === first.all) return first.all;
    // A store that does not ask the rule: another user's records took places in the result.
    const wanted = first.all.length;
    const more = await ask({ ...query, limit: wanted + REFILL_ROWS });
    return more.kept.slice(0, wanted);
  };
  return new Proxy(inner, {
    get(target, property) {
      if (property === UNFILTERED) return target;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (property === "search") return search;
      if (property === "put" && words !== undefined) {
        return (record: Parameters<S["put"]>[0], ...rest: unknown[]): unknown =>
          value.call(target, words.mark(record), ...rest);
      }
      if (property === "list") {
        return async (
          scope?: MemoryScope,
          options?: MemoryListOptions,
        ): Promise<MemoryRecord[]> => {
          const listed = await (options === undefined
            ? target.list(scope)
            : target.list(scope, options));
          return keep(listed, scope === undefined && options === undefined ? listed : undefined);
        };
      }
      if (property === FIND_LIVE) {
        return async (...args: unknown[]): Promise<MemoryRecord[]> =>
          keep((await value.apply(target, args)) as MemoryRecord[]);
      }
      if (property === "listBlocks") {
        return async (...args: unknown[]): Promise<MemoryBlock[]> =>
          ((await value.apply(target, args)) as MemoryBlock[]).filter((block) =>
            chatUserMayUse(block, userId),
          );
      }
      return isFixedMember(target, property) ? value : value.bind(target);
    },
  });
}

/**
 * The whole store behind a chat's memory, or `memory` itself when it has no user view. For work on the store as a whole,
 * never for what a model reads: an erase must find the copies other users' records hold, and an undo compares them all.
 */
export function unfilteredChatMemory<S extends MemoryStore>(memory: S): S {
  return (Reflect.get(memory, UNFILTERED) as S | undefined) ?? memory;
}

/**
 * How many records of named users `matches` covers that a chat without `--user` does not use, so that the person at the
 * machine learns they exist. A chat with `--user` is told nothing about other users: 0.
 */
export async function countNamedUserRecords(
  memory: MemoryStore,
  userId: string | undefined,
  matches: (record: MemoryRecord) => boolean,
): Promise<number> {
  if (userId !== undefined) return 0;
  return (await unfilteredChatMemory(memory).list()).filter(
    (record) => namedOwner(record) !== undefined && matches(record),
  ).length;
}

/** The line a chat without `--user` prints for {@link countNamedUserRecords}. */
export function namedUserRecordsLine(count: number): string {
  return (
    `${count} more matching record${count === 1 ? " names" : "s name"} a user, so this chat does not use ${count === 1 ? "it" : "them"} and /forget leaves ${count === 1 ? "it" : "them"}. ` +
    "See them with omega memory list; erase one user's records with omega memory erase --user <id>."
  );
}

/**
 * The society brain of a chat with `--user`. The brain is shared by every chat and keeps no owner, so what a user's chat
 * learns is not written to it: no other chat could be kept from it, and an erase by user would miss it. Reading stays.
 */
export function withChatUserBrain(brain: SocietyBrain, userId: string | undefined): SocietyBrain {
  if (userId === undefined) return brain;
  return {
    dir: brain.dir,
    shared: brain.shared,
    recall: (query) => brain.recall(query),
    ...(brain.forgetChat !== undefined ? { forgetChat: brain.forgetChat.bind(brain) } : {}),
    ...(brain.forgetFacts !== undefined ? { forgetFacts: brain.forgetFacts.bind(brain) } : {}),
    contribute: async () => ({
      written: false,
      reason: "a chat with --user keeps its words out of the shared brain",
    }),
  };
}
