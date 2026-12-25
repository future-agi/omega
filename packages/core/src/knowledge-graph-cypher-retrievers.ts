// Cypher sub-retrievers for a composed knowledge-graph retrieval (LlamaIndex TextToCypherRetriever and
// CypherTemplateRetriever parity): each is a KnowledgeGraphRetriever, so it joins createKnowledgeGraphRetriever
// beside the synonym and vector retrievers. Statements are read-only: a model-written one passes
// checkReadOnlyCypher, a template is checked once at creation.

import { sha256Hex } from "./canonical-json.js";
import { checkReadOnlyCypher, createGraphQuestionAnswerer, GraphQuestionError, jsonCell, LINE_TERMINATORS, lineCommentEnd } from "./graph-question-answering.js";
import type { GraphDialect, GraphQueryClient } from "./graph-question-answering.js";
import { KnowledgeGraphError } from "./knowledge-graph-index.js";
import type { KnowledgeGraphCallOptions, KnowledgeGraphRetriever } from "./knowledge-graph-index.js";
import { ownField } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { AgentSpec, JsonValue, ModelProvider, ModelRequest } from "./types.js";
import type { Doc } from "./vector-store.js";

const MAX_QUERY_CHARS = 8_000;
const MAX_REPLY_CHARS = 20_000;
const MAX_PARAMETER_TEXT_CHARS = 1_000;
const MAX_PARAMETERS = 20;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CELL_CHARS = 1_000;
const SPACE = /^[\s\u0085]$/u;

/** Options for {@link createTextToCypherRetriever}. Only own data fields are read. */
export interface TextToCypherRetrieverOptions {
  /** The graph client. Give it a database user that can only read what the model may see. */
  readonly client: GraphQueryClient;
  /** The model provider that writes the Cypher. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /** The graph database. Defaults to `"neo4j"`. */
  readonly dialect?: GraphDialect;
  /** The schema shown to the model: text, or a function read once. Required unless `dialect` is `"neo4j"`. */
  readonly schema?: string | (() => Promise<string>);
  /** Most rows kept per query, 1 to 1,000. Defaults to 50. */
  readonly maxRows?: number;
  /** Cypher attempts per query, 1 to 5, counting refused and failed statements. Defaults to 2. */
  readonly maxAttempts?: number;
  /** Deadline per database call in milliseconds. Defaults to 30,000; zero disables it. */
  readonly timeoutMs?: number;
  /** The result columns that go into each doc, in this order. Defaults to every column. */
  readonly allowedOutputFields?: readonly string[];
}

/** The kinds of value a {@link CypherTemplateParameter} takes. */
export type CypherTemplateParameterType = "string" | "number" | "boolean";

/** One parameter of a Cypher template: the model extracts it from the query. */
export interface CypherTemplateParameter {
  /** The kind of value. */
  readonly type: CypherTemplateParameterType;
  /** What the model should extract; shown to the model. */
  readonly description?: string;
  /** When true, an absent value is sent as `null` instead of failing the retrieval. Defaults to false. */
  readonly optional?: boolean;
}

/** Options for {@link createCypherTemplateRetriever}. Only own data fields are read. */
export interface CypherTemplateRetrieverOptions {
  /** The graph client. Give it a database user that can only read what the model may see. */
  readonly client: GraphQueryClient;
  /** The model provider that extracts the parameters. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /** One read-only statement. Each `$name` in it is a declared parameter, and each declared parameter appears in it. Surrounding whitespace is dropped. */
  readonly cypherQuery: string;
  /** The parameters, by name, 1 to 20. */
  readonly parameters: Readonly<Record<string, CypherTemplateParameter>>;
  /** Most rows kept per query, 1 to 1,000. Defaults to 50. */
  readonly maxRows?: number;
  /** Deadline per database call in milliseconds. Defaults to 30,000; zero disables it. */
  readonly timeoutMs?: number;
  /** The result columns that go into each doc, in this order. Defaults to every column. */
  readonly allowedOutputFields?: readonly string[];
}

