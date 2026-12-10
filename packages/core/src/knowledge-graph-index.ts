/**
 * An LLM knowledge-graph index: a model extracts (subject, relation, object) triplets from documents into a
 * graph store, and a query is answered by asking the model for the entities it mentions and returning the
 * graph paths around them. It is the document-indexing counterpart of `createGraphQuestionAnswerer`, which
 * only reads a graph that already exists.
 *
 * The model-call shape follows `metadata-extractors.ts` and the graph client follows
 * `graph-question-answering.ts`; `boundedInteger`, the per-call timeout and the payload-free error shape are
 * copies of that file's private helpers, because it does not export them.
 */
import { sha256Hex } from "./canonical-json.js";
import type { GraphDialect, GraphQueryClient } from "./graph-question-answering.js";
import { extractJsonFromReply } from "./json-reply.js";
import { ownField } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { JsonObject, JsonValue, ModelProvider, ModelRequest, ToolDefinition } from "./types.js";
import type { Doc, VectorStore } from "./vector-store.js";

/** A graph node: a name and the label that types it. Identity is the case-folded label plus the case-folded name. */
export interface KnowledgeGraphEntity {
  /** The entity name as first seen, 1 to 200 characters. */
  readonly name: string;
  /** The node label, such as `ENTITY` or `Person`. The default extractor labels every entity `ENTITY`. */
  readonly label: string;
}

/** One extracted fact: `subject -[relation]-> object`, tied to the chunk it came from. */
export interface KnowledgeGraphTriplet {
  /** The entity the relation starts at. */
  readonly subject: KnowledgeGraphEntity;
  /** The relation, 1 to 64 characters of `A-Z 0-9 _`: upper-cased, each run of other characters turned into one underscore. */
  readonly relation: string;
  /** The entity the relation ends at. */
  readonly object: KnowledgeGraphEntity;
  /** The chunk's `Doc.id`, or the sha256 of its text when it has none. */
  readonly sourceId: string;
}

/** One stored edge with every chunk that stated it. */
export interface KnowledgeGraphEdge {
  /** The edge's start node. */
  readonly subject: KnowledgeGraphEntity;
  /** The relation type. */
  readonly relation: string;
  /** The edge's end node. */
  readonly object: KnowledgeGraphEntity;
  /** The chunks that stated this edge. */
  readonly sourceIds: readonly string[];
}

/** A walk from a matched entity: one to `depth` edges, each sharing a node with the one before it. */
export interface KnowledgeGraphPath {
  /** The edges in walk order. Edges are reported as stored, so a walk may follow one against its direction. */
  readonly edges: readonly KnowledgeGraphEdge[];
}

/** Why a knowledge-graph call failed. */
export type KnowledgeGraphErrorCode = "invalid_option" | "model_failed" | "invalid_output" | "max_calls" | "store_failed" | "too_large" | "aborted" | "retriever_failed";

/** Which step of the index failed. `"vector"` is the entity vector store: writing entities on insert, searching them on retrieve. */
export type KnowledgeGraphStage = "extract" | "retrieve" | "store" | "vector";

/**
 * A payload-free failure. It holds a code, the stage, the chunk index and counts only: never the model's
 * output, document text, entity names, the query or a Cypher parameter.
 */
export class KnowledgeGraphError extends Error {
  /** What went wrong. */
  readonly code: KnowledgeGraphErrorCode;
  /** The step that failed, when the failure belongs to one. */
  readonly stage?: KnowledgeGraphStage;
  /** The index of the chunk being extracted, when the failure belongs to one. */
  readonly index?: number;
  /** Model calls made by the failed operation. */
  readonly calls?: number;

  /** Build an error from a code and a fixed reason; only the given details are recorded. */
  constructor(code: KnowledgeGraphErrorCode, reason: string, details: { stage?: KnowledgeGraphStage; index?: number; calls?: number } = {}) {
    super(`knowledge graph: ${code}: ${reason}`);
    this.name = "KnowledgeGraphError";
    this.code = code;
    if (details.stage !== undefined) this.stage = details.stage;
    if (details.index !== undefined) this.index = details.index;
    if (details.calls !== undefined) this.calls = details.calls;
  }
}

/** The label the free-form extractor gives every entity. */
const DEFAULT_LABEL = "ENTITY";
/** Model output longer than this is refused before it is parsed. */
const MAX_REPLY_CHARS = 64_000;
/** The longest chunk accepted by {@link KnowledgeGraphIndex.insert}. */
const MAX_CHUNK_CHARS = 100_000;
/** The most chunks one {@link KnowledgeGraphIndex.insert} call accepts. */
const MAX_CHUNKS = 10_000;
/** The longest query accepted by {@link KnowledgeGraphIndex.retrieve}. */
const MAX_QUERY_CHARS = 10_000;
const MAX_NAME_CHARS = 200;
const MAX_RELATION_CHARS = 64;
const MAX_SCHEMA_ENTRIES = 100;
const MAX_SCHEMA_ENTRY_CHARS = 64;

function invalidOption(label: string): never {
  throw new KnowledgeGraphError("invalid_option", label);
}

