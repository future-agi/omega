/**
 * Atomic statement-level ingestion and monotonic ingest sequence helpers (opt-in, default OFF).
 *
 * Splits structured lists, paragraphs and multi-sentence prose into one verbatim `MemoryRecord`
 * per statement linked back to its source chunk via `metadata.atomic.sourceChunkId` plus exact
 * UTF-16 `[charStart, charEnd)` offsets, without merging near-duplicate conflicting facts.
 * Does not parse numbers in text as versions, timestamps or ordering keys; sequence ordering comes
 * strictly from store-assigned monotonic `metadata.ingestSeq`.
 */
import { createHash } from "node:crypto";
import type { JsonObject, MemoryRecord } from "../types.js";
import { MEMORY_INGEST_SEQ_METADATA_KEY, recordIngestSeq } from "../rank/tie-break.js";

/** Version marker stamped under `metadata.atomic.version` on atomic statement records. */
export const ATOMIC_RECORD_VERSION = "atomic-record/v1" as const;

/** One atomic statement sliced verbatim from a source chunk, with exact UTF-16 offsets. */
export interface AtomicStatementSpan {
  readonly text: string;
  readonly statementIndex: number;
  readonly charStart: number;
  readonly charEnd: number;
}

/** Bounds for {@link splitAtomicStatements}. */
export interface AtomicSplitOptions {
  /** Cap emitted statements per chunk (positive integer). When omitted, every statement is kept. */
  readonly maxStatements?: number;
  /** Minimum trimmed character length for a statement fragment (default 1). */
  readonly minChars?: number;
}

/** Minimal store surface needed by {@link ingestAtomicChunk}. */
export interface AtomicChunkStore {
  put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord>;
}

/** Options for {@link ingestAtomicChunk}. */
export interface AtomicChunkIngestOptions {
  /** Stable identifier of the source chunk. Derived deterministically from content when omitted. */
  readonly sourceChunkId?: string;
  /** Statement-splitting bounds. */
  readonly split?: AtomicSplitOptions;
  /** Optional extra metadata merged alongside `metadata.atomic`. */
  readonly baseMetadata?: JsonObject;
}

/** Result of {@link ingestAtomicChunk}: source chunk identifier and every stored atomic record. */
export interface AtomicChunkIngestResult {
  readonly sourceChunkId: string;
  readonly statementCount: number;
  readonly records: readonly MemoryRecord[];
}

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });

const LISTED_ABBREVIATION =
  /(?:\.\.|\b(?:dr|mr|mrs|ms|mx|prof|rev|gen|lt|sgt|capt|sen|rep|no|sr|jr|st|vs|etc|fig|inc|ltd|dept|approx|pres|supt|brig|insp|sept|corp|univ|assoc|col|gov|adm|maj|cpl|pvt|hon|ave|blvd|rd|bldg|mt|ft))\.$/iu;

