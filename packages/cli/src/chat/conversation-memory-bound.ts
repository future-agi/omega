import type { MemoryStore } from "@omega/core";
import { isFixedMember } from "./fixed-member.js";

/**
 * A recalled conversation message longer than this is shown to the model as a short note about it. Project memory and
 * the saved chat session hold the whole message; the note keeps one pasted log from being sent with every later request.
 */
export const MAX_CONVERSATION_MEMORY_CHARS = 2_000;
const HEAD_CHARS = 1_000;
const TAIL_CHARS = 500;
/** With a part that answers the question the note is no longer than without one: the three together are the two above. */
const HEAD_BESIDE_MATCH = 500;
const TAIL_BESIDE_MATCH = 250;
const MATCH_CHARS = 740;
/** A sentence or line longer than this is read in pieces of at most this length, cut at a space. */
const MAX_PIECE_CHARS = 300;
const MAX_QUERY_CHARS = 2_048;
const MAX_QUERY_WORDS = 32;

interface Span {
  readonly start: number;
  readonly end: number;
}

/** The start of `text`, cut between words where there is a space near the cut, so no half of a longer value is kept. */
function headOf(text: string, chars: number): string {
  return text
    .slice(0, chars)
    .replace(/\s\S{0,300}$/, "")
    .replace(/[\uD800-\uDBFF]$/, "");
}

function tailOf(text: string, chars: number): string {
  return text
    .slice(-chars)
    .replace(/^\S{0,300}\s/, "")
    .replace(/^[\uDC00-\uDFFF]/, "");
}

/** The words of `text` without common endings. A run of a script that puts no spaces between words counts by pairs of characters. */
function wordsOf(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.flatMap((word) => {
    if (
      !/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u.test(
        word,
      )
    )
      return [word.replace(/(?<=\p{L}{3})(?:ing|ed|es|s)$/u, "")];
    const characters = [...word];
    return characters.length < 2
      ? characters
      : characters.slice(1).map((character, index) => characters[index]! + character);
  });
}

/** `a - b`, or 0 when only rounding tells the two apart. */
function apart(a: number, b: number): number {
  return Math.abs(a - b) < 1e-9 ? 0 : a - b;
}

/** The sentences and lines of `text`, in order. */
function spansOf(text: string): Span[] {
  const spans: Span[] = [];
  let start = 0;
  const add = (end: number): void => {
    while (end - start > MAX_PIECE_CHARS) {
      const space = text.slice(start, start + MAX_PIECE_CHARS).search(/\s\S*$/);
      if (space > 0) {
        spans.push({ start, end: start + space + 1 });
        start += space + 1;
        continue;
      }
      // One unbroken run (an encoded value): it is not shown in part, so it is no span.
      const next = text.slice(start, end).search(/\S\s/);
      start = next < 0 ? end : start + next + 2;
    }
    if (text.slice(start, end).trim() !== "") spans.push({ start, end });
    start = end;
  };
  for (const boundary of text.matchAll(/[.!?](?=\s)|[。！？]|\n/g)) add(boundary.index + 1);
  add(text.length);
  return spans;
}

/**
 * The parts of `text` between `from` and `to` that share most with `query`, in their order, or `undefined` when none
 * shares a word with it. A word found in few parts weighs more than one found in many. Of parts that share the same
 * words, the one that says something the rest of the message does not comes first. Each part comes with the sentence
 * before and after it while there is room.
 */