/** Copy of the private helper in graph-question-answering.ts. */
function boundedInteger(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalidOption(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

/** A boolean option: `undefined` takes the default; any other non-boolean throws a TypeError that names the factory and option, not the value. */
function booleanOption(value: unknown, factory: string, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${factory}: ${name} must be true or false.`);
  return value;
}

/** An options object read for own fields only; `undefined` means no options. */
function optionsObject(value: unknown, name: string): object {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidOption(`${name} must be an object`);
  return value;
}

/** An own data property of an options object; inherited fields are ignored and an accessor is refused. */
function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalidOption(`${key} must be a data property`);
  return descriptor.value;
}

function throwIfAborted(signal: AbortSignal | undefined, calls?: number, stage?: KnowledgeGraphStage, index?: number): void {
  if (signal?.aborted === true) {
    throw new KnowledgeGraphError("aborted", "the signal was aborted", { ...(stage === undefined ? {} : { stage }), ...(index === undefined ? {} : { index }), ...(calls === undefined ? {} : { calls }) });
  }
}

function signalOption(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) invalidOption("signal must be an AbortSignal");
  return value;
}

// ---------------------------------------------------------------------------------------------------
// Triplet extractors
// ---------------------------------------------------------------------------------------------------

interface ParsedTriplet {
  readonly subject: KnowledgeGraphEntity;
  readonly relation: string;
  readonly object: KnowledgeGraphEntity;
}

interface ExtractorConfig {
  readonly kind: "llm" | "schema";
  prompt(text: string): string;
  /** The triplets in a reply and how many entries were dropped; `undefined` when the reply is not the expected JSON. */
  parse(reply: string): { triplets: ParsedTriplet[]; dropped: number } | undefined;
}

const extractorConfigs = new WeakMap<object, ExtractorConfig>();

/**
 * A triplet extractor made by {@link llmTripletExtractor} or {@link schemaTripletExtractor}. Its settings are
 * captured when it is made; {@link createKnowledgeGraphIndex} refuses an object a factory did not return.
 */
export interface KnowledgeGraphExtractor {
  /** `"llm"` for free-form extraction, `"schema"` for schema-guided extraction. */
  readonly kind: "llm" | "schema";
}

function registerExtractor(config: ExtractorConfig): KnowledgeGraphExtractor {
  const extractor = Object.freeze({ kind: config.kind });
  extractorConfigs.set(extractor, config);
  return extractor;
}

/** Trim `value`; `undefined` when it is not a string or its trimmed length is outside 1..`max`. */
function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length >= 1 && text.length <= max ? text : undefined;
}

/**
 * Map a model-chosen name onto the identifier the Cypher store accepts, in one pass: each run of
 * characters other than ASCII letters and digits (underscores included) becomes one underscore, with none
 * at either end, and letters are upper-cased when `upper` is set. `""` when nothing is left or the result
 * is over 64 characters, so the caller drops the triplet.
 */
function identifierName(value: string, upper: boolean): string {
  let result = "";
  let pendingUnderscore = false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    const word = char.length === 1 && ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122));
    if (!word) { pendingUnderscore = result !== ""; continue; }
    if (pendingUnderscore) { result += "_"; pendingUnderscore = false; }
    result += upper ? char.toUpperCase() : char;
  }
  return result.length <= MAX_RELATION_CHARS ? result : "";
}

/** Upper-case a relation and turn each run of other characters into one underscore: `co-founded` is `CO_FOUNDED`. */
function normalizeRelation(relation: string): string {
  return identifierName(relation, true);
}

/** The `triplets` array (or a bare array) of a reply's JSON, or `undefined`. */
function replyItems(reply: string, key: string): unknown[] | undefined {
  if (reply.length > MAX_REPLY_CHARS) return undefined;
  const extracted = extractJsonFromReply(reply, { accept: candidate => candidate !== null && typeof candidate === "object" });
  if (!extracted.ok) return undefined;
  const value = extracted.value;
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object") {
    const items = ownField(value as Record<string, unknown>, key);
    return Array.isArray(items) ? items : undefined;
  }
  return undefined;
}

function readTriplet(item: unknown, labelled: boolean): ParsedTriplet | undefined {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
  const field = (key: string): unknown => ownField(item as Record<string, unknown>, key);
  const subject = boundedText(field("subject"), MAX_NAME_CHARS);
  const object = boundedText(field("object"), MAX_NAME_CHARS);
  const relationText = boundedText(field("relation"), MAX_RELATION_CHARS);
  if (subject === undefined || object === undefined || relationText === undefined) return undefined;
  const relation = normalizeRelation(relationText);
  if (relation === "") return undefined;
  // A label keeps its case; any other character run becomes one underscore, and a label left empty drops the triplet.
  const label = (key: string): string => {
    const text = labelled ? boundedText(field(key), MAX_SCHEMA_ENTRY_CHARS) : undefined;
    return text === undefined ? DEFAULT_LABEL : identifierName(text, false);
  };
  const subjectLabel = label("subjectLabel");
  const objectLabel = label("objectLabel");
  if (subjectLabel === "" || objectLabel === "") return undefined;
  return { subject: { name: subject, label: subjectLabel }, relation, object: { name: object, label: objectLabel } };
}

/** Options for {@link llmTripletExtractor}. Only own fields are read. */
export interface LlmTripletExtractorOptions {
  /** Triplets kept from each chunk, an integer in 1..50. Defaults to 10. */
  readonly maxTripletsPerChunk?: number;
}

/**
 * Free-form extraction (LlamaIndex `SimpleLLMPathExtractor`, LangChain `LLMGraphTransformer`): one model call
 * per chunk asks for at most `maxTripletsPerChunk` triplets as JSON. Every entity gets the label `ENTITY`.
 * Entries with an empty or over-long name or relation are dropped and counted, and the first
 * `maxTripletsPerChunk` valid triplets are kept.
 */
export function llmTripletExtractor(input?: LlmTripletExtractorOptions): KnowledgeGraphExtractor {
  const options = optionsObject(input, "llmTripletExtractor options");
  const limit = boundedInteger(ownData(options, "maxTripletsPerChunk"), "maxTripletsPerChunk", 10, 1, 50);
  return registerExtractor({
    kind: "llm",
    prompt: text => "Extract knowledge-graph triplets from the text below. Reply with one JSON object only, without markdown, " +
      "in the form {\"triplets\":[{\"subject\":\"...\",\"relation\":\"...\",\"object\":\"...\"}]}. " +
      `Use at most ${limit} triplets, short entity names and short verb-like relations.\n\nText:\n${text}`,
    parse(reply) {
      const items = replyItems(reply, "triplets");
      if (items === undefined) return undefined;
      const triplets: ParsedTriplet[] = [];
      let dropped = 0;
      for (const item of items) {
        const triplet = readTriplet(item, false);
        if (triplet === undefined || triplets.length >= limit) dropped += 1;
        else triplets.push(triplet);
      }
      return { triplets, dropped };
    }
  });
}

/** Options for {@link schemaTripletExtractor}. Only own fields are read. */
export interface SchemaTripletExtractorOptions {
  /** The entity labels the model may use, 1 to 100 entries of 1 to 64 characters of `A-Z a-z 0-9`, with single underscores only between them; any other throws `invalid_option`. */
  readonly entityLabels: readonly string[];
  /** The relations the model may use, 1 to 100 entries of 1 to 64 characters. */
  readonly relations: readonly string[];
  /** Allowed [subjectLabel, relation, objectLabel] triples, 1 to 100 entries; when given, a triplet must match one. */
  readonly validationSchema?: readonly (readonly [string, string, string])[];
  /** Drop triplets outside the schema (true, the default) or keep them (false); any other value throws a TypeError. */
  readonly strict?: boolean;
  /** Triplets kept from each chunk, an integer in 1..50. Defaults to 10. */
  readonly maxTripletsPerChunk?: number;
}

function stringList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SCHEMA_ENTRIES) invalidOption(`${name} must be an array of 1 to ${MAX_SCHEMA_ENTRIES} strings`);
  return Array.from({ length: value.length }, (_, index) => {
    const entry = Object.hasOwn(value, index) ? boundedText((value as unknown[])[index], MAX_SCHEMA_ENTRY_CHARS) : undefined;
    if (entry === undefined) invalidOption(`${name} entries must be strings of 1 to ${MAX_SCHEMA_ENTRY_CHARS} characters`);
    return entry;
  });
}

/**
 * Schema-guided extraction (LlamaIndex `SchemaLLMPathExtractor`): the prompt names the allowed entity
 * labels, relations and, when given, the allowed label-relation-label triples, and each reply triplet carries
 * `subjectLabel` and `objectLabel`. With `strict` (the default) a triplet whose labels or relation are not
 * listed, or that matches no `validationSchema` triple, is dropped and counted; with `strict: false` it is kept.
 * Labels and relations compare ignoring case; relations are normalised as in {@link llmTripletExtractor}.
 */
export function schemaTripletExtractor(input: SchemaTripletExtractorOptions): KnowledgeGraphExtractor {
  const options = optionsObject(input, "schemaTripletExtractor options");
  const read = (key: string): unknown => ownData(options, key);
  const labels = stringList(read("entityLabels"), "entityLabels");
  // A schema label must be one a reply label can normalize to: ASCII letters and digits, with single underscores only between them.
  if (labels.some(label => identifierName(label, false) !== label)) invalidOption("entityLabels entries must be 1 to 64 characters of A-Z, a-z, 0-9 and single inner underscores");
  const relations = stringList(read("relations"), "relations").map(relation => normalizeRelation(relation));
  if (relations.includes("")) invalidOption("relations entries must be 1 to 64 characters");
  const schemaOption = read("validationSchema");
  let triples: (readonly [string, string, string])[] | undefined;
  if (schemaOption !== undefined) {
    if (!Array.isArray(schemaOption) || schemaOption.length < 1 || schemaOption.length > MAX_SCHEMA_ENTRIES) invalidOption(`validationSchema must be an array of 1 to ${MAX_SCHEMA_ENTRIES} triples`);
    triples = Array.from({ length: schemaOption.length }, (_, index) => {
      const triple: unknown = Object.hasOwn(schemaOption, index) ? (schemaOption as unknown[])[index] : undefined;
      if (!Array.isArray(triple) || triple.length !== 3) invalidOption("validationSchema entries must be [subjectLabel, relation, objectLabel]");
      const [subjectLabel, relation, objectLabel] = stringList(triple, "validationSchema entry");
      if (identifierName(subjectLabel!, false) !== subjectLabel || identifierName(objectLabel!, false) !== objectLabel || normalizeRelation(relation!) === "") {
        invalidOption("validationSchema labels must be 1 to 64 characters of A-Z, a-z, 0-9 and single inner underscores, and relations nonempty");
      }
      return [subjectLabel!.toLowerCase(), normalizeRelation(relation!), objectLabel!.toLowerCase()] as const;
    });
  }
  const strict = booleanOption(read("strict"), "schemaTripletExtractor", "strict", true);
  const limit = boundedInteger(read("maxTripletsPerChunk"), "maxTripletsPerChunk", 10, 1, 50);
  const labelSet = new Set(labels.map(label => label.toLowerCase()));
  const relationSet = new Set(relations);
  const inSchema = (triplet: ParsedTriplet): boolean => {
    const subjectLabel = triplet.subject.label.toLowerCase();
    const objectLabel = triplet.object.label.toLowerCase();
    if (!labelSet.has(subjectLabel) || !labelSet.has(objectLabel) || !relationSet.has(triplet.relation)) return false;
    return triples === undefined || triples.some(([s, r, o]) => s === subjectLabel && r === triplet.relation && o === objectLabel);
  };
  return registerExtractor({
    kind: "schema",
    prompt: text => "Extract knowledge-graph triplets from the text below. Reply with one JSON object only, without markdown, " +
      "in the form {\"triplets\":[{\"subject\":\"...\",\"subjectLabel\":\"...\",\"relation\":\"...\",\"object\":\"...\",\"objectLabel\":\"...\"}]}. " +
      `Use at most ${limit} triplets.\nEntity labels: ${labels.join(", ")}\nRelations: ${relations.join(", ")}\n` +
      (triples === undefined ? "" : `Allowed triples (subjectLabel, relation, objectLabel): ${triples.map(triple => `(${triple.join(", ")})`).join(" ")}\n`) +
      `\nText:\n${text}`,
    parse(reply) {
      const items = replyItems(reply, "triplets");
      if (items === undefined) return undefined;
      const kept: ParsedTriplet[] = [];
      let dropped = 0;
      for (const item of items) {
        const triplet = readTriplet(item, true);
        if (triplet === undefined || (strict && !inSchema(triplet)) || kept.length >= limit) dropped += 1;
        else kept.push(triplet);
      }
      return { triplets: kept, dropped };
    }
  });
}

// ---------------------------------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------------------------------

/** Options passed to {@link KnowledgeGraphStore.upsertTriplets}. */
export interface KnowledgeGraphWriteOptions {
  /** Cancels the write. */
  readonly signal?: AbortSignal;
}

/** Options passed to {@link KnowledgeGraphStore.paths}. */
export interface KnowledgeGraphPathOptions {
  /** The longest walk, 1 to 3 edges; both built-in stores throw `invalid_option` outside that range. */
  readonly depth: number;
  /** The most paths to return, 1 to 10,000; both built-in stores throw `invalid_option` outside that range. */
  readonly limit: number;
  /** Cancels the read. */
  readonly signal?: AbortSignal;
}

/** Where triplets are kept. Both methods must honour the signal where they do I/O. */
export interface KnowledgeGraphStore {
  /** Merge triplets into the graph: a node per (case-folded label, case-folded name), an edge per (subject, relation, object) with its source ids. */
  upsertTriplets(triplets: readonly KnowledgeGraphTriplet[], options: KnowledgeGraphWriteOptions): Promise<void>;
  /** Walks of one to `depth` edges from every node whose case-folded name equals one of `entityNames`, shortest first, at most `limit`. */
  paths(entityNames: readonly string[], options: KnowledgeGraphPathOptions): Promise<KnowledgeGraphPath[]>;
}

const fold = (name: string): string => name.toLowerCase();
// The label is case-folded as well, as the Cypher store's upper-cased labels are: `Person` and `PERSON` are one label.
const nodeId = (entity: KnowledgeGraphEntity): string => `${fold(entity.label)}\u0000${fold(entity.name)}`;
const edgeId = (edge: KnowledgeGraphEdge): string => `${nodeId(edge.subject)}\u0001${edge.relation}\u0001${nodeId(edge.object)}`;

/**
 * Builds walks level by level from `fetchEdges`, which returns every edge touching one of the given
 * case-folded names. A walk never revisits a name; a walk that holds the same edge set as an earlier one is
 * skipped. Entities are matched by name, so two labels of one name are one place to walk through.
 */
async function expandPaths(
  seeds: readonly string[], depth: number, limit: number,
  fetchEdges: (names: readonly string[]) => Promise<readonly KnowledgeGraphEdge[]>
): Promise<KnowledgeGraphPath[]> {
  const results: KnowledgeGraphPath[] = [];
  const seen = new Set<string>();
  let partials: { end: string; visited: ReadonlySet<string>; edges: readonly KnowledgeGraphEdge[] }[] =
    [...new Set(seeds.map(fold))].map(end => ({ end, visited: new Set([end]), edges: [] }));
  for (let level = 1; level <= depth && partials.length > 0; level++) {
    const edges = await fetchEdges([...new Set(partials.map(partial => partial.end))]);
    const next: typeof partials = [];
    for (const partial of partials) {
      for (const edge of edges) {
        const from = fold(edge.subject.name);
        const to = fold(edge.object.name);
        if (from !== partial.end && to !== partial.end) continue;
        if (partial.edges.some(used => edgeId(used) === edgeId(edge))) continue;
        const other = from === partial.end ? to : from;
        if (partial.visited.has(other)) continue;
        const walk = [...partial.edges, edge];
        const key = walk.map(edgeId).sort().join("\u0002");
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ edges: walk });
        if (results.length >= limit) return results;
        next.push({ end: other, visited: new Set([...partial.visited, other]), edges: walk });
      }
    }
    partials = next;
  }
  return results;
}

/** An in-process graph store; nothing is persisted. It is the index's default store. */
export class InMemoryKnowledgeGraphStore implements KnowledgeGraphStore {
  private readonly nodes = new Map<string, KnowledgeGraphEntity>();
  private readonly edges = new Map<string, { subject: string; relation: string; object: string; sourceIds: string[] }>();

  /** Merge triplets: the first-seen name casing of a node is kept, and an edge collects every source id. */
  async upsertTriplets(triplets: readonly KnowledgeGraphTriplet[], options: KnowledgeGraphWriteOptions = {}): Promise<void> {
    throwIfAborted(options.signal, undefined, "store");
    for (const triplet of triplets) {
      const subject = nodeId(triplet.subject);
      const object = nodeId(triplet.object);
      if (!this.nodes.has(subject)) this.nodes.set(subject, { name: triplet.subject.name, label: triplet.subject.label });
      if (!this.nodes.has(object)) this.nodes.set(object, { name: triplet.object.name, label: triplet.object.label });
      const id = `${subject}\u0001${triplet.relation}\u0001${object}`;
      const edge = this.edges.get(id);
      if (edge === undefined) this.edges.set(id, { subject, relation: triplet.relation, object, sourceIds: [triplet.sourceId] });
      else if (!edge.sourceIds.includes(triplet.sourceId)) edge.sourceIds.push(triplet.sourceId);
    }
  }

  /** Walks from every node whose case-folded name matches; see {@link KnowledgeGraphStore.paths}. */
  async paths(entityNames: readonly string[], options: KnowledgeGraphPathOptions): Promise<KnowledgeGraphPath[]> {
    throwIfAborted(options.signal, undefined, "store");
    return expandPaths(entityNames, boundedInteger(options.depth, "depth", 1, 1, 3), boundedInteger(options.limit, "limit", 30, 1, 10_000), async names => {
      const wanted = new Set(names);
      const found: KnowledgeGraphEdge[] = [];
      for (const edge of this.edges.values()) {
        const subject = this.nodes.get(edge.subject)!;
        const object = this.nodes.get(edge.object)!;
        if (wanted.has(fold(subject.name)) || wanted.has(fold(object.name))) {
          found.push({ subject, relation: edge.relation, object, sourceIds: [...edge.sourceIds] });
        }
      }
      return found;
    });
  }
}

/** Options for {@link cypherKnowledgeGraphStore}. Only own fields are read. */
export interface CypherKnowledgeGraphStoreOptions {
  /** The graph client; the same shape `createGraphQuestionAnswerer` takes. Reads use `runRead` when it has one. */
  readonly client: GraphQueryClient;
  /** The database. `"kuzu"` keeps one `sourceId` per edge; the others keep a `sourceIds` list. Defaults to `"neo4j"`. */
  readonly dialect?: GraphDialect;
  /** Deadline for each statement in milliseconds, 0 for none. Defaults to 30,000. */
  readonly timeoutMs?: number;
}

const DIALECTS: readonly GraphDialect[] = ["neo4j", "memgraph", "kuzu", "falkordb"];

/** A label or relation type is spliced into Cypher only after this character loop accepts it. */
function cypherIdentifier(value: string): string | undefined {
  if (value.length < 1 || value.length > 64) return undefined;
  for (const char of value) {
    const code = char.charCodeAt(0);
    const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!ok) return undefined;
  }
  return value.toUpperCase();
}

class Timeout extends Error {}

/** Rows of a client result in either shape, as objects keyed by column. */
function resultRows(result: unknown): Record<string, unknown>[] {
  if (result === null || typeof result !== "object") return [];
  const rows = ownField(result as Record<string, unknown>, "rows");
  if (Array.isArray(rows)) return rows.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object");
  const fields = ownField(result as Record<string, unknown>, "fields");
  const values = ownField(result as Record<string, unknown>, "values");
  if (!Array.isArray(fields) || !Array.isArray(values)) return [];
  return values.filter(Array.isArray).map(row => Object.fromEntries(fields.map((field, index) => [String(field), (row as unknown[])[index]])));
}

/**
 * A graph store over a Cypher database (Neo4j, Memgraph, Kuzu, FalkorDB) through a {@link GraphQueryClient}.
 * Writes are parameterized `MERGE` statements: names and source ids travel only as parameters, and a label
 * or relation type is spliced into the statement only after a character loop accepts 1 to 64 characters of
 * `A-Z a-z 0-9 _`, upper-cased; any other is refused with a `store_failed` error before a statement is sent.
 * Nodes carry `key` (the case-folded name), `name` and `label` properties and edges carry `relation`, so
 * reads never depend on dialect-specific label functions. Reads send read-only `MATCH` statements through
 * `runRead` when the client has it.
 */
export function cypherKnowledgeGraphStore(input: CypherKnowledgeGraphStoreOptions): KnowledgeGraphStore {
  const options = optionsObject(input, "cypherKnowledgeGraphStore options");
  const read = (key: string): unknown => ownData(options, key);
  const client = read("client");
  if (client === null || typeof client !== "object") invalidOption("client must be a graph client");
  const run = ownField(client as object, "run" as never);
  const runRead = ownField(client as object, "runRead" as never);
  if (typeof run !== "function") invalidOption("client.run must be a function");
  if (runRead !== undefined && typeof runRead !== "function") invalidOption("client.runRead must be a function when given");
  const dialect = read("dialect") ?? "neo4j";
  if (typeof dialect !== "string" || !DIALECTS.includes(dialect as GraphDialect)) invalidOption("dialect must be neo4j, memgraph, kuzu or falkordb");
  const timeoutMs = boundedInteger(read("timeoutMs"), "timeoutMs", 30_000, 0, 2_147_483_647);
  const writer = run as (statement: string, parameters: Record<string, unknown>) => unknown;
  const reader = (typeof runRead === "function" ? runRead : run) as (statement: string, parameters: Record<string, unknown>) => unknown;

  const call = async (fn: typeof writer, statement: string, parameters: Record<string, unknown>, signal: AbortSignal | undefined): Promise<unknown> => {
    throwIfAborted(signal, undefined, "store");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.resolve(Reflect.apply(fn, client, [statement, parameters]));
      const bounded = timeoutMs === 0 ? work : Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Timeout()), timeoutMs); })]);
      return await promiseWithAbort(bounded, signal, () => new Error("aborted"));
    } catch {
      throwIfAborted(signal, undefined, "store");
      throw new KnowledgeGraphError("store_failed", "the graph database call failed", { stage: "store" });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const edgeProperty = dialect === "kuzu" ? "SET r.sourceId = $sourceId" : "SET r.sourceIds = CASE WHEN r.sourceIds IS NULL THEN [$sourceId] WHEN $sourceId IN r.sourceIds THEN r.sourceIds ELSE r.sourceIds + $sourceId END";
  return {
    async upsertTriplets(triplets, writeOptions) {
      const statements = triplets.map(triplet => {
        const subjectLabel = cypherIdentifier(triplet.subject.label);
        const objectLabel = cypherIdentifier(triplet.object.label);
        const relation = cypherIdentifier(triplet.relation);
        if (subjectLabel === undefined || objectLabel === undefined || relation === undefined) {
          throw new KnowledgeGraphError("store_failed", "a label or relation is not a safe identifier", { stage: "store" });
        }
        return {
          statement: `MERGE (s:\`${subjectLabel}\` {key: $subjectKey}) SET s.name = coalesce(s.name, $subject), s.label = $subjectLabel ` +
            `MERGE (o:\`${objectLabel}\` {key: $objectKey}) SET o.name = coalesce(o.name, $object), o.label = $objectLabel ` +
            `MERGE (s)-[r:\`${relation}\`]->(o) SET r.relation = $relation ${edgeProperty}`,
          parameters: {
            subjectKey: fold(triplet.subject.name), subject: triplet.subject.name, subjectLabel,
            objectKey: fold(triplet.object.name), object: triplet.object.name, objectLabel,
            relation, sourceId: triplet.sourceId
          }
        };
      });
      for (const { statement, parameters } of statements) await call(writer, statement, parameters, writeOptions.signal);
    },
    async paths(entityNames, pathOptions) {
      const limit = boundedInteger(pathOptions.limit, "limit", 30, 1, 10_000);
      return expandPaths(entityNames, boundedInteger(pathOptions.depth, "depth", 1, 1, 3), limit, async names => {
        const statement = "MATCH (s)-[r]->(o) WHERE s.key IN $keys OR o.key IN $keys " +
          "RETURN s.name AS subjectName, s.label AS subjectLabel, r.relation AS relation, o.name AS objectName, o.label AS objectLabel, " +
          `${dialect === "kuzu" ? "r.sourceId" : "r.sourceIds"} AS sourceIds LIMIT ${limit * 10}`;
        const rows = resultRows(await call(reader, statement, { keys: [...names] }, pathOptions.signal));
        const edges: KnowledgeGraphEdge[] = [];
        for (const row of rows) {
          const subjectName = boundedText(row.subjectName, MAX_NAME_CHARS);
          const objectName = boundedText(row.objectName, MAX_NAME_CHARS);
          const relation = boundedText(row.relation, MAX_RELATION_CHARS);
          if (subjectName === undefined || objectName === undefined || relation === undefined) continue;
          const ids = Array.isArray(row.sourceIds) ? row.sourceIds : [row.sourceIds];
          edges.push({
            subject: { name: subjectName, label: boundedText(row.subjectLabel, MAX_SCHEMA_ENTRY_CHARS) ?? DEFAULT_LABEL },
            relation,
            object: { name: objectName, label: boundedText(row.objectLabel, MAX_SCHEMA_ENTRY_CHARS) ?? DEFAULT_LABEL },
            sourceIds: ids.filter((id): id is string => typeof id === "string")
          });
        }
        return edges;
      });
    }
  };
}