const SINGLE_INITIAL_TAIL = /(?:^|[\s(])[A-Z]\.$/u;
const SENTENCE_STARTER_AFTER_INITIAL =
  /^\s*(?:[\d•*-]|(?:The|A|An|In|On|At|He|She|It|They|We|You|This|That|These|Those|There|Here|However|Later|Next|After|Before|Since|While|During|For|By|From|With|When|Where|What|Who|Which|Why|How)\b)/u;
const LOWER_OR_TITLE_CONSONANT_ABBR = /^[A-Z]?[a-z]{1,4}$/u;
const KEY_VALUE_LINE_START = /^[\p{L}\p{N}_ -]{1,32}:\s/u;

/** `part` is the end of a statement: its last 16 characters, more than any pattern here looks at. */
function isAmbiguousBoundary(part: string, next: string): boolean {
  if (LISTED_ABBREVIATION.test(part)) return true;
  // Soft-wrapped prose line joined across a newline: Intl.Segmenter treats "\n" as a boundary,
  // so keep a non-terminated fragment attached when the next line continues in lowercase.
  if (!/[.!?。！？;:]$/u.test(part) && /^\s*\p{Ll}/u.test(next)) return true;
  if (!part.endsWith(".")) return false;
  if (/^\s*\p{Ll}/u.test(next)) return true;
  // Middle initials ("John F. Kennedy") stay attached, while sentence-final labels
  // ("Group A. The next item...") split when followed by a sentence starter or list marker.
  if (SINGLE_INITIAL_TAIL.test(part) && !SENTENCE_STARTER_AFTER_INITIAL.test(next)) return true;
  const word = /([\p{L}\p{N}'’-]+)\.$/u.exec(part)?.[1];
  // Only short lowercase/Title-Case alphabetic-only consonant clusters count as abbreviations;
  // do not treat numbers/years ("2021.") or all-caps acronyms ("IBM.", "BBC.") as abbreviations.
  return word !== undefined && LOWER_OR_TITLE_CONSONANT_ABBR.test(word) && !/[aeiouy]/iu.test(word);
}

function splitLineIntoSentences(line: string, lineStart: number): Array<{ text: string; charStart: number; charEnd: number }> {
  const out: Array<{ text: string; charStart: number; charEnd: number }> = [];
  const trimmedEndLen = line.trimEnd().length;
  let segStart = 0;
  let hasLetter = false;
  let textEnd = 0;
  let nextStart = 0;

  for (const { index, segment } of sentenceSegmenter.segment(line)) {
    const partEnd = index + segment.trimEnd().length;
    hasLetter ||= /\p{L}/u.test(segment);
    if (partEnd > index) textEnd = partEnd;
    nextStart = Math.max(nextStart, partEnd);
    while (nextStart < trimmedEndLen && /\s/u.test(line.charAt(nextStart))) nextStart += 1;
    // A lead-in fragment with no letters (e.g. a bullet, symbol or list marker) is not a
    // standalone statement; keep it attached to the sentence that follows it.
    if (partEnd < trimmedEndLen &&
      (!hasLetter || isAmbiguousBoundary(line.slice(Math.max(segStart, textEnd - 16), textEnd), line.slice(nextStart)))) {
      continue;
    }
    const raw = line.slice(segStart, partEnd);
    const leadingWs = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text.length > 0) {
      out.push({
        text,
        charStart: lineStart + segStart + leadingWs,
        charEnd: lineStart + segStart + leadingWs + text.length
      });
    }
    segStart = index + segment.length;
    hasLetter = false;
  }

  if (segStart < trimmedEndLen) {
    const raw = line.slice(segStart, trimmedEndLen);
    const leadingWs = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text.length > 0) {
      out.push({
        text,
        charStart: lineStart + segStart + leadingWs,
        charEnd: lineStart + segStart + leadingWs + text.length
      });
    }
  }
  return out;
}

/**
 * Deterministically split structured input (newline-separated list items, bulleted lines,
 * paragraphs and multi-sentence prose) into atomic verbatim statements with exact UTF-16 offsets.
 *
 * Pure and model-free. Does not parse numbers from text as versions, timestamps or ordering keys.
 */
export function splitAtomicStatements(text: string, options: AtomicSplitOptions = {}): AtomicStatementSpan[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const minChars = typeof options.minChars === "number" && Number.isSafeInteger(options.minChars) && options.minChars > 0
    ? options.minChars : 1;
  const maxStatements = typeof options.maxStatements === "number" && Number.isSafeInteger(options.maxStatements) && options.maxStatements > 0
    ? options.maxStatements : Number.POSITIVE_INFINITY;

  // Walk physical lines while joining soft-wrapped prose continuations (no terminal punctuation
  // and next line opens with a lowercase letter that is not a key-value label). Blank lines,
  // bullet/list lines, key-value lines and sentence-terminated lines start a new logical block.
  const blocks: Array<{ text: string; start: number }> = [];
  let cursor = 0;
  const rawLines = text.split(/(\r?\n)/);
  let pending: { parts: string[]; lastLine: string; start: number } | undefined;

  const flush = (): void => {
    if (pending !== undefined) {
      blocks.push({ text: pending.parts.join(""), start: pending.start });
    }
    pending = undefined;
  };

  for (let i = 0; i < rawLines.length; i += 2) {
    const line = rawLines[i] ?? "";
    const nl = rawLines[i + 1] ?? "";
    const lineStart = cursor;
    cursor += line.length + nl.length;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      flush();
      continue;
    }
    const softWrap =
      pending !== undefined &&
      !/[.!?。！？;:]\s*$/u.test(pending.lastLine.trimEnd()) &&
      /^\p{Ll}/u.test(trimmed) &&
      !KEY_VALUE_LINE_START.test(trimmed);
    if (softWrap && pending !== undefined) {
      pending.parts.push(rawLines[i - 1] ?? "\n", line);
      pending.lastLine = line;
    } else {
      flush();
      pending = { parts: [line], lastLine: line, start: lineStart };
    }
  }
  flush();

  const spans: AtomicStatementSpan[] = [];
  for (const block of blocks) {
    for (const sentence of splitLineIntoSentences(block.text, block.start)) {
      if (sentence.text.length < minChars) continue;
      spans.push({
        text: sentence.text,
        statementIndex: spans.length,
        charStart: sentence.charStart,
        charEnd: sentence.charEnd
      });
      if (spans.length >= maxStatements) return spans;
    }
  }
  return spans;
}