function matchingParts(text: string, query: string, from: number, to: number): string | undefined {
  const asked = [...new Set(wordsOf(query.slice(0, MAX_QUERY_CHARS)))].slice(0, MAX_QUERY_WORDS);
  if (asked.length === 0) return undefined;
  const spans = spansOf(text);
  const words = spans.map(({ start, end }) => new Set(wordsOf(text.slice(start, end))));
  const spread = new Map<string, number>();
  for (const each of words) for (const word of each) spread.set(word, (spread.get(word) ?? 0) + 1);
  const rarity = (word: string): number => Math.log(1 + spans.length / spread.get(word)!);
  const total = (list: readonly string[]): number =>
    list.reduce((sum, word) => sum + rarity(word), 0);
  const ranked = words
    .map((own, index) => ({
      index,
      score: total(asked.filter((word) => own.has(word))),
      own: own.size === 0 ? 0 : total([...own]) / own.size,
    }))
    .filter(({ index, score }) => score > 0 && spans[index]!.end > from && spans[index]!.start < to)
    .sort((x, y) => apart(y.score, x.score) || apart(y.own, x.own) || x.index - y.index);
  if (ranked.length === 0) return undefined;
  const shown = new Set<number>();
  let left = MATCH_CHARS;
  const take = (index: number): void => {
    const span = spans[index];
    if (span === undefined || shown.has(index)) return;
    const cost = span.end - span.start + "\n[...]\n".length;
    if (cost > left) return;
    shown.add(index);
    left -= cost;
  };
  for (const { index } of ranked.slice(0, 8)) {
    take(index);
    take(index + 1);
    take(index - 1);
    if (left <= 0) break;
  }
  if (shown.size === 0) return undefined;
  const order = [...shown].sort((a, b) => a - b);
  return order
    .map((index, at) => {
      const part = text.slice(spans[index]!.start, spans[index]!.end);
      return at > 0 && spans[order[at - 1]!]!.end !== spans[index]!.start
        ? `\n[...]\n${part}`
        : part;
    })
    .join("")
    .trim();
}

/**
 * The text a request gets for one recalled conversation message. A short message comes whole. Of a long one come its
 * length, its start and its end, and between them the part that matches `query`, when there is one.
 */
export function conversationMemoryText(text: string, query = ""): string {
  if (text.length <= MAX_CONVERSATION_MEMORY_CHARS) return text;
  const lines = text.split("\n").length;
  const size = `${text.length} characters${lines > 1 ? `, ${lines} lines` : ""}`;
  const head = headOf(text, HEAD_BESIDE_MATCH);
  const tail = tailOf(text, TAIL_BESIDE_MATCH);
  const match = matchingParts(text, query, head.length, text.length - tail.length);
  if (match === undefined)
    return `[long message, ${size}; only its start and end are kept here]\n${headOf(text, HEAD_CHARS)}\n[...]\n${tailOf(text, TAIL_CHARS)}`;
  return `[long message, ${size}; only its start, its end and the part that matches are kept here]\n${head}\n[...]\n${match}\n[...]\n${tail}`;
}

/** Tags of the records chat writes by itself for each message. A fact the user asked to keep also carries `user-fact`. */
function isConversationMessage(tags: unknown): boolean {
  return Array.isArray(tags) && tags.includes("conversation") && !tags.includes("user-fact");
}

function bounded<T extends { readonly content: string; readonly tags?: readonly string[] }>(
  record: T,
  query: string,
): T {
  const content: unknown = Object.hasOwn(record, "content") ? record.content : undefined;
  const tags: unknown = Object.hasOwn(record, "tags") ? record.tags : undefined;
  if (
    typeof content !== "string" ||
    content.length <= MAX_CONVERSATION_MEMORY_CHARS ||
    !isConversationMessage(tags)
  )
    return record;
  return { ...record, content: conversationMemoryText(content, query) };
}

/**
 * Bound the conversation messages a search of a chat memory store returns. The store holds them whole, so a search
 * finds, and a selection model is shown, any part of them. Writing, listing, export and every other method are unchanged.
 */
export function withBoundedConversationMemory<S extends MemoryStore>(inner: S): S {
  return new Proxy(inner, {
    get(target, property) {
      if (property === "search") {
        // The runtime passes the run's record selector as a second argument, so every argument goes through.
        return async (
          ...args: Parameters<MemoryStore["search"]>
        ): Promise<Awaited<ReturnType<MemoryStore["search"]>>> => {
          const results = await target.search(...args);
          const asked: unknown = Object.hasOwn(args[0], "text") ? args[0].text : undefined;
          return results.map((result) => {
            const record = bounded(result.record, typeof asked === "string" ? asked : "");
            return record === result.record ? result : { ...result, record };
          });
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" && !isFixedMember(target, property)
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as S;
}