// ---------------------------------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------------------------------

/** Options for {@link createKnowledgeGraphIndex}. Only own fields are read; inherited fields are ignored. */
export interface KnowledgeGraphIndexOptions {
  /** The model provider that extracts triplets and expands queries. */
  readonly model: ModelProvider;
  /** The model id sent with each request; defaults to the provider's id. */
  readonly modelId?: string;
  /** Where triplets are kept. Defaults to a new {@link InMemoryKnowledgeGraphStore}. */
  readonly store?: KnowledgeGraphStore;
  /** Extractors run on every chunk, in order. Defaults to `[llmTripletExtractor()]`. */
  readonly extractors?: readonly KnowledgeGraphExtractor[];
  /** The most model calls one `insert` or `retrieve` call may make. Defaults to 1,000. An insert whose chunks times extractors exceed it is refused with `max_calls` before any model call. */
  readonly maxCalls?: number;
  /** The longest walk from a matched entity, an integer in 1..3. Defaults to 1. */
  readonly pathDepth?: number;
  /** The most entity names and synonyms asked of the model for a query, an integer in 1..20. Defaults to 10. */
  readonly maxKeywords?: number;
  /** The most results `retrieve` returns, an integer in 1..200. Defaults to 30. */
  readonly maxResults?: number;
  /** Keep each inserted chunk's text and add it to each result's metadata: true (the default) or false; any other value throws a TypeError. With false no text is kept. */
  readonly includeText?: boolean;
  /**
   * A vector store that holds one document per entity name (an `InMemoryVectorStore` or any `VectorStore`; it
   * embeds for itself, so there is no embedder option). It needs `addDocuments` and `similaritySearch` functions.
   * With it, `insert` writes the entities of the triplets it stored, and `retrieve` also embeds the query and
   * walks from the nearest entities, next to the model-named ones, with no extra model call. Without it, insert
   * and retrieve are as before.
   *
   * The entity write follows the triplet write and is not atomic with it: if the vector store rejects the
   * entities, `insert` rejects with `store_failed` at stage `"vector"`, the triplets stay written, and a retry
   * is safe because the store merges triplets and entity ids replace one another.
   */
  readonly entityVectorStore?: VectorStore;
}

