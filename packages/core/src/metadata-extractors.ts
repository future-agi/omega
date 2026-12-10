import { extractJsonFromReply } from "./json-reply.js";
import { ownField, ownJsonCopy, setOwn } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import { validateAgainstSchema } from "./tool-contract.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelUsage } from "./types.js";
import type { Doc } from "./vector-store.js";

/**
 * The fixed prompt of each built-in extractor. `{context}` is replaced by the excerpt (for a title, the
 * first chunks of the source joined by a `---` line), `{count}` by the requested number of items and
 * `{schema}` by the JSON Schema. Each prompt is sent as one user message.
 */
export const METADATA_EXTRACTOR_PROMPTS = Object.freeze({
  title: "Give a short title for the document these excerpts come from. Reply with the title only, on one line.\n\nExcerpts:\n{context}",
  summary: "Summarize the key topics and entities of the section below in a few sentences. Reply with the summary only.\n\nSection:\n{context}",
  questions: "List {count} questions that the excerpt below can answer and that are unlikely to be answered elsewhere. " +
    "Reply with one question per line, without numbering.\n\nExcerpt:\n{context}",
  keywords: "List {count} unique keywords for the excerpt below. Reply with the keywords only, separated by commas.\n\nExcerpt:\n{context}",
  schema: "Extract the fields described by this JSON Schema from the excerpt below. Reply with one JSON object only, without markdown. " +
    "Leave out a field the excerpt does not give.\n\nSchema:\n{schema}\n\nExcerpt:\n{context}"
});

/** Which built-in extractor a {@link MetadataExtractor} is. */
export type MetadataExtractorKind = "title" | "summary" | "questions" | "keywords" | "schema";

/**
 * An extractor made by one of the factories ({@link titleExtractor}, {@link summaryExtractor},
 * {@link questionsAnsweredExtractor}, {@link keywordExtractor}, {@link schemaExtractor}). Its settings are
 * captured when it is made; {@link extractMetadata} refuses an object a factory did not return.
 */
export interface MetadataExtractor {
  /** The extractor kind, also used in failures. */
  readonly kind: MetadataExtractorKind;
  /** The metadata keys it writes, in order. */
  readonly keys: readonly string[];
}

/** Options for {@link titleExtractor}. All fields must be own data properties. */
export interface TitleExtractorOptions {
  /** Leading chunks of each source shown to the model, an integer in 1..20. Defaults to 5. */
  nodes?: number;
  /** Metadata field whose string value groups chunks into one source document. Defaults to `"source"`. */
  sourceKey?: string;
  /** Metadata key written. Defaults to `"document_title"`. */
  key?: string;
  /** Maximum title length in UTF-16 code units, a positive safe integer. Defaults to 200. */
  maxLength?: number;
}

/** Options for {@link summaryExtractor}. All fields must be own data properties. */
export interface SummaryExtractorOptions {
  /** Also write the previous and next chunk's summaries (`prev_section_summary`, `next_section_summary`). Defaults to false. */
  prevNext?: boolean;
  /** Metadata field that must match for two adjacent chunks to be neighbours. Defaults to `"source"`. */
  sourceKey?: string;
  /** Metadata key of the summary; the neighbour keys are fixed. Defaults to `"section_summary"`. */
  key?: string;
  /** Maximum summary length in UTF-16 code units, a positive safe integer. Defaults to 2000. */
  maxLength?: number;
}

/** Options for {@link questionsAnsweredExtractor}. All fields must be own data properties. */
export interface QuestionsAnsweredExtractorOptions {
  /** Questions to keep, an integer in 1..10. Defaults to 3. */
  questions?: number;
  /** Metadata key written. Defaults to `"questions_this_excerpt_can_answer"`. */
  key?: string;
  /** Maximum length of each question, a positive safe integer. Defaults to 300. */
  maxLength?: number;
}

