import { types as nodeTypes } from "node:util";
import { CONVERSATION_FACT_VERSION, readConversationFactValidity } from "../extract/conversation-facts.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { DEFAULT_RRF_K } from "./fusion.js";

// This module, unlike the rest of rank/, knows the conversation-fact record shape: it reads
// metadata.fact.sourceRecordIds as strategy/query-variants.ts does (own data only, never a getter or a Proxy).

/** Options for {@link fuseConversationFactSources}. */
export interface FactSourceFusionOptions {
  /** RRF constant for both legs. @default DEFAULT_RRF_K */
  readonly k?: number;
  /**
   * Ids of fact rows that stay as rows and credit nothing (dialogue-group members). Each is kept in the raw leg
   * at its position and does not serve as a source for another fact.
   */
  readonly keep?: ReadonlySet<string>;
  /**
   * Called once for each fact that folds (its first occurrence), with its id, every present same-binding cited source id
   * that is credited (carriers first, then the other cited sources), and the carriers alone: the sources that name the
   * fact's value. Observation only: it does not change the result.
   */
  readonly onFold?: (factId: string, creditedIds: readonly string[], carrierIds: readonly string[]) => void;
}

const MAX_FACT_SOURCES = 8;

function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || nodeTypes.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
function binding(record: unknown): string {
  return JSON.stringify(["scope", "ownerId", "orgId", "workspaceId", "agentId", "sessionId"].map((key) => field(record, key) ?? null));
}
/** A conversation fact's own source ids (at most 8 own data strings), or undefined when the row is not a well-formed fact. */
function factSources(row: MemorySearchResult): string[] | undefined {
  const fact = field(field(field(row, "record"), "metadata"), "fact");
  if (field(fact, "version") !== CONVERSATION_FACT_VERSION) return undefined;
  const ids = field(fact, "sourceRecordIds");
  if (!Array.isArray(ids) || nodeTypes.isProxy(ids) || ids.length > MAX_FACT_SOURCES) return undefined;
  const out: string[] = [];
  for (let index = 0; index < ids.length; index += 1) {
    const id = field(ids, String(index));
    if (typeof id !== "string" || id.length === 0) return undefined;
    out.push(id);
  }
  return [...new Set(out)];
}

const OBJECT_STOP_WORDS = new Set(["the", "and", "for", "but", "not", "are", "was", "has", "had", "his", "her", "its", "our", "you", "she", "him", "they", "them", "this", "that", "with", "from", "yes", "all", "any", "one", "who", "how", "why", "what", "when", "where"]);
const isWordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
const normalised = (text: string): string => text.toLowerCase().replace(/\s+/gu, " ").trim();
// Scripts written without spaces between words: a token boundary cannot be told from the text, so an object made only of these is matched against the word segments of the turn.
const UNSPACED_OBJECT = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\u30fc\u3005]+$/u;
const firstCodePoint = (text: string): string => String.fromCodePoint(text.codePointAt(0) as number);
const lastCodePoint = (text: string): string => { const units = [...text]; return units[units.length - 1] as string; };

/** Whether `haystack` holds `needle` (both normalised) with no word character of the needle's ends touching a word character of the haystack. Code points, not UTF-16 units. */
function holdsAsToken(haystack: string, needle: string): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const before = at === 0 ? undefined : lastCodePoint(haystack.slice(Math.max(0, at - 2), at));
    const after = end >= haystack.length ? undefined : firstCodePoint(haystack.slice(end));
    if (!(isWordChar(firstCodePoint(needle)) && isWordChar(before)) && !(isWordChar(lastCodePoint(needle)) && isWordChar(after))) return true;
  }
  return false;
}

const segmenters = new Map<string, Intl.Segmenter | undefined>();
/** The word segmenter for an unspaced object's script (zh for Han, ja when kana is present, ko for Hangul, th for Thai), or undefined when `Intl.Segmenter` is unavailable. */
function wordSegmenter(needle: string): Intl.Segmenter | undefined {
  const locale = /[\p{Script=Hiragana}\p{Script=Katakana}\u30fc]/u.test(needle) ? "ja"
    : /\p{Script=Han}/u.test(needle) ? "zh"
      : /\p{Script=Hangul}/u.test(needle) ? "ko" : "th";
  if (!segmenters.has(locale)) {
    segmenters.set(locale, typeof Intl === "object" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(locale, { granularity: "word" }) : undefined);
  }
  return segmenters.get(locale);
}

/**
 * Whether `haystack` holds `needle` (both normalised) as a contiguous run of whole word segments: an occurrence counts
 * only when it starts at a segment start and ends at a segment end. Without `Intl.Segmenter` nothing matches, so the fact stays a row.
 */
function holdsAsWords(haystack: string, needle: string): boolean {
  const segmenter = wordSegmenter(needle);
  if (segmenter === undefined) return false;
  let boundaries: Set<number> | undefined;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (boundaries === undefined) {
      boundaries = new Set<number>();
      for (const part of segmenter.segment(haystack)) {
        boundaries.add(part.index);
        boundaries.add(part.index + part.segment.length);
      }
    }
    if (boundaries.has(at) && boundaries.has(at + needle.length)) return true;
  }
  return false;
}

/**
 * Whether `text` names `object` as a whole token: a case-insensitive match with whitespace normalised, where a word
 * character at either end of the object must not touch another word character of the text. An object shorter than
 * 3 characters, or made only of stop-words, is not matched (the fact stays a row). An object written only in a script
 * without spaces between words (Han, Hiragana, Katakana, Hangul, Thai) needs at least 2 characters and matches only as
 * a run of whole word segments of the text (`Intl.Segmenter`, word granularity), so it does not match inside a longer word.
 */
