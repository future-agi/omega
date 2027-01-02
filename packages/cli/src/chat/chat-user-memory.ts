import type {
  FileMemoryStore,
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
import { isForThePerson } from "./places-of-words.js";
import type { WordsOfChats } from "./words-of-chats.js";

/** The bounded lookup a store may offer beside `list()`; standing rules and session digests read through it. */
const FIND_LIVE = Symbol.for("omega.memory.findLive");
/** The rule the store's own admission asks, so that another user's record is no candidate of any stage of a search (`memory-reader-rule.ts` in `@omega/memory`). */
const READER_RULE = Symbol.for("omega.memory.readerRule");
/** How many more rows a search asks for, once, when records of other users took places in its result. */
const REFILL_ROWS = 100;
/** Where the view keeps the store behind it, so that {@link unfilteredChatMemory} finds it through further proxies too. */
const UNFILTERED = Symbol("omega.chat.unfilteredMemory");
/** Reads the {@link HadUsers} of the chat. */
const HAD_USERS = Symbol("hadUsers");

type OwnedPlace = { readonly ownerId?: string; readonly metadata?: unknown };

/**
 * In the metadata of what a command of Omega saved while it ran inside Omega (`true`), or something else than Omega wrote ({@link WITHOUT_OMEGA}): no word
 * of a person, so no chat uses it (who-saved-a-fact.ts).
 */
export const PUT_BY_A_TOOL = "putByATool";
export const WITHOUT_OMEGA = "without-omega";
/** Omega could not tell who ran the command, a person or a model. Only the chats that read a folder's file beside their own leave it out (put-facts.ts). */
export const WHO_UNKNOWN = "unknown";
export const markOf = (one: OwnedPlace): unknown =>
  fieldOf(ownField(one, "metadata"), PUT_BY_A_TOOL);
export const isMarkedInsideOmega = (one: OwnedPlace): boolean =>
  markOf(one) !== undefined && markOf(one) !== WHO_UNKNOWN;

/** The user a record or block names, or undefined. An empty name is no user. */
function namedOwner(place: OwnedPlace): string | undefined {
  const owner: unknown = ownField(place, "ownerId");
  return typeof owner === "string" && owner.length > 0 ? owner : undefined;
}

/** Why no chat uses a record, where the person sees it; undefined for one that chats use. */
export function notUsedBecause(one: OwnedPlace): string | undefined {
  const mark = markOf(one);
  if (mark === undefined) return undefined;
  if (mark === WITHOUT_OMEGA) return "not used, Omega cannot tell who wrote it";
  // The mark of a line that ran in a chat (who-saved-a-fact.ts): that chat ended first, or a script gave the number.
  const isOfALine = typeof mark === "string" && mark.startsWith("line-");
  return `not used, ${isOfALine ? "no chat has kept it yet" : "saved from inside Omega"}`;
}
const isUsedByChats = (one: OwnedPlace): boolean => !isMarkedInsideOmega(one) || isForThePerson();

/** `record` as the chats see it that read its file beside their own. `counts`: the file or this fact in it is surely the person's. */
export const asReadBeside = (record: MemoryRecord, counts: boolean): MemoryRecord =>
  markOf(record) === WHO_UNKNOWN || (!counts && markOf(record) === undefined)
    ? { ...record, metadata: { ...record.metadata, [PUT_BY_A_TOOL]: WITHOUT_OMEGA } }
    : record;

/** `record` without that mark. */
export function withoutMark(record: MemoryRecord): MemoryRecord {
  const metadata = Object.entries(ownField(record, "metadata") ?? {});
  return {
    ...record,
    metadata: Object.fromEntries(metadata.filter(([name]) => name !== PUT_BY_A_TOOL)),
  };
}

/**
 * Whether a chat of `userId` (undefined: a chat without `--user`) may use a record or block. One that names a user
 * belongs to that user's chats only; one that names none is the project's, and every chat of the project may use it. Nobody uses what has the mark of
 * {@link PUT_BY_A_TOOL}.
 */
export function chatUserMayUse(place: OwnedPlace, userId: string | undefined): boolean {
  const owner = namedOwner(place);
  return (owner === undefined || owner === userId) && isUsedByChats(place);
}

/** An own field of a value that may be no object. */
function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? ownField(value, key) : undefined;
}