/** Options for {@link keywordExtractor}. All fields must be own data properties. */
export interface KeywordExtractorOptions {
  /** Keywords to keep, an integer in 1..20. Defaults to 5. */
  keywords?: number;
  /** Metadata key written. Defaults to `"excerpt_keywords"`. */
  key?: string;
  /** Maximum length of each keyword, a positive safe integer. Defaults to 64. */
  maxLength?: number;
}

/** Options for {@link schemaExtractor}. All fields must be own data properties. */
export interface SchemaExtractorOptions {
  /**
   * A JSON Schema with `type: "object"` and `properties` of flat fields: each property's `type` is
   * `string`, `number`, `integer` or `boolean`, or `array` with `items` of one of those. Other keywords
   * (`enum`, `required`, bounds, `pattern`) are enforced by the core JSON Schema validator.
   */
  schema: JsonObject;
  /** Store the validated object under this one key instead of merging its fields into the metadata. */
  key?: string;
  /** Maximum length of each string value (and string array item), a positive safe integer. Defaults to 1000. Arrays keep their first 100 items. */
  maxLength?: number;
}

/**
 * Why one extraction failed: the provider threw or returned malformed content (`model_failed`), the reply
 * held nothing usable (`empty_output`), the reply did not parse or validate against the schema
 * (`invalid_output`), or the `maxCalls` budget was spent before the call (`max_calls`).
 */
export type MetadataExtractionErrorCode = "model_failed" | "empty_output" | "invalid_output" | "max_calls";

/** One document an extractor could not enrich; its fields are left out of that document. */
export interface MetadataExtractionFailure {
  /** Index of the document in the input array. */
  index: number;
  /** The extractor that failed. */
  extractor: MetadataExtractorKind;
  /** Why it failed. */
  code: MetadataExtractionErrorCode;
}

/**
 * A failure raised by {@link extractMetadata} with `failFast`. The message and fields never contain document
 * text, prompts or model output, and the provider's error is not attached as `cause`.
 */
export class MetadataExtractionError extends Error {
  /** The failure class. */
  readonly code: MetadataExtractionErrorCode;
  /** The extractor that failed. */
  readonly extractor: MetadataExtractorKind;
  /** Index of the first document the failed extraction targeted. */
  readonly index: number;
  /** Model calls started before the batch stopped. */
  readonly calls: number;

  /** Create a payload-free error; only the fixed code, extractor, index and call count are recorded. */
  constructor(code: MetadataExtractionErrorCode, extractor: MetadataExtractorKind, index: number, calls: number) {
    super(`metadata extraction: the ${extractor} extractor failed (${code}) for document ${index}`);
    this.name = "MetadataExtractionError";
    this.code = code;
    this.extractor = extractor;
    this.index = index;
    this.calls = calls;
  }
}