/** What {@link KnowledgeGraphIndex.insert} did. */
export interface KnowledgeGraphInsertResult {
  /** Chunks read. */
  readonly chunks: number;
  /** Triplets written to the store. */
  readonly triplets: number;
  /** Model calls made. */
  readonly calls: number;
  /** Reply entries dropped: empty or over-long names, over the per-chunk cap, or outside a strict schema. */
  readonly dropped: number;
}

/** Options for {@link KnowledgeGraphIndex.insert} and {@link KnowledgeGraphIndex.retrieve}. */
export interface KnowledgeGraphCallOptions {
  /** Cancels the call: no model or store call starts after it aborts, and the call rejects with an `aborted` error. */
  readonly signal?: AbortSignal;
}

/** Anything that answers a query with knowledge-graph walks. A {@link KnowledgeGraphIndex} is a `KnowledgeGraphRetriever`. */
export interface KnowledgeGraphRetriever {
  /** Walks for `query`, each a `Doc` of `subject -[RELATION]-> object` lines. Rejects with {@link KnowledgeGraphError}. */
  retrieve(query: string, options?: KnowledgeGraphCallOptions): Promise<Doc[]>;
}

/** Options for {@link createVectorContextRetriever}. Only own fields are read. */
export interface VectorContextRetrieverOptions {
  /** The graph store to walk; it needs a `paths` function. */
  readonly store: KnowledgeGraphStore;
  /** The entity documents, as an index with `entityVectorStore` writes them; it needs a `similaritySearch` function. */
  readonly entityVectorStore: VectorStore;
  /** Nearest entity documents to read, an integer in 1..50. Defaults to 4. */
  readonly k?: number;
  /** The longest walk from a matched entity, an integer in 1..3. Defaults to 1. */
  readonly pathDepth?: number;
  /** The most results, an integer in 1..200. Defaults to 30. */
  readonly maxResults?: number;
}