function livingOf(record: MemoryRecord): unknown {
  return fieldOf(fieldOf(fieldOf(record, "metadata"), "ingest"), "omegaLiving");
}

/** The turn a line without an owner was said in, when `record` is a line the chat kept by itself ("Remember ...", "From now on ..."). */
function keptLineTurn(record: MemoryRecord): string | undefined {
  if (namedOwner(record) !== undefined) return undefined;
  const metadata: unknown = fieldOf(record, "metadata");
  if (fieldOf(metadata, "learned") !== true || fieldOf(metadata, "via") !== "lead-in")
    return undefined;
  if (fieldOf(metadata, "saidBy") === SAID_BY_NOBODY) return undefined;
  const turn: unknown = fieldOf(metadata, "sourceRunId");
  return typeof turn === "string" ? turn : undefined;
}

/** What a line says that a chat without `--user` kept (learning-workflow.ts). */
export const SAID_BY_NOBODY = "nobody";

/** What an erase writes into a line that stays although nobody can say whose it is: no chat uses it, also when no user is left. */
export const SAID_BY_UNKNOWN = "?";
const isOfUnknown = (record: MemoryRecord): boolean =>
  namedOwner(record) === undefined &&
  fieldOf(fieldOf(record, "metadata"), "saidBy") === SAID_BY_UNKNOWN;

/** See {@link keptLineOwners}: the project's own word on whether somebody used `--user`, beside the records of the store. */
export type HadUsers = () => boolean;