/** Options for {@link extractMetadata}. All fields must be own data properties. */
export interface ExtractMetadataOptions {
  /** Model provider that answers every extractor prompt. */
  model: ModelProvider;
  /** Model id sent with each request; defaults to the provider's id. */
  modelId?: string;
  /** Extractors to run, in order; no two may write the same key. */
  extractors: readonly MetadataExtractor[];
  /** Maximum model calls in flight, an integer in 1..8. Defaults to 2. */
  concurrency?: number;
  /** Maximum model calls for the whole batch, a positive safe integer. Extractions past it fail with `max_calls`. */
  maxCalls?: number;
  /** Replace metadata keys the documents already hold. Defaults to false: present keys are kept and not asked for. */
  overwrite?: boolean;
  /** Reject with a {@link MetadataExtractionError} on the first failure instead of recording it. Defaults to false. */
  failFast?: boolean;
  /** Cancels the batch: no model call starts after it aborts, and the call rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** What {@link extractMetadata} produced. */
export interface ExtractMetadataResult {
  /** Copies of the input documents, in input order, with the extracted metadata merged in. */
  docs: Doc[];
  /** Model calls made. */
  calls: number;
  /** Token usage summed over the calls; a field is present only when some call reported it. */
  usage: ModelUsage;
  /** Extractions that failed, ordered by extractor then document index. */
  failures: MetadataExtractionFailure[];
}

type Values = Record<string, unknown>;
type Parsed = { ok: true; values: Values } | { ok: false; code: MetadataExtractionErrorCode };

interface Config {
  kind: MetadataExtractorKind;
  keys: string[];
  /** Keys the model call produces; a call is needed when one of them is missing on a target. */
  callKeys: string[];
  /** Documents per call: a source group for titles, one document otherwise. */
  group(docs: readonly Doc[]): number[][];
  prompt(docs: readonly Doc[], group: number[]): string;
  parse(reply: string): Parsed;
  /** Writes derived keys after every call settled (summary neighbours); `docs` is the untouched input snapshot. */
  finish?(docs: readonly Doc[], outputs: Map<number, Values>, write: (index: number, key: string, value: unknown) => void): void;
}

const configs = new WeakMap<object, Config>();
const USAGE_FIELDS = ["inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadInputTokens", "cacheWriteInputTokens"] as const;
const SCALARS = new Set(["string", "number", "integer", "boolean"]);
/** Items kept from a schema array field. */
const MAX_SCHEMA_ITEMS = 100;

function invalid(label: string): never {
  throw new TypeError(`metadata extractors: invalid ${label}`);
}

// Configuration is data: read own data properties only, never accessors or inherited fields.
function own(value: unknown, key: string, label: string): unknown {
  if (value === null || typeof value !== "object") invalid(label);
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${label}.${key} (accessor)`);
  return descriptor.value;
}

function options(value: unknown, label: string): object {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(label);
  return value;
}

function integer(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(`${label} (expected an integer in ${min}..${max})`);
  return value;
}

function name(value: unknown, fallback: string, label: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0) invalid(`${label} (expected a nonempty string)`);
  if (value === "__proto__") invalid(`${label} (reserved name)`);
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") invalid(label);
  return value;
}

function items(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${label} (expected an array)`);
  return Array.from({ length: value.length }, (_, index) => {
    if (!Object.hasOwn(value, index)) invalid(`${label} (sparse array)`);
    return own(value, String(index), label);
  });
}