function invalid(reason: string): never {
  throw new KnowledgeGraphError("invalid_option", reason);
}

function failed(): KnowledgeGraphError {
  return new KnowledgeGraphError("retriever_failed", "a Cypher sub-retriever failed", { stage: "retrieve" });
}

function aborted(): KnowledgeGraphError {
  return new KnowledgeGraphError("aborted", "the signal was aborted", { stage: "retrieve" });
}

function optionsOf(value: unknown, name: string): object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(`${name} must be an object`);
  return value;
}

function data(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(`${key} must be a data property`);
  return descriptor.value;
}

function boundedInteger(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function outputFields(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 50 || !value.every((field) => typeof field === "string" && field !== "")) {
    throw new TypeError("allowedOutputFields must be a non-empty array of column names");
  }
  return [...value] as string[];
}

function callSignal(query: unknown, callInput: unknown): AbortSignal | undefined {
  const callOptions = callInput === undefined ? {} : optionsOf(callInput, "retrieve options");
  const signal = data(callOptions, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) invalid("signal must be an AbortSignal");
  if (signal?.aborted === true) throw aborted();
  if (typeof query !== "string" || query.trim() === "") invalid("query must be a nonempty string");
  if (query.length > MAX_QUERY_CHARS) throw new KnowledgeGraphError("too_large", "the query is too long", { stage: "retrieve" });
  return signal;
}

function cellText(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) text = "null";
  else if (typeof value === "string") text = value;
  else if (typeof value === "bigint") text = value.toString();
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  else {
    try { text = JSON.stringify(value) ?? "null"; } catch { text = "null"; }
  }
  return text.length > MAX_CELL_CHARS ? `${textStart(text, MAX_CELL_CHARS)}...` : text;
}

/** Column names and positional rows from either client result shape, each cell as JSON as the text-to-Cypher answerer reads it. */
function tableOf(result: unknown): { columns: string[]; rows: JsonValue[][] } {
  const fields = ownField(result as Record<string, unknown>, "fields");
  const values = ownField(result as Record<string, unknown>, "values");
  if (Array.isArray(fields) && Array.isArray(values)) {
    const columns = fields.map((field) => String(field));
    return { columns, rows: values.filter((row): row is unknown[] => Array.isArray(row)).map((row) => columns.map((_, index) => jsonCell(Object.hasOwn(row, index) ? row[index] : null))) };
  }
  const objects = ownField(result as Record<string, unknown>, "rows");
  if (!Array.isArray(objects)) throw failed();
  const columns: string[] = [];
  // As the text-to-Cypher answerer reads it: an entry that is not a record (an array, a primitive) is skipped.
  const records = objects.filter((row): row is object => row !== null && typeof row === "object" && !Array.isArray(row));
  for (const row of records) {
    for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  }
  return {
    columns,
    rows: records.map((row) => columns.map((key) => jsonCell(Object.hasOwn(row as object, key) ? (row as Record<string, unknown>)[key] : null)))
  };
}

/** One doc per row: `column: value; column: value`. The id hashes the text, so a repeat row merges. */
function rowDocs(columns: readonly string[], rows: readonly (readonly unknown[])[], allowed: readonly string[] | undefined, maxRows: number): Doc[] {
  const picked = (allowed ?? columns).map((name) => ({ name, index: columns.indexOf(name) })).filter((entry) => entry.index !== -1);
  const docs: Doc[] = [];
  for (const row of rows.slice(0, maxRows)) {
    const pageContent = picked.map(({ name, index }) => `${name}: ${cellText(row[index])}`).join("; ");
    if (pageContent === "") continue;
    docs.push({ id: sha256Hex(pageContent), pageContent, metadata: { sourceIds: [] } });
  }
  return docs;
}

