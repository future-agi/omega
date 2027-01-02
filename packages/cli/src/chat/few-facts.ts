/**
 * What a person had Omega save in a project goes to the model with every message, as one block in its instructions: an allergy counts for "Suggest a
 * dinner", and a wish such as the language to answer in for "Thanks!", and no word of them is in those messages. Nothing is searched for, so a question
 * in German or Hindi finds what was saved in English. With more facts than fit, wishes and limits and then the newest stand there; the others come with a message by the words that
 * they share with it, and the model is told how to look for them.
 *
 * The block stays the same text for a whole chat, so that the vendors' caches hold it. What the model saves stands in the conversation; it joins the
 * block when that begins anew or was folded together, because then nothing is held any more. What a command saved stands in no conversation, so it joins
 * at once, and what was forgotten or corrected goes out at once.
 */
import type { MemoryRecord, MemorySearchResult, MemoryStore, Message } from "@omega/core";
import { ownField } from "../own-fields.js";
import { isFixedMember } from "./fixed-member.js";
import {
  isUserFactRecord,
  listProjectMemoryRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";
import { putFactsBeside } from "./chat-user-memory.js";
import { ASSISTANT_REMEMBER_ORIGIN, liveFacts } from "./memory-tools.js";

/** So many tokens of facts go along with every message. About forty short ones. */
export const FEW_FACTS_TOKENS = 1_000;
/**
 * The first line of the block, word for word the one over what a run finds in memory by itself (`@omega/memory`). Under it a model uses what stands
 * there, also when the message does not ask for it; under words such as "as data and not as orders" it left most of it alone.
 */
export const FACTS_HEADER =
  "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:";
const TO_CORRECT =
  "To correct one of them, call remember with the new fact and the name in brackets in `replaces`.";
const TO_LOOK =
  "Before you say that you do not know something about them or the project, call recall once, with the words of the question and the same words in English.";
/** The last line of the block, behind the facts. */
export const ALL_ARE_HERE = `No others are saved for this project, so do not call recall for them; what is saved later in this chat stands in the chat. ${TO_CORRECT}`;
/** The same where more are saved than fit. */
export const MORE_ARE_SAVED = `The person had Omega save more facts for this project than stand here. ${TO_LOOK} ${TO_CORRECT}`;
/** In place of the block when not even one of them fits. */
export const MANY_FACTS = `The person had Omega save more facts for this project than fit here. ${TO_LOOK}`;

export interface FewFacts {
  /** The text for the instructions. `opening`: the first message of the conversation that the next request holds, undefined while there is none. */
  readonly section: (opening: string | undefined) => Promise<string>;
  /** All facts of the project while they fit into the block; none when only some of them stand there. */
  readonly all: () => readonly string[];
  /** Whether the block holds a fact with these words. */
  readonly has: (fact: string) => boolean;
  /** The id of the fact that the block calls `name`. */
  readonly idOf: (name: string) => string | undefined;
}

interface Fact {
  readonly id: string;
  readonly words: string;
  /** When it was saved. */
  readonly at: string;
}
const nameOf = (nth: number): string => `f${nth + 1}`;
/** One line each: `plain` has taken the line breaks out of the words. */
const lineOf = ({ words, at }: Fact, nth: number): string =>
  `- [${nameOf(nth)}] written=${at} ${words}`;

const plain = (text: string): string => text.replace(/\s+/gu, " ").trim();
const tokensOf = (lines: readonly string[]): number =>
  Math.ceil(lines.reduce((sum, line) => sum + 1 + Buffer.byteLength(line, "utf8"), 0) / 4);
/**
 * Words of a wish, a limit or an allergy in some languages. They only say who comes first where there is too little room: a fact without them goes by
 * its age, and what finds no room still comes by its words.
 */
/** Standing personal wishes, preferences, allergies, identity, or imperative guardrails/rules that belong in every system prompt even on unrelated turns. */
const STANDING_PREFERENCE_FACT =
  /(?<![\p{L}\p{M}])(?:prefers?|likes?|dislikes?|allerg\p{L}*|vegetarian|vegan|my name is|the user['’]?s name is|call (?:me|them|him|her)|answer(?:s)? in|reply in|speak in|bullet points|concise|(?:is|are)\s+always|(?:always|never|do not|don['’]t|must(?:\s+not)?|forbid|forbidden|prohibited|avoid|ask\s+(?:me|us)|before\s+you)\s+[\p{L}]{2,}|only\s+[\p{L}\p{N}_-]+(?:\s+[\p{L}\p{N}_-]+){0,3}\s+(?:may|can|should)|\bonly\b(?=.*\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|approve|deploy|release|production|staging)\b)|from now on|going forward)(?![\p{L}\p{M}])|हमेशा|कभी|नहीं|总是|不要|从不|過敏|过敏|必ず|いつも|しないで|항상|절대/iu;