/** Cut to `max` UTF-16 code units without leaving half of a surrogate pair. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function fill(template: string, fields: Record<string, string>): string {
  // A function replacement keeps `$&`-style sequences in document text literal.
  return template.replace(/\{(context|count|schema)\}/g, (match, field: string) => fields[field] ?? match);
}

function register(config: Config): MetadataExtractor {
  const extractor = Object.freeze({ kind: config.kind, keys: Object.freeze([...config.keys]) });
  configs.set(extractor, config);
  return extractor;
}

const single = (docs: readonly Doc[]): number[][] => docs.map((_, index) => [index]);
const firstLine = (reply: string): string => reply.split(/\r?\n/).map(line => line.trim()).find(line => line !== "") ?? "";
const LEADING_NOISE = new Set(["\"", "'", "“", "”", "‘", "’", "`", "*", "#"]);
const TRAILING_NOISE = new Set(["\"", "'", "“", "”", "‘", "’", "`", "*"]);
const isNoise = (set: ReadonlySet<string>, char: string): boolean => set.has(char) || char.trim() === "";

/** Strip surrounding quotes, markdown emphasis or heading marks and whitespace in one linear pass from each end. */
function unquote(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isNoise(LEADING_NOISE, text[start]!)) start++;
  while (end > start && isNoise(TRAILING_NOISE, text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Room a raw list item keeps, beyond four times maxLength, for numbering, bullets, quotes and whitespace. */
const LIST_ITEM_SLACK = 64;

/**
 * The items of a list reply. Each raw item is first cut to `4 × maxLength + 64` characters, a generous
 * bound that keeps its cleanup bounded, whatever the reply's length. It then loses its numbering or
 * bullet and its surrounding quotes, emphasis and whitespace, and only then is capped to `maxLength`, so
 * markers and quotes never use up the item's budget. Marks a cut leaves at the item's end are stripped again.
 */
function list(reply: string, separator: RegExp, count: number, max: number): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const bound = 4 * max + LIST_ITEM_SLACK;
  for (const raw of reply.split(separator)) {
    const item = unquote(cap(unquote(cap(raw, bound).trim().replace(/^(?:\d+[.)]|[-*•])(?:\s+|$)/, "")), max)).trim();
    if (item === "" || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    result.push(item);
    if (result.length === count) break;
  }
  return result;
}

function sourceOf(doc: Doc, sourceKey: string): unknown {
  return Object.hasOwn(doc.metadata, sourceKey) ? doc.metadata[sourceKey] : undefined;
}

/**
 * A document-level title, written to every chunk of the same source (default key `document_title`).
 * Chunks are grouped by the string value of `metadata[sourceKey]` (default `source`); a chunk without
 * one is its own group. One model call per group sees the group's first `nodes` chunks, in input order,
 * with the {@link METADATA_EXTRACTOR_PROMPTS} `title` prompt; the first nonempty reply line is the title.
 */
export function titleExtractor(input?: TitleExtractorOptions): MetadataExtractor {
  const opts = options(input, "titleExtractor options");
  const nodes = integer(own(opts, "nodes", "titleExtractor options"), 5, 1, 20, "nodes");
  const sourceKey = name(own(opts, "sourceKey", "titleExtractor options"), "source", "sourceKey");
  const key = name(own(opts, "key", "titleExtractor options"), "document_title", "key");
  const max = integer(own(opts, "maxLength", "titleExtractor options"), 200, 1, Number.MAX_SAFE_INTEGER, "maxLength");
  return register({
    kind: "title", keys: [key], callKeys: [key],
    group(docs) {
      const groups = new Map<string, number[]>();
      const result: number[][] = [];
      docs.forEach((doc, index) => {
        const source = sourceOf(doc, sourceKey);
        if (typeof source !== "string") { result.push([index]); return; }
        let group = groups.get(source);
        if (group === undefined) { group = []; groups.set(source, group); result.push(group); }
        group.push(index);
      });
      return result;
    },
    prompt: (docs, group) => fill(METADATA_EXTRACTOR_PROMPTS.title, {
      context: group.slice(0, nodes).map(index => docs[index]!.pageContent).join("\n\n---\n\n")
    }),
    parse(reply) {
      // Strip marks before the cap so they do not use up maxLength, and again for any mark the cut leaves.
      const title = unquote(cap(unquote(firstLine(reply)), max)).trim();
      return title === "" ? { ok: false, code: "empty_output" } : { ok: true, values: { [key]: title } };
    }
  });
}

/**
 * A summary of each chunk (default key `section_summary`), one model call per chunk with the
 * {@link METADATA_EXTRACTOR_PROMPTS} `summary` prompt. With `prevNext`, each chunk also gets
 * `prev_section_summary` and `next_section_summary`: the summaries of the adjacent chunks in input order
 * whose `metadata[sourceKey]` is equal (both absent counts as equal). A neighbour's existing summary is
 * reused without a call; a neighbour whose summary failed leaves the key out.
 */
export function summaryExtractor(input?: SummaryExtractorOptions): MetadataExtractor {
  const opts = options(input, "summaryExtractor options");
  const prevNext = bool(own(opts, "prevNext", "summaryExtractor options"), "prevNext");
  const sourceKey = name(own(opts, "sourceKey", "summaryExtractor options"), "source", "sourceKey");
  const key = name(own(opts, "key", "summaryExtractor options"), "section_summary", "key");
  const max = integer(own(opts, "maxLength", "summaryExtractor options"), 2000, 1, Number.MAX_SAFE_INTEGER, "maxLength");
  const neighbourKeys = ["prev_section_summary", "next_section_summary"];
  if (prevNext && neighbourKeys.includes(key)) invalid("key (collides with a neighbour summary key)");
  return register({
    kind: "summary", keys: prevNext ? [key, ...neighbourKeys] : [key], callKeys: [key],
    group: single,
    prompt: (docs, [index]) => fill(METADATA_EXTRACTOR_PROMPTS.summary, { context: docs[index!]!.pageContent }),
    parse(reply) {
      const summary = cap(reply.trim(), max).trim();
      return summary === "" ? { ok: false, code: "empty_output" } : { ok: true, values: { [key]: summary } };
    },
    ...(prevNext ? {
      finish(docs: readonly Doc[], outputs: Map<number, Values>, write: (index: number, key: string, value: unknown) => void) {
        const summaryOf = (index: number): unknown => {
          const output = outputs.get(index);
          if (output !== undefined) return output[key];
          const metadata = docs[index]!.metadata;
          const existing = Object.hasOwn(metadata, key) ? metadata[key] : undefined;
          return typeof existing === "string" ? existing : undefined;
        };
        const same = (a: number, b: number): boolean => Object.is(sourceOf(docs[a]!, sourceKey), sourceOf(docs[b]!, sourceKey));
        for (let index = 0; index < docs.length; index++) {
          // A chunk without its own summary (its extraction failed) gets none of this extractor's keys.
          if (summaryOf(index) === undefined) continue;
          if (index > 0 && same(index - 1, index)) {
            const previous = summaryOf(index - 1);
            if (previous !== undefined) write(index, "prev_section_summary", previous);
          }
          if (index + 1 < docs.length && same(index, index + 1)) {
            const next = summaryOf(index + 1);
            if (next !== undefined) write(index, "next_section_summary", next);
          }
        }
      }
    } : {})
  });
}

/**
 * Questions each chunk can answer (default key `questions_this_excerpt_can_answer`, an array of strings),
 * one model call per chunk with the {@link METADATA_EXTRACTOR_PROMPTS} `questions` prompt. Reply lines
 * lose numbering and bullets, repeats are dropped ignoring case, and at most `questions` are kept.
 */
export function questionsAnsweredExtractor(input?: QuestionsAnsweredExtractorOptions): MetadataExtractor {
  const opts = options(input, "questionsAnsweredExtractor options");
  const count = integer(own(opts, "questions", "questionsAnsweredExtractor options"), 3, 1, 10, "questions");
  const key = name(own(opts, "key", "questionsAnsweredExtractor options"), "questions_this_excerpt_can_answer", "key");
  const max = integer(own(opts, "maxLength", "questionsAnsweredExtractor options"), 300, 1, Number.MAX_SAFE_INTEGER, "maxLength");
  return register({
    kind: "questions", keys: [key], callKeys: [key],
    group: single,
    prompt: (docs, [index]) => fill(METADATA_EXTRACTOR_PROMPTS.questions, { context: docs[index!]!.pageContent, count: String(count) }),
    parse(reply) {
      const questions = list(reply, /\r?\n/, count, max);
      return questions.length === 0 ? { ok: false, code: "empty_output" } : { ok: true, values: { [key]: questions } };
    }
  });
}

/**
 * Keywords for each chunk (default key `excerpt_keywords`, an array of strings), one model call per chunk
 * with the {@link METADATA_EXTRACTOR_PROMPTS} `keywords` prompt. The reply is split on commas and lines,
 * repeats are dropped ignoring case, and at most `keywords` are kept.
 */
export function keywordExtractor(input?: KeywordExtractorOptions): MetadataExtractor {
  const opts = options(input, "keywordExtractor options");
  const count = integer(own(opts, "keywords", "keywordExtractor options"), 5, 1, 20, "keywords");
  const key = name(own(opts, "key", "keywordExtractor options"), "excerpt_keywords", "key");
  const max = integer(own(opts, "maxLength", "keywordExtractor options"), 64, 1, Number.MAX_SAFE_INTEGER, "maxLength");
  return register({
    kind: "keywords", keys: [key], callKeys: [key],
    group: single,
    prompt: (docs, [index]) => fill(METADATA_EXTRACTOR_PROMPTS.keywords, { context: docs[index!]!.pageContent, count: String(count) }),
    parse(reply) {
      const keywords = list(reply, /[,\r\n]/, count, max);
      return keywords.length === 0 ? { ok: false, code: "empty_output" } : { ok: true, values: { [key]: keywords } };
    }
  });
}

function flatSchema(value: unknown): { schema: JsonObject; properties: string[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("schema (expected an object)");
  const schema = JSON.parse(JSON.stringify(ownJsonCopy(value))) as unknown;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) invalid("schema");
  if (own(schema, "type", "schema") !== "object") invalid("schema (expected type \"object\")");
  const properties = own(schema, "properties", "schema");
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) invalid("schema.properties");
  const names = Object.keys(properties);
  if (names.length === 0) invalid("schema.properties (expected at least one field)");
  for (const field of names) {
    if (field === "__proto__") invalid("schema.properties (reserved name)");
    const property = own(properties, field, "schema.properties");
    const type = own(property, "type", `schema.properties.${field}`);
    if (typeof type === "string" && SCALARS.has(type)) continue;
    if (type === "array" && SCALARS.has(own(own(property, "items", `schema.properties.${field}`), "type", `schema.properties.${field}.items`) as string)) continue;
    invalid(`schema.properties.${field} (expected a flat field)`);
  }
  return { schema: schema as JsonObject, properties: names };
}