/**
 * A text-to-Cypher retriever (LlamaIndex `TextToCypherRetriever`): one model call writes one Cypher statement for the
 * query, {@link checkReadOnlyCypher} checks it, and it runs through the client's `runRead` (or `run`). Each result
 * row is a `Doc` of `column: value` pairs with `metadata: { sourceIds: [] }`; `allowedOutputFields` picks the columns.
 * No answering model call is made. A refused, failed or cancelled query rejects with a payload-free
 * {@link KnowledgeGraphError} (`retriever_failed` or `aborted`) that copies no statement, row or message.
 */
export function createTextToCypherRetriever(input: TextToCypherRetrieverOptions): KnowledgeGraphRetriever {
  const options = optionsOf(input, "createTextToCypherRetriever options");
  const allowed = outputFields(data(options, "allowedOutputFields"));
  const maxRows = boundedInteger(data(options, "maxRows"), "maxRows", 50, 1, 1_000);
  const forward: Record<string, unknown> = { answer: false, maxRows };
  for (const key of ["client", "model", "modelId", "dialect", "schema", "maxAttempts", "timeoutMs"]) {
    const value = data(options, key);
    if (value !== undefined) forward[key] = value;
  }
  const answerer = createGraphQuestionAnswerer(forward as unknown as Parameters<typeof createGraphQuestionAnswerer>[0]);
  return {
    async retrieve(query: string, callInput?: KnowledgeGraphCallOptions): Promise<Doc[]> {
      const signal = callSignal(query, callInput);
      try {
        const answer = await answerer.ask(query, signal === undefined ? {} : { signal });
        return rowDocs(answer.columns, answer.rows, allowed, maxRows);
      } catch (error) {
        if (signal?.aborted === true || (error instanceof GraphQuestionError && error.code === "aborted")) throw aborted();
        throw failed();
      }
    }
  };
}

const PARAMETER_REFERENCE = /\$([A-Za-z_][A-Za-z0-9_]*)/g;
// A string, a backtick name or a comment, read as the Cypher tokenizer reads it: a backslash escapes any
// character, including a line break, and a // comment ends at the first of the tokenizer's line terminators
// (a comment that ends at one other than LF or CRLF is refused, as checkReadOnlyCypher refuses it).
const LINE_END = LINE_TERMINATORS.map((terminator) => `\\u${terminator.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const NOT_CODE = new RegExp(`'(?:[^'\\\\]|\\\\[\\s\\S])*'|"(?:[^"\\\\]|\\\\[\\s\\S])*"|\`[^\`]*\`|//[^${LINE_END}]*|/\\*[\\s\\S]*?\\*/`, "g");

function readParameters(value: unknown): [string, CypherTemplateParameter][] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("parameters must be an object of parameter definitions");
  const names = Object.keys(value);
  if (names.length < 1 || names.length > MAX_PARAMETERS) invalid(`parameters must declare 1 to ${MAX_PARAMETERS} parameters`);
  return names.map((name) => {
    if (!NAME.test(name)) invalid("a parameter name must be a Cypher identifier");
    const definition = data(value, name);
    const type = definition !== null && typeof definition === "object" ? data(definition, "type") : undefined;
    if (type !== "string" && type !== "number" && type !== "boolean") invalid(`parameter ${name} needs type string, number or boolean`);
    const description = data(definition as object, "description");
    const optional = data(definition as object, "optional");
    if (description !== undefined && typeof description !== "string") invalid(`parameter ${name} description must be a string`);
    if (optional !== undefined && typeof optional !== "boolean") invalid(`parameter ${name} optional must be a boolean`);
    return [name, { type, ...(description === undefined ? {} : { description }), ...(optional === undefined ? {} : { optional }) }];
  });
}