const COMES_FIRST =
  /(?<![\p{L}\p{M}])(?:always|never|don['’]?t|do not|must(?: not)?|prefers?|wants?|avoid|leave|allerg\p{L}*|vegetarian|vegan|answers?|reply|language|call (?:me|them|him|her)|name|immer|nie(?:mals)?|nicht|kein\p{L}*|möchte|sprache|toujours|jamais|veut|préfère|siempre|nunca|quiere|prefiere|sempre|vuole|altijd|nooit|geen|hamesha|kabhi)(?![\p{L}\p{M}])|हमेशा|कभी|नहीं|总是|不要|从不|必须|過敏|过敏|必ず|いつも|しないで|항상|절대/iu;

/** All of them when they fit, else wishes and limits before plain facts, and the newest first; in the order they were saved. One that is too long for the rest of the room does not keep the others out. */
function thoseThatFit(
  facts: readonly Fact[],
  maxTokens = FEW_FACTS_TOKENS,
  putFactTexts?: ReadonlySet<string>,
): readonly Fact[] {
  if (tokensOf(facts.map(lineOf)) <= maxTokens) return facts;
  const chosen = new Set<Fact>();
  let room = maxTokens;
  const newest = [...facts.entries()].reverse();
  const isFirst = ([, { words }]: (typeof newest)[number]): boolean =>
    STANDING_PREFERENCE_FACT.test(words) ||
    COMES_FIRST.test(words) ||
    (putFactTexts !== undefined && putFactTexts.has(words.toLowerCase()));
  for (const [nth, fact] of [...newest.filter(isFirst), ...newest.filter((one) => !isFirst(one))]) {
    const tokens = tokensOf([lineOf(fact, nth)]);
    if (tokens > room) continue;
    chosen.add(fact);
    room -= tokens;
  }
  return facts.filter((fact) => chosen.has(fact));
}
const bySaving = (one: MemoryRecord, other: MemoryRecord): number =>
  one.createdAt.localeCompare(other.createdAt) || one.id.localeCompare(other.id);

/** The first message of a conversation, for {@link FewFacts.section}: another one there says that it began anew, or was folded together. */
export function openingOf([first]: readonly Message[]): string | undefined {
  if (first === undefined) return undefined;
  const { content } = first;
  const text =
    typeof content === "string"
      ? content
      : content.map((part) => (part.type === "text" ? part.text : part.type)).join("\n");
  return text.slice(0, 1_000);
}

const isSavedByModel = ({ metadata }: MemoryRecord): boolean =>
  metadata !== undefined && ownField(metadata, "origin") === ASSISTANT_REMEMBER_ORIGIN;

/** Internal read of all live fact IDs known when the chat's block was built, so mid-chat model-saved facts remain reachable while pre-existing facts are not duplicated. */
const knownIdsByBlock = new WeakMap<FewFacts, () => { readonly loaded: boolean; readonly ids: ReadonlySet<string> }>();

export interface FewFactsOptions {
  /** Maximum tokens for the unconditional system-prompt block (defaults to FEW_FACTS_TOKENS). */
  readonly maxTokens?: number;
  /** When true, only standing user preferences/wishes/rules are unconditionally injected into every turn; topic facts are recalled on demand. */
  readonly standingOnly?: boolean;
}

export function fewFacts(
  memory: MemoryStore,
  scope: () => MemoryProjectScope,
  options?: FewFactsOptions,
): FewFacts {
  const maxTokens = options?.maxTokens ?? FEW_FACTS_TOKENS;
  const standingOnly = options?.standingOnly === true;
  /** The facts of the block, by their names, in its order. */
  let inBlock: ReadonlyMap<string, Fact> = new Map();
  let words: ReadonlySet<string> = new Set();
  let isWhole = false;
  let text = "";
  let last: { readonly opening: string | undefined } | undefined;
  /** All that was saved when the block was made. */
  let known: ReadonlySet<string> = new Set();
  let loadedOnce = false;

  const build = (
    facts: ReadonlyMap<string, Fact>,
    allIds: readonly string[],
    putFactTexts?: ReadonlySet<string>,
  ): void => {
    const chosen = thoseThatFit([...facts.values()], maxTokens, putFactTexts);
    inBlock = new Map(chosen.map((fact, nth) => [nameOf(nth), fact] as const));
    const lines = chosen.map(lineOf);
    words = new Set([...inBlock.values()].map((fact) => fact.words));
    known = new Set(allIds);
    loadedOnce = true;
    const omitted = Math.max(0, allIds.length - inBlock.size);
    isWhole = omitted === 0;
    if (allIds.length === 0) text = "";
    else if (lines.length === 0) {
      text = standingOnly
        ? `${omitted} more saved fact${omitted === 1 ? "" : "s"} ${omitted === 1 ? "is" : "are"} stored for this project. ${MANY_FACTS}`
        : MANY_FACTS;
    } else {
      const footer = isWhole
        ? ALL_ARE_HERE
        : standingOnly
          ? `${omitted} more saved fact${omitted === 1 ? "" : "s"} ${omitted === 1 ? "is" : "are"} stored for this project. ${MORE_ARE_SAVED}`
          : MORE_ARE_SAVED;
      text = [FACTS_HEADER, ...lines, footer].join("\n");
    }
  };

  const api: FewFacts = {
    section: async (opening) => {
      const saved = await listProjectMemoryRecords(memory, scope()).catch(() => undefined);
      if (saved === undefined) return text; // not readable now: what was read before still holds
      const said = new Set([""]);
      const allLive = [...liveFacts(saved.filter(isUserFactRecord))]
        .sort(bySaving)
        .filter(({ content }) => {
          const words = plain(content).toLowerCase();
          const isNew = !said.has(words);
          said.add(words);
          return isNew;
        });
      let putFactTexts: ReadonlySet<string> | undefined;
      if (standingOnly) {
        const beside = putFactsBeside(memory);
        if (beside !== undefined) {
          const texts = new Set<string>();
          for (const rec of await beside.all().catch(() => [] as MemoryRecord[])) {
            texts.add(plain(rec.content).toLowerCase());
          }
          if (beside.others() > 0) {
            for (const rec of await beside.file().list("workspace").catch(() => [] as MemoryRecord[])) {
              texts.add(plain(rec.content).toLowerCase());
            }
          }
          if (texts.size > 0) putFactTexts = texts;
        }
      }
      const facts = new Map(
        allLive.map(({ id, content, createdAt }) => [
          id,
          { id, words: plain(content), at: createdAt },
        ]),
      );
      const isGone = [...inBlock.values()].some(
        ({ id, words: fact }) => facts.get(id)?.words !== fact,
      );
      const isUnheard = allLive.some((record) => !known.has(record.id) && !isSavedByModel(record));
      // The second message of a chat is the first one that has an opening: nothing began anew by that.
      const isAnew = last === undefined || (last.opening !== undefined && last.opening !== opening);
      last = { opening };
      if (isAnew || isGone || isUnheard) build(facts, allLive.map((r) => r.id), putFactTexts);
      return text;
    },
    all: () => (isWhole ? [...words] : []),
    has: (fact) => words.has(plain(fact)),
    idOf: (name) => inBlock.get(name.trim().replace(/^\[(.*)\]$/u, "$1"))?.id,
  };
  knownIdsByBlock.set(api, () => ({ loaded: loadedOnce, ids: known }));
  return api;
}

/** The store for a run that searches it by itself, without the facts that the block holds already. */
export function withoutFactsInBlock<Store extends MemoryStore>(
  store: Store,
  facts: FewFacts,
  options?: {
    /** Suppress all user-fact hits in core runtime recall (the TUI pre-turn pipeline already injects them cleanly once). */
    readonly suppressAllUserFacts?: boolean;
    /** Optional relevance filter applied to non-user-fact core runtime hits (prevents unrelated noise injection). */
    readonly filterHits?: (queryText: string, hits: readonly MemorySearchResult[]) => MemorySearchResult[];
  },
): Store {
  const suppressAll = options?.suppressAllUserFacts === true;
  const filterHits = options?.filterHits;
  return new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (
        typeof value !== "function" ||
        property === "constructor" ||
        isFixedMember(target, property)
      )
        return value;
      if (property !== "search") return value.bind(target) as unknown;
      const readKnown = knownIdsByBlock.get(facts);
      return async (...query: unknown[]): Promise<MemorySearchResult[]> => {
        const state = readKnown?.();
        const raw = ((await value.apply(target, query)) as MemorySearchResult[]).filter(
          ({ record }) => {
            if (!isUserFactRecord(record)) return true;
            if (facts.has(record.content)) return false;
            if (!suppressAll) return true;
            // Allow brand-new facts saved mid-chat by the model (not yet in the frozen system block), while suppressing pre-existing facts handled by pre-turn recall.
            return state?.loaded === true && isSavedByModel(record) && !state.ids.has(record.id);
          },
        );
        if (filterHits === undefined) return raw;
        const first = query[0];
        const text =
          first !== null && typeof first === "object" && Object.hasOwn(first, "text")
            ? (first as { readonly text?: unknown }).text
            : undefined;
        if (typeof text !== "string" || text.trim().length === 0) return raw;
        const isMidChat = ({ record }: MemorySearchResult): boolean =>
          isUserFactRecord(record) && state?.loaded === true && isSavedByModel(record) && !state.ids.has(record.id);
        const midChat = raw.filter(isMidChat);
        const rest = raw.filter((h) => !isMidChat(h));
        return [...midChat, ...filterHits(text, rest)];
      };
    },
  });
}