function defaultSourceChunkId(content: string): string {
  return `chunk_${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * Split a single chunk payload into atomic statement records and persist every statement to `store`
 * in document order without merging near-duplicate conflicting facts. Each emitted record retains
 * all tenant bindings and links to `sourceChunkId` under `metadata.atomic`.
 */
export async function ingestAtomicChunk(
  store: AtomicChunkStore,
  input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
  options: AtomicChunkIngestOptions = {}
): Promise<AtomicChunkIngestResult> {
  const sourceChunkId =
    typeof options.sourceChunkId === "string" && options.sourceChunkId.trim().length > 0
      ? options.sourceChunkId.trim()
      : defaultSourceChunkId(input.content);
  const spans = splitAtomicStatements(input.content, options.split);
  const records: MemoryRecord[] = [];
  const statementCount = spans.length;
  for (const span of spans) {
    const metadata: JsonObject = {
      ...(options.baseMetadata ?? {}),
      ...(input.metadata ?? {}),
      atomic: {
        version: ATOMIC_RECORD_VERSION,
        sourceChunkId,
        statementIndex: span.statementIndex,
        statementCount,
        charStart: span.charStart,
        charEnd: span.charEnd
      }
    };
    const saved = await store.put({
      ...input,
      content: span.text,
      tags: [...input.tags],
      metadata
    });
    records.push(saved);
  }
  return { sourceChunkId, statementCount, records };
}

/**
 * Attach a monotonic 1-based `metadata.ingestSeq` to a newly stored record without mutating the
 * input. Preserves an existing valid positive safe integer `ingestSeq` if already present.
 */
export function withIngestSeq(record: MemoryRecord, seq: number): MemoryRecord {
  if (!Number.isSafeInteger(seq) || seq <= 0) return record;
  if (recordIngestSeq(record) !== undefined) return record;
  return {
    ...record,
    metadata: {
      ...(record.metadata ?? {}),
      [MEMORY_INGEST_SEQ_METADATA_KEY]: seq
    }
  };
}

/** Highest valid `metadata.ingestSeq` across `records`, or `0` when none carry one. */
export function maxRecordIngestSeq(records: Iterable<Pick<MemoryRecord, "metadata">>): number {
  let max = 0;
  for (const record of records) {
    const seq = recordIngestSeq(record);
    if (seq !== undefined && seq > max) max = seq;
  }
  return max;
}