/** The statement to run for a template: the template without surrounding whitespace, plus any LIMIT the read-only check appended. */
function checkedTemplate(padded: string, names: ReadonlySet<string>, maxRows: number): string {
  // Whitespace as the Cypher tokenizer reads it; a comment or semicolon at either end is still refused below.
  let start = 0;
  let end = padded.length;
  while (start < end && SPACE.test(padded[start]!)) start += 1;
  while (end > start && SPACE.test(padded[end - 1]!)) end -= 1;
  const template = padded.slice(start, end);
  // A reference inside a string, a backtick name or a comment is not a parameter.
  const code = template.replace(NOT_CODE, (match: string, offset: number) => {
    if (match.startsWith("//") && lineCommentEnd(template, offset) === undefined) invalid("cypherQuery must be one read-only statement (unsupported_syntax)");
    return " ";
  });
  if (/\b(?:LIMIT|SKIP)[\s\u0085(]*\$/i.test(code)) invalid("cypherQuery must not take a LIMIT or SKIP from a parameter: the row cap would not hold");
  const used = new Set([...code.matchAll(PARAMETER_REFERENCE)].map((match) => match[1]!));
  for (const name of used) if (!names.has(name)) invalid(`cypherQuery uses $${name}, which parameters does not declare`);
  for (const name of names) if (!used.has(name)) invalid(`parameters declares $${name}, which cypherQuery does not use`);
  const literal = template.replace(PARAMETER_REFERENCE, "0");
  const verdict = checkReadOnlyCypher(literal, { maxRows });
  if (!verdict.ok) invalid(`cypherQuery must be one read-only statement (${verdict.reason})`);
  if (!verdict.statement.startsWith(literal)) invalid("cypherQuery must be one statement with no semicolon and no leading or trailing comment");
  return template + verdict.statement.slice(literal.length);
}

function extractionPrompt(parameters: readonly [string, CypherTemplateParameter][]): string {
  const lines = parameters.map(([name, definition]) =>
    `- ${name} (${definition.type}${definition.optional === true ? ", optional" : ""})${definition.description === undefined ? "" : `: ${definition.description}`}`);
  return [
    "Read the user's query and extract the values for these parameters of a fixed database query:",
    ...lines,
    "Reply with one JSON object that has exactly these keys and no others. Leave out an optional key the query does not give.",
    "Do not write any database query."
  ].join("\n");
}

function replyObject(reply: string): Record<string, unknown> {
  const text = reply.length > MAX_REPLY_CHARS ? "" : reply.trim();
  const open = text.indexOf("```");
  let body = text;
  if (open !== -1) {
    const lineEnd = text.indexOf("\n", open + 3);
    const close = lineEnd === -1 ? -1 : text.indexOf("```", lineEnd + 1);
    body = lineEnd === -1 ? "" : (close === -1 ? text.slice(lineEnd + 1) : text.slice(lineEnd + 1, close)).trim();
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { throw failed(); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw failed();
  return parsed as Record<string, unknown>;
}

/** The statement's parameters from the model's object: declared names only, the declared types, optional ones as null. */
function boundParameters(reply: Record<string, unknown>, declared: readonly [string, CypherTemplateParameter][]): Record<string, string | number | boolean | null> {
  const names = new Set(declared.map(([name]) => name));
  for (const key of Object.keys(reply)) if (!names.has(key)) throw failed();
  const bound: Record<string, string | number | boolean | null> = {};
  for (const [name, definition] of declared) {
    const value = Object.hasOwn(reply, name) ? reply[name] : undefined;
    if (value === undefined || value === null) {
      if (definition.optional !== true) throw failed();
      bound[name] = null;
      continue;
    }
    const good = typeof value === definition.type && (typeof value !== "number" || Number.isFinite(value)) && (typeof value !== "string" || value.length <= MAX_PARAMETER_TEXT_CHARS);
    if (!good) throw failed();
    bound[name] = value as string | number | boolean;
  }
  return bound;
}

function replyText(response: unknown): string {
  const content = ownField(response as Record<string, unknown>, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const text = part !== null && typeof part === "object" && ownField(part as Record<string, unknown>, "type") === "text" ? ownField(part as Record<string, unknown>, "text") : undefined;
    return typeof text === "string" ? text : "";
  }).join("");
}

/**
 * A Cypher template retriever (LlamaIndex `CypherTemplateRetriever`): the statement is fixed, so the model never writes
 * Cypher. One model call reads the query and returns a JSON object of the declared `parameters`; the values are
 * checked against their declared types (an undeclared key, a wrong type or an absent required value fails the
 * retrieval before any database call) and sent as statement parameters, an absent optional one as `null`. The
 * template must be one read-only statement (it is checked at creation with each `$name` as a literal), uses exactly
 * the declared names, and gets a LIMIT of `maxRows + 1` when it has none; whitespace around it is dropped. Rows become
 * docs as in {@link createTextToCypherRetriever}, with bigints and dates converted the same way, so an equal row gives
 * an equal doc. Failures reject with a payload-free {@link KnowledgeGraphError}.
 */
export function createCypherTemplateRetriever(input: CypherTemplateRetrieverOptions): KnowledgeGraphRetriever {
  const options = optionsOf(input, "createCypherTemplateRetriever options");
  const client = data(options, "client");
  const run = client !== null && typeof client === "object" ? (ownField(client as Record<string, unknown>, "runRead") ?? ownField(client as Record<string, unknown>, "run")) : undefined;
  if (typeof run !== "function") invalid("client needs a run or runRead function");
  const provider = data(options, "model");
  const generate = provider !== null && typeof provider === "object" ? ownField(provider as Record<string, unknown>, "generate") : undefined;
  if (typeof generate !== "function") invalid("model needs a generate function");
  const modelId = data(options, "modelId") ?? ownField(provider as Record<string, unknown>, "id");
  if (typeof modelId !== "string" || modelId.trim() === "") invalid("modelId must be a non-empty string");
  const template = data(options, "cypherQuery");
  if (typeof template !== "string") invalid("cypherQuery must be a string");
  const declared = readParameters(data(options, "parameters"));
  const maxRows = boundedInteger(data(options, "maxRows"), "maxRows", 50, 1, 1_000);
  const timeoutMs = boundedInteger(data(options, "timeoutMs"), "timeoutMs", 30_000, 0, 2_147_483_647);
  const allowed = outputFields(data(options, "allowedOutputFields"));
  const statement = checkedTemplate(template, new Set(declared.map(([name]) => name)), maxRows);
  const instructions = extractionPrompt(declared);
  const agent: AgentSpec = { id: "omega-cypher-template-retriever", name: "Cypher template retriever", model: modelId, instructions };
  return {
    async retrieve(query: string, callInput?: KnowledgeGraphCallOptions): Promise<Doc[]> {
      const signal = callSignal(query, callInput);
      const cancel = () => new Error("aborted");
      try {
        const request: ModelRequest = {
          agent, messages: [{ role: "system", content: instructions }, { role: "user", content: `Query: ${query}` }],
          tools: [], modalities: ["text"], ...(signal === undefined ? {} : { signal })
        };
        const response = await promiseWithAbort(Promise.resolve(Reflect.apply(generate, provider, [request])), signal, cancel);
        if (signal?.aborted === true) throw aborted();
        const bound = boundParameters(replyObject(replyText(response)), declared);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const work = Promise.resolve(Reflect.apply(run, client, [statement, bound]));
          const bounded = timeoutMs === 0 ? work : Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); })]);
          const result = await promiseWithAbort(bounded, signal, cancel);
          const table = tableOf(result);
          return rowDocs(table.columns, table.rows, allowed, maxRows);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } catch (error) {
        if (error instanceof KnowledgeGraphError) throw error;
        if (signal?.aborted === true) throw aborted();
        throw failed();
      }
    }
  };
}
import { textStart } from "./society-text-cut.js";