/**
 * Custom fields described by a flat JSON Schema (see {@link SchemaExtractorOptions.schema}), one model
 * call per chunk with the {@link METADATA_EXTRACTOR_PROMPTS} `schema` prompt. The first JSON object in the
 * reply is read; fields the schema does not declare are dropped, string values are capped at `maxLength`,
 * array fields keep their first 100 items,
 * and the result is validated with the core JSON Schema validator. A reply that does not parse or validate
 * is recorded as an `invalid_output` failure and none of its fields are written. Without `key` each field
 * is merged into the metadata under its own name; with `key` the object is stored under that key.
 */
export function schemaExtractor(input: SchemaExtractorOptions): MetadataExtractor {
  const opts = options(input, "schemaExtractor options");
  const { schema, properties } = flatSchema(own(opts, "schema", "schemaExtractor options"));
  const keyOption = own(opts, "key", "schemaExtractor options");
  const key = keyOption === undefined ? undefined : name(keyOption, "", "key");
  const max = integer(own(opts, "maxLength", "schemaExtractor options"), 1000, 1, Number.MAX_SAFE_INTEGER, "maxLength");
  const keys = key === undefined ? properties : [key];
  const schemaText = JSON.stringify(schema);
  const capValue = (value: unknown): unknown => typeof value === "string" ? cap(value, max)
    : Array.isArray(value) ? value.slice(0, MAX_SCHEMA_ITEMS).map(item => typeof item === "string" ? cap(item, max) : item) : value;
  return register({
    kind: "schema", keys, callKeys: keys,
    group: single,
    prompt: (docs, [index]) => fill(METADATA_EXTRACTOR_PROMPTS.schema, { context: docs[index!]!.pageContent, schema: schemaText }),
    parse(reply) {
      // Pick the first JSON object, so a bracketed citation such as "[1]" before it is skipped.
      const extracted = extractJsonFromReply(reply, { accept: candidate => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate) });
      if (!extracted.ok) return { ok: false, code: "invalid_output" };
      const value = extracted.value;
      if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, code: "invalid_output" };
      const picked: Values = {};
      for (const field of properties) {
        if (Object.hasOwn(value, field)) setOwn(picked, field, capValue(value[field]));
      }
      if (!validateAgainstSchema(picked, schema).valid) return { ok: false, code: "invalid_output" };
      return { ok: true, values: key === undefined ? picked : { [key]: picked } };
    }
  });
}