/** The records that a dream made this one of, by id. */
function madeFrom(record: MemoryRecord): readonly string[] {
  const ids: unknown = fieldOf(fieldOf(record, "metadata"), "consolidatedFrom");
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** The turn that each kept line without a name was said in, and who spoke in each turn that is there. */
function turnsOf(records: readonly MemoryRecord[]): {
  readonly lines: ReadonlyMap<string, string>;
  readonly speakers: ReadonlyMap<string, string | undefined>;
  readonly anyUser: boolean;
} {
  const lines = new Map<string, string>();
  const speakers = new Map<string, string | undefined>();
  let anyUser = false;
  for (const record of records) {
    const line = keptLineTurn(record);
    if (line !== undefined) lines.set(record.id, line);
    const owner = namedOwner(record);
    anyUser ||= owner !== undefined;
    const turn: unknown = fieldOf(fieldOf(record, "metadata"), "runId");
    if (typeof turn === "string") speakers.set(turn, owner ?? speakers.get(turn));
  }
  return { lines, speakers, anyUser };
}

/**
 * The users whose words a record without a name can hold: a line that a chat kept, by the turn it was said in, and what a dream made of
 * such lines, by these. Earlier releases saved both without the user. `null` stands for a user nobody can name: the turn or the source is
 * gone, and somebody uses `--user`, by the records of the store or by `hadUsers`. A record that is not in the answer is the project's.
 */
export function keptLineUsers(
  records: readonly MemoryRecord[],
  hadUsers: HadUsers = () => false,
): ReadonlyMap<string, ReadonlySet<string | null>> {
  const { lines, speakers, anyUser } = turnsOf(records);
  const users = new Map<string, Set<string | null>>();
  const made = records.filter(
    (record) => namedOwner(record) === undefined && madeFrom(record).length > 0,
  );
  const unknown = records.filter(isOfUnknown);
  if (!anyUser && unknown.length === 0 && (lines.size + made.length === 0 || !hadUsers()))
    return users;
  for (const [id, turn] of lines) {
    const speaker = speakers.get(turn);
    if (speaker !== undefined || !speakers.has(turn)) users.set(id, new Set([speaker ?? null]));
  }
  for (const { id } of unknown) users.set(id, new Set([...(users.get(id) ?? []), null]));
  const stored = new Set(records.map(({ id }) => id));
  // Something can also be made of what was made.
  for (let before = -1, now = 0; before < now; ) {
    before = now;
    now = 0;
    for (const record of made) {
      const sources = madeFrom(record);
      const all = new Set([record.id, ...sources].flatMap((id) => [...(users.get(id) ?? [])]));
      if (sources.some((id) => !stored.has(id))) all.add(null);
      if (all.size > 0) users.set(record.id, all);
      now += all.size;
    }
  }
  return users;
}

/** The user whose chats may use such a record; `null` when it is nobody's: two users are in it, or one nobody can name. */
export function keptLineOwners(
  records: readonly MemoryRecord[],
  hadUsers?: HadUsers,
): ReadonlyMap<string, string | null> {
  return new Map(
    [...keptLineUsers(records, hadUsers)].map(([id, users]) => [
      id,
      users.size === 1 ? [...users][0]! : null,
    ]),
  );
}

/** Among records to erase: what a dream made first, then the kept lines, then the turns. Each says whose the one before it is. */
export function madeFromLinesFirst(
  records: readonly MemoryRecord[],
  users: ReadonlyMap<string, unknown>,
): readonly MemoryRecord[] {
  const rank = (record: MemoryRecord): number =>
    !users.has(record.id) ? 2 : madeFrom(record).length > 0 ? 0 : 1;
  return [...records].sort((left, right) => rank(left) - rank(right));
}

/** The rule for one reading: which records a chat of `userId` may use, given the records it starts from. `mayGo`: the rule for its words. */
function readerRule(
  userId: string | undefined,
  lineOwners: ReadonlyMap<string, string | null>,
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
  const mayUse = (record: MemoryRecord): boolean =>
    chatUserMayUse(record, userId) &&
    (!lineOwners.has(record.id) || lineOwners.get(record.id) === userId);
  return {
    over(records) {
      if (!records.some((record) => sourcesOf(record).length > 0)) return;
      for (const record of records) {
        if (mayGo !== undefined) mayGoAlong.set(record.id, mayGo(record) === true);
        const id: unknown = fieldOf(fieldOf(livingOf(record), "episode"), "episodeId");
        if (typeof id !== "string") continue;
        usable.set(id, usable.get(id) === true || mayUse(record));
        if (mayGo !== undefined)
          mayGoAlong.set(id, mayGoAlong.get(id) !== false && mayGo(record) === true);
      }
    },
    admits: (record) =>
      mayUse(record) &&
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
  hadUsers?: HadUsers,
): S {
  /** Read once: a chat of this release stores a user's kept line with the user's name. */
  let lineOwners: Promise<ReadonlyMap<string, string | null>> | undefined;
  const ownersOfLines = async (): Promise<ReadonlyMap<string, string | null>> => {
    lineOwners ??= inner.list().then((records) => keptLineOwners(records, hadUsers));
    try {
      return await lineOwners;
    } catch (error) {
      lineOwners = undefined;
      throw error;
    }
  };
  /** Keeps what the user may read. The episodes are listed only when a playbook without an owner is among the records. */
  const readable = async (
    records: readonly MemoryRecord[],
    all?: readonly MemoryRecord[],
  ): Promise<(record: MemoryRecord) => boolean> => {
    const rule = readerRule(userId, await ownersOfLines(), words?.admits());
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
      const ruled = { ...asked, [READER_RULE]: readerRule(userId, await ownersOfLines(), words?.admits()) };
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
      if (property === HAD_USERS) return hadUsers;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (property === "search") return search;
      if (property === "put" && !isFixedMember(target, property)) {
        return async (record: Parameters<S["put"]>[0], ...rest: unknown[]): Promise<unknown> => {
          const given = words === undefined ? record : words.mark(record);
          const saved = (await value.call(target, given, ...rest)) as MemoryRecord;
          // Where the same words stand already, of no use for chats, this chat says them now.
          const isTheSame = (one: MemoryRecord): boolean =>
            isMarkedInsideOmega(one) &&
            one.content === saved.content &&
            namedOwner(one) === namedOwner(saved);
          const { update } = target as unknown as Partial<Pick<FileMemoryStore, "update">>;
          let own = saved;
          for (const one of (await target.list(saved.scope)).filter(isTheSame)) {
            const { metadata } = withoutMark(one);
            const now = await update?.call(target as never, one.id, { metadata: metadata! });
            if (one.id === saved.id && now !== undefined) own = now;
          }
          return own;
        };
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

/** The facts that a chat reads beside its own memory file (put-facts.ts, which only a chat loads). */
export interface FactsBeside {
  /** The facts as a chat sees them; none while the file is not there, may not be read, or cannot be. */
  readonly all: () => Promise<readonly MemoryRecord[]>;
  /** Whether the file has, or had, the fact with this id. */
  readonly has: (id: string) => boolean;
  /** How many records of the file are none of them. */
  readonly others: () => number;
  /** The file itself. */
  readonly file: () => MemoryStore;
  /** Puts back what was erased. Undefined when the fact with this id was never one of these. */
  readonly putBack: (id: string) => Promise<MemoryRecord> | undefined;
}

const besideByWhole = new WeakMap<MemoryStore, FactsBeside>();

/** Notes that the chats which use `memory` read `facts` too. */
export function noteFactsBeside(memory: MemoryStore, facts: FactsBeside): void {
  besideByWhole.set(unfilteredChatMemory(memory), facts);
}

/** Those that a chat's memory has beside its own file; `memory` can be the whole store behind it too. */
export function putFactsBeside(memory: MemoryStore): FactsBeside | undefined {
  return besideByWhole.get(unfilteredChatMemory(memory));
}

/** Every record that a chat's memory is made of, whoever may read it: its own file, and the facts beside it. */
export async function everyRecord(memory: MemoryStore): Promise<MemoryRecord[]> {
  const own = await unfilteredChatMemory(memory).list();
  return [...own, ...((await putFactsBeside(memory)?.all()) ?? [])];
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
  const all = await unfilteredChatMemory(memory).list();
  const lineOwners = keptLineOwners(all, Reflect.get(memory, HAD_USERS) as HadUsers | undefined);
  return all.filter(
    (record) => (namedOwner(record) !== undefined || lineOwners.has(record.id)) && matches(record),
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

import { FileMemoryStore as CrossUserFileMemoryStore } from "@omega/core";
import crossUserPath from "node:path";
import { supersededMemoryIds as crossSupersededIds } from "@omega/memory/machinery";
import { CHAT_MEMORY_STORE_OPTIONS } from "./chat-memory-policy.js";
import { profileHome } from "./profiles.js";

function foldedCrossContent(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLowerCase();
}

function isUserFactRecordShape(record: { readonly tags?: readonly string[]; readonly metadata?: unknown }): boolean {
  const tags = ownField(record, "tags");
  if (Array.isArray(tags) && tags.includes("user-fact")) return true;
  return fieldOf(ownField(record, "metadata"), "source") === "user-fact";
}

/**
 * Enable genuine cross-project `--user <id>` personal memory persistence while preserving strict
 * project-to-project isolation (when `--user` is absent) and strict user-to-user isolation.
 * - Default store: mirrors `scope: "user"` facts into `<OMEGA_HOME>/user-memory.json` (no `workspaceId`)
 *   and merges them on `search`/`list`/`delete`.
 * - Shared `--memory-store`: marks `scope: "user"` facts `crossProjectUser: true` and queries them
 *   across workspaces for the same `ownerId`.
 */
export function withCrossProjectUserMemory<S extends MemoryStore>(
  inner: S,
  options: {
    readonly userId: string | undefined;
    readonly env: NodeJS.ProcessEnv;
    readonly hasExplicitMemoryStore: boolean;
  },
): S {
  const { userId, env, hasExplicitMemoryStore } = options;
  if (userId === undefined || userId.length === 0) return inner;

  let openedUserStore: CrossUserFileMemoryStore | undefined;
  const userStore = (): CrossUserFileMemoryStore => {
    openedUserStore ??= new CrossUserFileMemoryStore(
      crossUserPath.join(profileHome(env), "user-memory.json"),
      CHAT_MEMORY_STORE_OPTIONS,
    );
    return openedUserStore;
  };

  return new Proxy(inner, {
    get(target, property) {
      if (property === UNFILTERED) return Reflect.get(target, property, target);
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor" || isFixedMember(target, property)) {
        return value;
      }

      if (property === "put") {
        return async (record: Parameters<S["put"]>[0], ...rest: unknown[]): Promise<MemoryRecord> => {
          const recScope = ownField(record, "scope");
          const recOwner = ownField(record, "ownerId");
          const isOwnUserFact = recScope === "user" && recOwner === userId && isUserFactRecordShape(record);
          const toInner =
            isOwnUserFact && hasExplicitMemoryStore
              ? {
                  ...record,
                  metadata: {
                    ...(ownField(record, "metadata") ?? {}),
                    crossProjectUser: true,
                  },
                }
              : record;
          const saved = (await value.call(target, toInner, ...rest)) as MemoryRecord;
          if (isOwnUserFact && !hasExplicitMemoryStore) {
            try {
              const store = userStore();
              const existing = (await store.list("user")).filter((r) => ownField(r, "ownerId") === userId);
              const dup = existing.find((r) => foldedCrossContent(r.content) === foldedCrossContent(saved.content));
              if (dup === undefined) {
                const withoutWs: Record<string, unknown> = Object.assign(Object.create(null), record);
                delete withoutWs.workspaceId;
                await store.put({
                  ...(withoutWs as Parameters<MemoryStore["put"]>[0]),
                  scope: "user",
                  ownerId: userId,
                  content: saved.content,
                  metadata: {
                    ...(ownField(saved, "metadata") ?? {}),
                    crossProjectUser: true,
                  },
                });
              }
            } catch {
              // Best-effort personal mirror.
            }
          }
          return saved;
        };
      }

      if (property === "search") {
        return async (query: MemoryQuery, ...rest: unknown[]): Promise<MemorySearchResult[]> => {
          const hits = (await value.call(target, query, ...rest)) as MemorySearchResult[];
          const scopes = ownField(query, "scopes");
          const owner = ownField(query, "ownerId");
          if (owner !== userId || (scopes !== undefined && !scopes.includes("user"))) {
            return hits;
          }
          const extraQuery: Record<string, unknown> = { ...query, scopes: ["user"], ownerId: userId };
          delete extraQuery.workspaceId;
          let extraHits: MemorySearchResult[] = [];
          try {
            extraHits = hasExplicitMemoryStore
              ? ((await value.call(target, extraQuery as unknown as MemoryQuery, ...rest)) as MemorySearchResult[])
              : await userStore().search(extraQuery as unknown as MemoryQuery);
          } catch {
            extraHits = [];
          }
          if (extraHits.length === 0) return hits;
          const seenText = new Set(hits.map((h) => foldedCrossContent(h.record.content)));
          const allRecords = [...hits.map((h) => h.record), ...extraHits.map((h) => h.record)];
          const superseded = crossSupersededIds(allRecords);
          const merged = [...hits];
          for (const hit of extraHits) {
            if (ownField(hit.record, "ownerId") !== userId) continue;
            if (superseded.has(hit.record.id)) continue;
            const norm = foldedCrossContent(hit.record.content);
            if (seenText.has(norm)) continue;
            seenText.add(norm);
            merged.push(hit);
          }
          return merged.sort((a, b) => b.score - a.score);
        };
      }

      if (property === "list") {
        return async (scope?: MemoryScope, listOpts?: MemoryListOptions): Promise<MemoryRecord[]> => {
          const listed = (await (listOpts === undefined ? value.call(target, scope) : value.call(target, scope, listOpts))) as MemoryRecord[];
          if (scope !== undefined && scope !== "user") return listed;
          try {
            const extra = hasExplicitMemoryStore
              ? ((await value.call(target, "user")) as MemoryRecord[]).filter((r) => ownField(r, "ownerId") === userId)
              : (await userStore().list("user")).filter((r) => ownField(r, "ownerId") === userId);
            if (extra.length === 0) return listed;
            const seen = new Set(listed.map((r) => foldedCrossContent(r.content)));
            const merged = [...listed];
            for (const rec of extra) {
              const norm = foldedCrossContent(rec.content);
              if (seen.has(norm)) continue;
              seen.add(norm);
              merged.push(rec);
            }
            return merged;
          } catch {
            return listed;
          }
        };
      }

      if (property === "delete") {
        return async (id: string, ...rest: unknown[]): Promise<boolean> => {
          let deletedContent: string | undefined;
          if (!hasExplicitMemoryStore) {
            try {
              const all = (await target.list("user")).filter((r) => ownField(r, "ownerId") === userId);
              deletedContent = all.find((r) => r.id === id)?.content;
            } catch {
              // ignore
            }
          }
          const innerDeleted = Boolean(await value.call(target, id, ...rest));
          if (!hasExplicitMemoryStore) {
            try {
              const store = userStore();
              const mirrorRecords = (await store.list("user")).filter((r) => ownField(r, "ownerId") === userId);
              for (const rec of mirrorRecords) {
                if (
                  rec.id === id ||
                  (deletedContent !== undefined && foldedCrossContent(rec.content) === foldedCrossContent(deletedContent))
                ) {
                  await store.delete(rec.id, ...(rest as [Parameters<MemoryStore["delete"]>[1]?]));
                }
              }
            } catch {
              // ignore
            }
          }
          return innerDeleted;
        };
      }

      return value.bind(target) as unknown;
    },
  });
}