function namesObject(text: unknown, object: unknown): boolean {
  if (typeof text !== "string" || typeof object !== "string") return false;
  const needle = normalised(object);
  if (UNSPACED_OBJECT.test(needle)) return [...needle].length >= 2 && holdsAsWords(normalised(text), needle);
  if (needle.length < 3 || needle.split(" ").every((word) => OBJECT_STOP_WORDS.has(word))) return false;
  return holdsAsToken(normalised(text), needle);
}

/**
 * Whether a source turn carries the value of a fact: a fact with one cited source is carried by it, and a fact with
 * several is carried by a source whose own content names the fact's own data `object` as a whole token (see
 * `namesObject`). A multi-source fact without a usable object is carried by none of its sources.
 */
function carriesValue(row: MemorySearchResult, sourceCount: number, source: MemoryRecord): boolean {
  if (sourceCount === 1) return true;
  const fact = field(field(field(row, "record"), "metadata"), "fact");
  return namesObject(field(source, "content"), field(fact, "object"));
}

/**
 * A fact row that must stay a row and credit nothing: closed validity (a string `supersededBy`) or a supersession
 * demotion signal. Own data only.
 */
function unfoldable(row: MemorySearchResult): boolean {
  if (field(field(row, "signals"), "supersessionDemotion") !== undefined) return true;
  return typeof readConversationFactValidity(row.record)?.supersededBy === "string";
}

/**
 * Credit each conversation fact's hit to its source turns. Two-leg RRF: the raw leg is every row that is not a folded
 * fact, in incoming order (position ranks); the fact leg ranks each fact with at least one present same-binding
 * (scope, ownerId, orgId, workspaceId, agentId, sessionId) non-fact source row that carries the fact's value, in
 * incoming order. Every present same-binding cited source of such a fact, carrier or not, shares that fact's rank (a
 * source credited by several facts keeps its best rank). Folded facts are removed
 * and their ids (at most 8) are listed on their first present value-carrying source row as `signals.factSourceFusion.factIds`.
 * A fact row repeated with the same id counts once, at its first occurrence. Equal fused scores keep incoming order.
 * Scores are unchanged; the output ids are a duplicate-free subset of the input ids. With no fact to fold the input is returned as given.
 * A fact whose validity is closed (`supersededBy`), a fact carrying `signals.supersessionDemotion` and a fact named in
 * `options.keep` stay rows and credit nothing. A fact with several cited sources folds only when a present source
 * names the fact's own data `object` as a whole token (in its content; an object shorter than
 * 3 characters or made of stop-words is named by none); when no such source is present it stays a row. Only folded facts
 * with a present same-binding value-carrying source are removed.
 */
export function fuseConversationFactSources(rows: readonly MemorySearchResult[], options: FactSourceFusionOptions = {}): MemorySearchResult[] {
  const k = options.k ?? DEFAULT_RRF_K;
  if (!Number.isFinite(k) || k < 0) throw new RangeError(`Fact-source fusion k must be a finite number >= 0; got ${String(k)}.`);
  const sourcesOf = rows.map((row) => {
    const sources = factSources(row);
    return sources !== undefined && (options.keep?.has(row.record.id) === true || unfoldable(row)) ? [] : sources;
  });
  const sourceRows = new Map<string, MemoryRecord>();
  rows.forEach((row, index) => {
    if (sourcesOf[index] === undefined && !sourceRows.has(row.record.id)) sourceRows.set(row.record.id, row.record);
  });
  const factRank = new Map<string, number>();
  const credited = new Map<string, string[]>();
  const folded = new Set<number>();
  const seenFacts = new Set<string>();
  rows.forEach((row, index) => {
    const cited = (sourcesOf[index] ?? []).filter((id) => {
      const source = sourceRows.get(id);
      return source !== undefined && binding(source) === binding(row.record);
    });
    // The fact folds only when a present source carries its value. Every present cited source of a folded fact
    // is credited, so a turn that completes the thought (a short reply) keeps the credit it had without the value test.
    const carriers = cited.filter((id) => carriesValue(row, (sourcesOf[index] ?? []).length, sourceRows.get(id) as MemoryRecord));
    if (carriers.length === 0) return;
    const present = [...carriers, ...cited.filter((id) => !carriers.includes(id))];
    folded.add(index);
    // A fact row repeated with the same id is one fact: only its first occurrence ranks and is credited.
    if (seenFacts.has(row.record.id)) return;
    seenFacts.add(row.record.id);
    options.onFold?.(row.record.id, present, carriers);
    for (const id of present) if (!factRank.has(id)) factRank.set(id, seenFacts.size);
    const named = credited.get(carriers[0] as string) ?? [];
    if (named.length < MAX_FACT_SOURCES) credited.set(carriers[0] as string, [...named, row.record.id]);
  });
  if (folded.size === 0) return [...rows];
  const seen = new Set<string>();
  const raw = rows.filter((row, index) => {
    if (folded.has(index) || seen.has(row.record.id)) return false;
    seen.add(row.record.id);
    return true;
  });
  return raw
    .map((row, index) => {
      const rank = factRank.get(row.record.id);
      return { row, index, score: 1 / (k + index + 1) + (rank === undefined ? 0 : 1 / (k + rank)) };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ row }) => {
      const factIds = credited.get(row.record.id);
      return factIds === undefined ? row : { ...row, signals: { ...row.signals, factSourceFusion: { factIds } } };
    });
}