function replyText(response: unknown): string {
  const content = own(response, "content", "provider response");
  if (typeof content === "string") return content;
  return items(content, "provider response content").map(part => {
    if (own(part, "type", "provider content part") !== "text") return "";
    const value = own(part, "text", "provider content part");
    if (typeof value !== "string") invalid("provider content part text");
    return value;
  }).join("");
}

function addUsage(total: Record<string, number>, response: unknown): void {
  let usage: unknown;
  try { usage = own(response, "usage", "provider response"); } catch { return; }
  if (usage === null || typeof usage !== "object") return;
  for (const field of USAGE_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(usage, field);
    const value: unknown = descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) total[field] = (total[field] ?? 0) + value;
  }
}

function copyDocs(value: unknown): Doc[] {
  return items(value, "docs").map((item, index) => {
    const label = `docs[${index}]`;
    const pageContent = own(item, "pageContent", label);
    if (typeof pageContent !== "string") invalid(`${label}.pageContent`);
    const id = own(item, "id", label);
    if (id !== undefined && typeof id !== "string") invalid(`${label}.id`);
    const metadata = own(item, "metadata", label);
    if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) invalid(`${label}.metadata`);
    let copy: Record<string, unknown>;
    try {
      copy = structuredClone(metadata) as Record<string, unknown>;
    } catch {
      invalid(`${label}.metadata (not structured-cloneable)`);
    }
    return { ...(id === undefined ? {} : { id }), pageContent, metadata: copy };
  });
}