/** Options for {@link createKnowledgeGraphRetriever}. Only own fields are read. */
export interface KnowledgeGraphRetrieverOptions {
  /** The retrievers to run together, 1 to 10; an index is one. */
  readonly retrievers: readonly KnowledgeGraphRetriever[];
  /** The most results kept after merging, an integer in 1..200. Defaults to 30. */
  readonly maxResults?: number;
}

/** A sub-retriever that failed in a composed retrieval. */
export interface KnowledgeGraphRetrievalFailure {
  /** The position of the retriever in `retrievers`. */
  readonly retriever: number;
  /** Its failure: its own {@link KnowledgeGraphError}, or `retriever_failed` for any other rejection or an unusable result. */
  readonly error: KnowledgeGraphError;
}

/** The merged walks of a composed retrieval and the sub-retrievers that failed. */
export interface KnowledgeGraphRetrievalReport {
  /** The merged docs. */
  readonly docs: Doc[];
  /** The sub-retrievers that failed, by index. */
  readonly failures: readonly KnowledgeGraphRetrievalFailure[];
}

/** A retriever made by {@link createKnowledgeGraphRetriever}. */
export interface KnowledgeGraphComposedRetriever extends KnowledgeGraphRetriever {
  /** Like `retrieve`, and also says which sub-retrievers failed while others returned. */
  retrieveWithReport(query: string, options?: KnowledgeGraphCallOptions): Promise<KnowledgeGraphRetrievalReport>;
}

/** An index made by {@link createKnowledgeGraphIndex}. */
export interface KnowledgeGraphIndex extends KnowledgeGraphRetriever {
  /**
   * Extract triplets from each document's text (one model call per chunk and extractor; metadata is never
   * sent) and write them to the store in one call. A chunk's source id is its `Doc.id`, or the sha256 of its
   * text. Rejects with {@link KnowledgeGraphError}; nothing is written when extraction fails.
   */
  insert(docs: readonly Doc[], options?: KnowledgeGraphCallOptions): Promise<KnowledgeGraphInsertResult>;
  /**
   * One model call turns the query into entity names and synonyms; the store returns the paths around them.
   * Each result is a `Doc` of `subject -[RELATION]-> object` lines (one per edge) whose metadata holds the
   * `sourceIds` and, with `includeText`, the `text` of each source chunk this index has inserted. With an
   * `entityVectorStore` it also searches the entity documents and merges the walks from the nearest entities;
   * it then rejects if either path fails.
   */
  retrieve(query: string, options?: KnowledgeGraphCallOptions): Promise<Doc[]>;
}

/** The text of a provider reply; copy of the shape in metadata-extractors.ts, tolerant of content parts. */
function replyText(response: unknown): string | undefined {
  if (response === null || typeof response !== "object") return undefined;
  const content = ownField(response as Record<string, unknown>, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const part of content) {
    if (part === null || typeof part !== "object" || ownField(part as Record<string, unknown>, "type") !== "text") continue;
    const value = ownField(part as Record<string, unknown>, "text");
    if (typeof value === "string") text += value;
  }
  return text;
}

function chunkId(doc: Doc, text: string): string {
  return doc.id !== undefined && doc.id !== "" ? doc.id : sha256Hex(text);
}

function readChunks(value: unknown): { id: string; text: string }[] {
  if (!Array.isArray(value)) invalidOption("docs must be an array");
  if (value.length > MAX_CHUNKS) throw new KnowledgeGraphError("too_large", "too many documents", { stage: "extract" });
  return Array.from({ length: value.length }, (_, index) => {
    const item = Object.hasOwn(value, index) ? (value as unknown[])[index] : undefined;
    if (item === null || typeof item !== "object") invalidOption("docs entries must be documents");
    const text = ownField(item as Record<string, unknown>, "pageContent");
    const id = ownField(item as Record<string, unknown>, "id");
    if (typeof text !== "string") invalidOption("docs entries need a string pageContent");
    if (id !== undefined && typeof id !== "string") invalidOption("docs entries need a string id when they have one");
    if (text.length > MAX_CHUNK_CHARS) throw new KnowledgeGraphError("too_large", "a document is too long", { stage: "extract", index });
    return { id: chunkId({ ...(id === undefined ? {} : { id }), pageContent: text, metadata: {} }, text), text };
  });
}

/** The signal of a retrieve call, after the option and query checks every retriever shares. */
function readRetrieve(query: unknown, callInput: unknown): AbortSignal | undefined {
  const callOptions = optionsObject(callInput, "retrieve options");
  const signal = signalOption(ownData(callOptions, "signal"));
  throwIfAborted(signal);
  if (typeof query !== "string" || query.trim() === "") invalidOption("query must be a nonempty string");
  if (query.length > MAX_QUERY_CHARS) throw new KnowledgeGraphError("too_large", "the query is too long", { stage: "retrieve" });
  return signal;
}

type PathsFn = (names: readonly string[], options: KnowledgeGraphPathOptions) => Promise<KnowledgeGraphPath[]>;