/** One model call: the documents its prompt reads (`group`) and those that receive the result (`targets`). */
interface Job { config: Config; group: number[]; targets: number[] }

/**
 * Enrich documents with model-extracted metadata before indexing. Returns copies of the documents, in
 * input order, with each extractor's keys merged into `metadata`; the input documents are not mutated, and
 * the copies index unchanged with `indexDocuments` or `VectorStore.addDocuments`.
 *
 * Model calls run up to `concurrency` at a time, in extractor then document order, each a single
 * tool-free user message. A key a document already holds is kept, and no call is made for it, unless
 * `overwrite` is true. A failed extraction is recorded in `failures` and its keys are left out of that
 * document; with `failFast` the batch stops and rejects with a {@link MetadataExtractionError} instead.
 * After `maxCalls` calls the remaining extractions fail with `max_calls`. Cancellation rejects with the
 * signal's reason and starts no further calls. Invalid options, documents or extractors reject with a
 * `TypeError`.
 *
 * @example
 * ```ts
 * const { docs, failures } = await extractMetadata(chunks, {
 *   model: provider,
 *   extractors: [titleExtractor(), keywordExtractor({ keywords: 5 })]
 * });
 * await indexDocuments(docs, recordManager, vectorStore);
 * ```
 */
export async function extractMetadata(docs: readonly Doc[], input: ExtractMetadataOptions): Promise<ExtractMetadataResult> {
  const opts = options(input, "options");
  const signal = own(opts, "signal", "options");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal");
  signal?.throwIfAborted();
  const provider = own(opts, "model", "options");
  if (provider === null || typeof provider !== "object") invalid("model");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") invalid("model.generate");
  const modelOption = own(opts, "modelId", "options");
  const model = name(modelOption === undefined ? ownField(provider, "id") : modelOption, "", "modelId");
  const concurrency = integer(own(opts, "concurrency", "options"), 2, 1, 8, "concurrency");
  const maxCalls = integer(own(opts, "maxCalls", "options"), Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER, "maxCalls");
  const overwrite = bool(own(opts, "overwrite", "options"), "overwrite");
  const failFast = bool(own(opts, "failFast", "options"), "failFast");
  const extractors = items(own(opts, "extractors", "options"), "extractors").map(extractor => {
    const config = extractor !== null && typeof extractor === "object" ? configs.get(extractor) : undefined;
    if (config === undefined) invalid("extractor (make one with a metadata extractor factory)");
    return config;
  });
  const written = new Set<string>();
  for (const config of extractors) {
    for (const key of config.keys) {
      if (written.has(key)) invalid(`extractors (two write the key "${key}")`);
      written.add(key);
    }
  }
  const output = copyDocs(docs);
  // Prompts, groups and presence checks read the untouched snapshot; results land on `output` at the end.
  const snapshot: readonly Doc[] = output.map(doc => ({ ...doc, metadata: { ...doc.metadata } }));
  const has = (index: number, key: string): boolean => Object.hasOwn(snapshot[index]!.metadata, key);
  const jobs: Job[] = [];
  for (const config of extractors) {
    for (const group of config.group(snapshot)) {
      const targets = overwrite ? group : group.filter(index => config.callKeys.some(key => !has(index, key)));
      if (targets.length > 0) jobs.push({ config, group, targets });
    }
  }

  const internal = new AbortController();
  const stop = signal === undefined ? internal.signal : AbortSignal.any([signal, internal.signal]);
  const results = new Map<Config, Map<number, Values>>(extractors.map(config => [config, new Map()]));
  const failures: { order: number; failure: MetadataExtractionFailure }[] = [];
  const usage: Record<string, number> = {};
  let calls = 0;
  let next = 0;
  let fatal: MetadataExtractionError | undefined;

  const fail = (job: Job, code: MetadataExtractionErrorCode): void => {
    if (failFast) {
      fatal ??= new MetadataExtractionError(code, job.config.kind, job.targets[0]!, calls);
      internal.abort(fatal);
      return;
    }
    const order = extractors.indexOf(job.config);
    for (const index of job.targets) failures.push({ order, failure: { index, extractor: job.config.kind, code } });
  };

  const run = async (job: Job): Promise<void> => {
    if (stop.aborted) return;
    if (calls >= maxCalls) { fail(job, "max_calls"); return; }
    calls += 1;
    const request: ModelRequest = {
      agent: { id: "omega-metadata-extractor", name: "Metadata extractor", instructions: "", model },
      messages: [{ role: "user", content: job.config.prompt(snapshot, job.group) }],
      tools: [],
      modalities: ["text"],
      signal: stop
    };
    let reply: string;
    try {
      // Dispatch synchronously, right after the abort check; the executor turns a synchronous throw into a rejection.
      const work = new Promise<unknown>(resolve => { resolve(Reflect.apply(generate, provider, [request])); });
      const response = await promiseWithAbort(work, stop, () => new Error("Metadata extraction aborted"));
      if (stop.aborted) return;
      addUsage(usage, response);
      reply = replyText(response);
    } catch {
      if (stop.aborted) return;
      fail(job, "model_failed");
      return;
    }
    const parsed = job.config.parse(reply);
    if (!parsed.ok) { fail(job, parsed.code); return; }
    const store = results.get(job.config)!;
    for (const index of job.targets) store.set(index, parsed.values);
  };

  const worker = async (): Promise<void> => {
    while (!stop.aborted && next < jobs.length) await run(jobs[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  signal?.throwIfAborted();
  if (fatal !== undefined) throw fatal;

  for (const config of extractors) {
    const outputs = results.get(config)!;
    const write = (index: number, key: string, value: unknown): void => {
      if (!overwrite && has(index, key)) return;
      setOwn(output[index]!.metadata, key, structuredClone(value));
    };
    for (const [index, values] of outputs) {
      for (const key of Object.keys(values)) write(index, key, values[key]);
    }
    config.finish?.(snapshot, outputs, write);
  }
  failures.sort((a, b) => a.order - b.order || a.failure.index - b.failure.index);
  return { docs: output, calls, usage: usage as ModelUsage, failures: failures.map(entry => entry.failure) };
}