/** Walk the store from `names`, mapping a failure to the payload-free error of `stage`. */
async function walkStore(
  store: object, walk: PathsFn, names: readonly string[], depth: number, limit: number,
  signal: AbortSignal | undefined, stage: "retrieve" | "vector", calls?: number
): Promise<KnowledgeGraphPath[]> {
  try {
    return await promiseWithAbort(new Promise<KnowledgeGraphPath[]>(resolve => { resolve(Reflect.apply(walk, store, [names, { depth, limit, ...(signal === undefined ? {} : { signal }) }])); }), signal, () => new Error("aborted"));
  } catch (error) {
    throwIfAborted(signal, calls, stage);
    if (error instanceof KnowledgeGraphError) throw error;
    throw new KnowledgeGraphError("store_failed", "the store could not read paths", { stage, ...(calls === undefined ? {} : { calls }) });
  }
}

/** The index's result mapping: one `Doc` per walk, with the text of its source chunks when `texts` is given. */
function pathDocs(found: readonly KnowledgeGraphPath[], maxResults: number, texts?: ReadonlyMap<string, string>): Doc[] {
  return found.slice(0, maxResults).map(path => {
    const pageContent = path.edges.map(edge => `${edge.subject.name} -[${edge.relation}]-> ${edge.object.name}`).join("\n");
    const sourceIds = [...new Set(path.edges.flatMap(edge => edge.sourceIds))];
    const sourceText = texts === undefined ? [] : sourceIds.flatMap(id => { const text = texts.get(id); return text === undefined ? [] : [text]; });
    return { id: sha256Hex(pageContent), pageContent, metadata: { sourceIds, ...(texts === undefined ? {} : { text: sourceText }) } };
  });
}

/** Search the entity vector store for `query` and walk the graph from the entity names in its first `k` hits; no model call. */
async function vectorContextDocs(
  query: string, store: object, walk: PathsFn, vectorStore: object, search: (query: string, k: number) => unknown,
  k: number, depth: number, maxResults: number, signal: AbortSignal | undefined, texts?: ReadonlyMap<string, string>
): Promise<Doc[]> {
  let results: unknown[];
  try {
    const found = await promiseWithAbort(new Promise<unknown>(resolve => { resolve(Reflect.apply(search, vectorStore, [query, k])); }), signal, () => new Error("aborted"));
    if (!Array.isArray(found)) throw new Error("not an array");
    results = found;
  } catch {
    throwIfAborted(signal, undefined, "vector");
    throw new KnowledgeGraphError("store_failed", "the entity vector store search failed", { stage: "vector" });
  }
  const names: string[] = [];
  for (const result of results.slice(0, k)) {
    const metadata = result !== null && typeof result === "object" ? ownField(result as Record<string, unknown>, "metadata") : undefined;
    const name = metadata !== null && typeof metadata === "object" ? boundedText(ownField(metadata as Record<string, unknown>, "entity"), MAX_NAME_CHARS) : undefined;
    if (name !== undefined && !names.some(known => fold(known) === fold(name))) names.push(name);
  }
  if (names.length === 0) return [];
  throwIfAborted(signal, undefined, "vector");
  return pathDocs(await walkStore(store, walk, names, depth, maxResults, signal, "vector"), maxResults, texts);
}

/** Union two values when both are string arrays: the first as it is, then the second's items it lacks; otherwise keep the first. */
function unionStrings(first: unknown, second: unknown): unknown {
  if (!Array.isArray(first) || !Array.isArray(second) || !first.every(item => typeof item === "string") || !second.every(item => typeof item === "string")) return first;
  return [...first as string[], ...(second as string[]).filter(item => !(first as string[]).includes(item))];
}

/** Merge doc lists in list order then doc order: one doc per id (or per hash of `pageContent`), `sourceIds` and `text` unioned. */
function mergeDocs(lists: readonly (readonly Doc[])[], maxResults: number): Doc[] {
  const merged = new Map<string, Doc>();
  for (const list of lists) {
    for (const doc of list) {
      const id = ownField(doc as unknown as Record<string, unknown>, "id");
      const key = typeof id === "string" && id !== "" ? id : sha256Hex(doc.pageContent);
      const rawMetadata = ownField(doc as unknown as Record<string, unknown>, "metadata");
      const metadata: Record<string, unknown> = rawMetadata !== null && typeof rawMetadata === "object" && !Array.isArray(rawMetadata) ? { ...rawMetadata } : {};
      const kept = merged.get(key);
      if (kept === undefined) { merged.set(key, { id: key, pageContent: doc.pageContent, metadata }); continue; }
      for (const field of ["sourceIds", "text"]) {
        if (Object.hasOwn(metadata, field) && Object.hasOwn(kept.metadata, field)) kept.metadata[field] = unionStrings(kept.metadata[field], metadata[field]);
      }
    }
  }
  return [...merged.values()].slice(0, maxResults);
}

/** A sub-retriever result that every later step can read: an array of objects with a string `pageContent`. */
function usableDocs(value: unknown): value is Doc[] {
  return Array.isArray(value) && value.every(item => item !== null && typeof item === "object" && typeof ownField(item as Record<string, unknown>, "pageContent") === "string");
}

/**
 * Create a knowledge-graph index (LlamaIndex `PropertyGraphIndex` with `LLMSynonymRetriever`, LangChain
 * `LLMGraphTransformer` with `add_graph_documents`). Invalid options throw a {@link KnowledgeGraphError} with
 * code `invalid_option`, except a non-boolean `includeText`, which throws a `TypeError`. With `includeText` (the
 * default) the index keeps the text of each chunk it inserts in memory so `retrieve` can return it; with
 * `includeText: false` it keeps no text. A store shared with another process does not share that text.
 *
 * @example
 * ```ts
 * const index = createKnowledgeGraphIndex({ model });
 * await index.insert(chunks);
 * const docs = await index.retrieve("Who worked with Ada Lovelace?");
 * ```
 */
export function createKnowledgeGraphIndex(input: KnowledgeGraphIndexOptions): KnowledgeGraphIndex {
  const options = optionsObject(input, "options");
  const read = (key: string): unknown => ownData(options, key);
  const provider = read("model");
  if (provider === null || typeof provider !== "object") invalidOption("model must be a model provider");
  const generate = ownField(provider as ModelProvider, "generate");
  if (typeof generate !== "function") invalidOption("model.generate must be a function");
  const modelOption = read("modelId");
  const modelId = modelOption === undefined ? ownField(provider as ModelProvider, "id") : modelOption;
  if (typeof modelId !== "string" || modelId === "") invalidOption("modelId must be a nonempty string");
  const storeOption = read("store");
  const store = storeOption === undefined ? new InMemoryKnowledgeGraphStore() : storeOption;
  if (store === null || typeof store !== "object") invalidOption("store must be a knowledge graph store");
  const upsert = ownField(store as KnowledgeGraphStore, "upsertTriplets");
  const walk = ownField(store as KnowledgeGraphStore, "paths");
  if (typeof upsert !== "function" || typeof walk !== "function") invalidOption("store needs upsertTriplets and paths functions");
  const extractorOption = read("extractors") ?? [llmTripletExtractor()];
  if (!Array.isArray(extractorOption) || extractorOption.length < 1) invalidOption("extractors must be a nonempty array");
  const extractors = extractorOption.map((extractor: unknown) => {
    const config = extractor !== null && typeof extractor === "object" ? extractorConfigs.get(extractor) : undefined;
    if (config === undefined) invalidOption("extractors must come from llmTripletExtractor or schemaTripletExtractor");
    return config;
  });
  const maxCalls = boundedInteger(read("maxCalls"), "maxCalls", 1_000, 1, Number.MAX_SAFE_INTEGER);
  const pathDepth = boundedInteger(read("pathDepth"), "pathDepth", 1, 1, 3);
  const maxKeywords = boundedInteger(read("maxKeywords"), "maxKeywords", 10, 1, 20);
  const maxResults = boundedInteger(read("maxResults"), "maxResults", 30, 1, 200);
  const includeText = booleanOption(read("includeText"), "createKnowledgeGraphIndex", "includeText", true);
  const vectorOption = read("entityVectorStore");
  let entityStore: VectorStore | undefined;
  let entityAdd: ((docs: Doc[], options: { ids: string[] }) => unknown) | undefined;
  let entitySearch: ((query: string, k: number) => unknown) | undefined;
  if (vectorOption !== undefined) {
    const add = vectorOption !== null && typeof vectorOption === "object" ? ownField(vectorOption as VectorStore, "addDocuments") : undefined;
    const search = vectorOption !== null && typeof vectorOption === "object" ? ownField(vectorOption as VectorStore, "similaritySearch") : undefined;
    if (typeof add !== "function" || typeof search !== "function") invalidOption("entityVectorStore needs addDocuments and similaritySearch functions");
    entityStore = vectorOption as VectorStore;
    entityAdd = add as typeof entityAdd;
    entitySearch = search as typeof entitySearch;
  }
  const texts = new Map<string, string>();

  /** One model call, bounded by the budget and the signal; the reply is length-capped before the caller parses it. */
  const ask = async (content: string, state: { calls: number }, signal: AbortSignal | undefined, stage: KnowledgeGraphStage, index?: number): Promise<string> => {
    throwIfAborted(signal, state.calls, stage, index);
    if (state.calls >= maxCalls) throw new KnowledgeGraphError("max_calls", "the model call budget is spent", { stage, ...(index === undefined ? {} : { index }), calls: state.calls });
    state.calls += 1;
    const request: ModelRequest = {
      agent: { id: "omega-knowledge-graph", name: "Knowledge graph index", instructions: "", model: modelId },
      messages: [{ role: "user", content }],
      tools: [],
      modalities: ["text"],
      ...(signal === undefined ? {} : { signal })
    };
    let reply: string | undefined;
    try {
      const work = new Promise<unknown>(resolve => { resolve(Reflect.apply(generate, provider, [request])); });
      reply = replyText(await promiseWithAbort(work, signal, () => new Error("aborted")));
    } catch {
      throwIfAborted(signal, state.calls, stage, index);
      throw new KnowledgeGraphError("model_failed", "the model call failed", { stage, ...(index === undefined ? {} : { index }), calls: state.calls });
    }
    throwIfAborted(signal, state.calls, stage, index);
    if (reply === undefined) throw new KnowledgeGraphError("model_failed", "the model reply had no text", { stage, ...(index === undefined ? {} : { index }), calls: state.calls });
    if (reply.length > MAX_REPLY_CHARS) throw new KnowledgeGraphError("invalid_output", "the model reply is too long", { stage, ...(index === undefined ? {} : { index }), calls: state.calls });
    return reply;
  };

  return {
    async insert(docs, callInput) {
      const callOptions = optionsObject(callInput, "insert options");
      const signal = signalOption(ownData(callOptions, "signal"));
      throwIfAborted(signal);
      const chunks = readChunks(docs);
      // The calls this insert needs are known up front: refuse before any paid call rather than spend the budget and write nothing.
      if (chunks.length * extractors.length > maxCalls) throw new KnowledgeGraphError("max_calls", "the insert needs more model calls than maxCalls", { stage: "extract", calls: 0 });
      const state = { calls: 0 };
      const triplets: KnowledgeGraphTriplet[] = [];
      let dropped = 0;
      for (const [index, chunk] of chunks.entries()) {
        for (const config of extractors) {
          const reply = await ask(config.prompt(chunk.text), state, signal, "extract", index);
          const parsed = config.parse(reply);
          if (parsed === undefined) throw new KnowledgeGraphError("invalid_output", "the model reply is not the expected JSON", { stage: "extract", index, calls: state.calls });
          dropped += parsed.dropped;
          for (const triplet of parsed.triplets) triplets.push({ ...triplet, sourceId: chunk.id });
        }
      }
      throwIfAborted(signal, state.calls, "store");
      if (triplets.length > 0) {
        try {
          await promiseWithAbort(Promise.resolve(Reflect.apply(upsert, store, [triplets, { ...(signal === undefined ? {} : { signal }) }])), signal, () => new Error("aborted"));
        } catch (error) {
          throwIfAborted(signal, state.calls, "store");
          if (error instanceof KnowledgeGraphError) throw error;
          throw new KnowledgeGraphError("store_failed", "the store rejected the triplets", { stage: "store", calls: state.calls });
        }
      }
      if (triplets.length > 0 && entityStore !== undefined && entityAdd !== undefined) {
        const entities = new Map<string, KnowledgeGraphEntity>();
        for (const triplet of triplets) {
          for (const entity of [triplet.subject, triplet.object]) if (!entities.has(fold(entity.name))) entities.set(fold(entity.name), entity);
        }
        const ids = [...entities.keys()].map(name => "kg-entity-" + sha256Hex(name));
        const entityDocs: Doc[] = [...entities.values()].map((entity, position) => ({ id: ids[position]!, pageContent: entity.name, metadata: { entity: entity.name, label: entity.label } }));
        try {
          await promiseWithAbort(new Promise<unknown>(resolve => { resolve(Reflect.apply(entityAdd!, entityStore, [entityDocs, { ids }])); }), signal, () => new Error("aborted"));
        } catch (error) {
          throwIfAborted(signal, state.calls, "vector");
          if (error instanceof KnowledgeGraphError) throw error;
          throw new KnowledgeGraphError("store_failed", "the entity vector store rejected the entities", { stage: "vector", calls: state.calls });
        }
      }
      if (includeText) {
        for (const chunk of chunks) texts.set(chunk.id, chunk.text);
      }
      return { chunks: chunks.length, triplets: triplets.length, calls: state.calls, dropped };
    },

    async retrieve(query, callInput) {
      const signal = readRetrieve(query, callInput);
      const state = { calls: 0 };
      const synonymDocs = async (): Promise<Doc[]> => {
        const reply = await ask(
          `List up to ${maxKeywords} entity names, including synonyms and alternative spellings, that the question below mentions or implies. ` +
          "Reply with one JSON object only, without markdown, in the form {\"entities\":[\"...\"]}.\n\nQuestion:\n" + query,
          state, signal, "retrieve"
        );
        const items = replyItems(reply, "entities");
        if (items === undefined) throw new KnowledgeGraphError("invalid_output", "the model reply is not the expected JSON", { stage: "retrieve", calls: state.calls });
        const names: string[] = [];
        for (const item of items) {
          const name = boundedText(item, MAX_NAME_CHARS);
          if (name !== undefined && !names.some(known => fold(known) === fold(name))) names.push(name);
          if (names.length >= maxKeywords) break;
        }
        if (names.length === 0) return [];
        throwIfAborted(signal, state.calls, "retrieve");
        const found = await walkStore(store as object, walk as PathsFn, names, pathDepth, maxResults, signal, "retrieve", state.calls);
        return pathDocs(found, maxResults, includeText ? texts : undefined);
      };
      if (entityStore === undefined || entitySearch === undefined) return synonymDocs();
      const [synonym, vector] = await Promise.allSettled([
        synonymDocs(),
        vectorContextDocs(query, store as object, walk as PathsFn, entityStore, entitySearch, 4, pathDepth, maxResults, signal, includeText ? texts : undefined)
      ]);
      throwIfAborted(signal, state.calls, "retrieve");
      if (synonym.status === "rejected") throw synonym.reason;
      if (vector.status === "rejected") throw vector.reason;
      return mergeDocs([synonym.value, vector.value], maxResults);
    }
  };
}

// ---------------------------------------------------------------------------------------------------
// Sub-retrievers
// ---------------------------------------------------------------------------------------------------

/**
 * A vector context retriever (LlamaIndex `VectorContextRetriever`): it searches `entityVectorStore` for the
 * entity documents nearest the query, then walks `pathDepth` edges from those entities in `store`. It makes no
 * model call, so a question that shares no words with an entity still finds it by meaning. It reads at most `k`
 * hits, even when the store returns more, and skips a hit without an own `metadata.entity` string. Results are
 * `Doc`s in the index's shape with `metadata: { sourceIds }` only, because it holds no chunk text.
 * Failures reject with {@link KnowledgeGraphError} at stage `"vector"`.
 */
export function createVectorContextRetriever(input: VectorContextRetrieverOptions): KnowledgeGraphRetriever {
  const options = optionsObject(input, "createVectorContextRetriever options");
  const read = (key: string): unknown => ownData(options, key);
  const store = read("store");
  const walk = store !== null && typeof store === "object" ? ownField(store as KnowledgeGraphStore, "paths") : undefined;
  if (typeof walk !== "function") invalidOption("store needs a paths function");
  const vectorStore = read("entityVectorStore");
  const search = vectorStore !== null && typeof vectorStore === "object" ? ownField(vectorStore as VectorStore, "similaritySearch") : undefined;
  if (typeof search !== "function") invalidOption("entityVectorStore needs a similaritySearch function");
  const k = boundedInteger(read("k"), "k", 4, 1, 50);
  const depth = boundedInteger(read("pathDepth"), "pathDepth", 1, 1, 3);
  const maxResults = boundedInteger(read("maxResults"), "maxResults", 30, 1, 200);
  return {
    async retrieve(query, callInput) {
      const signal = readRetrieve(query, callInput);
      return vectorContextDocs(query, store as object, walk as PathsFn, vectorStore as object, search as (query: string, k: number) => unknown, k, depth, maxResults, signal);
    }
  };
}

/**
 * Run several retrievers at once and merge their walks (LlamaIndex `PGRetriever`). Each sub-retriever gets the
 * query and the signal. Docs merge in list order, then doc order, one per `id` (or per hash of `pageContent`):
 * a repeat adds its `sourceIds` and `text`. The unit is one walk, and the built-in ids hash the whole walk, so
 * two walks that differ by one edge stay two docs. A failed sub-retriever does not stop the others:
 * `retrieveWithReport` lists it, and `retrieve` rejects only when every sub-retriever fails, with the failure
 * of the lowest index. A rejection that is not a {@link KnowledgeGraphError}, or a result that is not an array
 * of docs, becomes `retriever_failed`; its message and the query are not copied.
 */
export function createKnowledgeGraphRetriever(input: KnowledgeGraphRetrieverOptions): KnowledgeGraphComposedRetriever {
  const options = optionsObject(input, "createKnowledgeGraphRetriever options");
  const read = (key: string): unknown => ownData(options, key);
  const list = read("retrievers");
  if (!Array.isArray(list) || list.length < 1 || list.length > 10) invalidOption("retrievers must be an array of 1 to 10 retrievers");
  const retrievers = Array.from({ length: list.length }, (_, index) => {
    const entry: unknown = Object.hasOwn(list, index) ? (list as unknown[])[index] : undefined;
    const retrieve = entry !== null && typeof entry === "object" ? ownField(entry as KnowledgeGraphRetriever, "retrieve") : undefined;
    if (typeof retrieve !== "function") invalidOption("retrievers entries need a retrieve function");
    return { entry: entry as object, retrieve: retrieve as (query: string, options: KnowledgeGraphCallOptions) => unknown };
  });
  const maxResults = boundedInteger(read("maxResults"), "maxResults", 30, 1, 200);
  const report = async (query: string, callInput?: KnowledgeGraphCallOptions): Promise<KnowledgeGraphRetrievalReport> => {
    const signal = readRetrieve(query, callInput);
    const args = [query, signal === undefined ? {} : { signal }];
    let settled: PromiseSettledResult<unknown>[];
    try {
      settled = await promiseWithAbort(
        Promise.allSettled(retrievers.map(({ entry, retrieve }) => new Promise<unknown>(resolve => { resolve(Reflect.apply(retrieve, entry, args)); }))),
        signal, () => new Error("aborted")
      );
    } catch {
      throwIfAborted(signal, undefined, "retrieve");
      throw new KnowledgeGraphError("aborted", "the signal was aborted", { stage: "retrieve" });
    }
    throwIfAborted(signal, undefined, "retrieve");
    const lists: Doc[][] = [];
    const failures: KnowledgeGraphRetrievalFailure[] = [];
    settled.forEach((outcome, retriever) => {
      if (outcome.status === "fulfilled" && usableDocs(outcome.value)) { lists.push(outcome.value); return; }
      const error = outcome.status === "rejected" && outcome.reason instanceof KnowledgeGraphError
        ? outcome.reason
        : new KnowledgeGraphError("retriever_failed", "a sub-retriever failed", { stage: "retrieve" });
      failures.push({ retriever, error });
    });
    if (failures.length === settled.length) throw failures[0]!.error;
    return { docs: mergeDocs(lists, maxResults), failures };
  };
  return { retrieveWithReport: report, async retrieve(query, callInput) { return (await report(query, callInput)).docs; } };
}

// ---------------------------------------------------------------------------------------------------
// Agent tools
// ---------------------------------------------------------------------------------------------------

/** The run's cancellation signal from a tool context, as call options; `{}` when the context has no AbortSignal. */
function runSignal(context: unknown): KnowledgeGraphCallOptions {
  const signal = context !== null && typeof context === "object" ? ownField(context as Record<string, unknown>, "signal") : undefined;
  return signal instanceof AbortSignal ? { signal } : {};
}

/** Options for {@link knowledgeGraphTools}. Only own fields are read. */
export interface KnowledgeGraphToolsOptions {
  /** Include `knowledge_graph_insert`: true (the default) or false; any other value throws a TypeError. The tool asks for approval on every call. */
  readonly insertTool?: boolean;
}

/**
 * Tools that give an agent the index: `knowledge_graph_retrieve` (read-only) and, unless `insertTool` is
 * false, `knowledge_graph_insert`, which writes to the graph and so carries `approval: { mode: "always" }`:
 * every call goes through the runtime's approval gate. Both tools pass the run's `context.signal` on to the
 * index, so a cancelled run starts no further model or store call. A non-boolean `insertTool` throws a
 * TypeError; other invalid options throw `invalid_option`.
 */
export function knowledgeGraphTools(index: KnowledgeGraphIndex, input?: KnowledgeGraphToolsOptions): ToolDefinition[] {
  const options = optionsObject(input, "knowledgeGraphTools options");
  const insertTool = booleanOption(ownData(options, "insertTool"), "knowledgeGraphTools", "insertTool", true);
  const retrieveTool: ToolDefinition = {
    name: "knowledge_graph_retrieve",
    description: "Find facts in the knowledge graph about the entities a question mentions. Returns relation lines and their source ids.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "The question or topic to look up." } }, required: ["query"], additionalProperties: false },
    annotations: { readOnly: true, idempotent: true },
    async execute(args, context) {
      const query = ownField(args, "query");
      const docs = await index.retrieve(typeof query === "string" ? query : "", runSignal(context));
      return { results: docs.map(doc => ({ content: doc.pageContent, metadata: doc.metadata as JsonObject })) } as JsonValue;
    }
  };
  if (!insertTool) return [retrieveTool];
  const insert: ToolDefinition = {
    name: "knowledge_graph_insert",
    description: "Add documents to the knowledge graph: a model extracts facts from their text and writes them to the graph.",
    inputSchema: {
      type: "object",
      properties: { documents: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["text"], additionalProperties: false } } },
      required: ["documents"], additionalProperties: false
    },
    annotations: { destructive: false, approval: { mode: "always", reason: "Adds facts to the knowledge graph." } },
    async execute(args, context) {
      const documents = ownField(args, "documents");
      if (!Array.isArray(documents)) invalidOption("documents must be an array");
      const docs: Doc[] = documents.map(item => {
        const text = item !== null && typeof item === "object" ? ownField(item as Record<string, unknown>, "text") : undefined;
        const id = item !== null && typeof item === "object" ? ownField(item as Record<string, unknown>, "id") : undefined;
        if (typeof text !== "string") invalidOption("each document needs a text string");
        return { ...(typeof id === "string" ? { id } : {}), pageContent: text, metadata: {} };
      });
      const result = await index.insert(docs, runSignal(context));
      return { chunks: result.chunks, triplets: result.triplets, calls: result.calls, dropped: result.dropped };
    }
  };
  return [retrieveTool, insert];
}
