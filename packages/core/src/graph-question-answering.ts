// Question answering over a property graph with one checked, read-only Cypher statement per attempt
// (LangChain GraphCypherQAChain and LlamaIndex KnowledgeGraphQueryEngine / TextToCypherRetriever parity,
// without their write-injection risk): schema → one model-written statement → a conservative read-only
// check → a read-only run → bounded retries with codes only → an answer from the rows.

import { ownField } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { AgentSpec, JsonValue, Message, ModelProvider, ModelRequest, ModelUsage } from "./types.js";

/**
 * The structural graph client: one Cypher statement and its parameters in, rows out. `run` matches
 * `Neo4jQueryClient` and `BoltQueryClient` from `@omega/memory/backends` (Neo4j and Memgraph). For Kuzu,
 * pass `{ run: (statement, parameters) => kuzu.cypher(statement, { ...parameters }) }`.
 */
export interface GraphQueryClient {
  /** Run one statement. The answerer always passes an empty parameter object. */
  run(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<GraphQueryResult>;
  /**
   * Run one statement in a read-only transaction (for example a Neo4j driver session's `executeRead`).
   * When present, the answerer uses it instead of {@link run} for every statement it sends.
   */
  runRead?(statement: string, parameters?: Readonly<Record<string, unknown>>): Promise<GraphQueryResult>;
}

/**
 * What a client answers: column names and positional rows (the Neo4j Query API and Bolt shape), or
 * one object per row (the Kuzu shape). Values JSON cannot hold are converted for the result.
 */
export type GraphQueryResult =
  | { readonly fields: readonly string[]; readonly values: readonly (readonly unknown[])[] }
  | { readonly rows: readonly Readonly<Record<string, unknown>>[] };

/** The graph database the prompt names. Only `"neo4j"` can read its own schema; the others need `schema`. */
export type GraphDialect = "neo4j" | "memgraph" | "kuzu" | "falkordb";

/** Options for {@link createGraphQuestionAnswerer}. Only own fields are read; inherited fields are ignored. */
export interface GraphQuestionAnswererOptions {
  /** The graph client. Give it a database user that can only read what the model may see. */
  readonly client: GraphQueryClient;
  /** The model provider that writes the Cypher and the answer. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /** The graph database. Defaults to `"neo4j"`. */
  readonly dialect?: GraphDialect;
  /**
   * The schema shown to the model: text, or a function read once per answerer. Required unless `dialect`
   * is `"neo4j"`, which reads labels, relationship types and their properties with fixed read-only calls.
   */
  readonly schema?: string | (() => Promise<string>);
  /** Most rows a result keeps, 1 to 1,000; `truncated` is set when the query returned more. Defaults to 50. */
  readonly maxRows?: number;
  /** Cypher attempts per question, 1 to 5, counting refused and failed statements. Defaults to 2. */
  readonly maxAttempts?: number;
  /** Deadline per database call in milliseconds. Defaults to 30,000; zero disables it. */
  readonly timeoutMs?: number;
  /** Make one more model call that answers from the rows. Defaults to true; false returns only the Cypher and rows. */
  readonly answer?: boolean;
  /** The largest schema, in characters, before `ask` rejects with `schema_too_large`. Defaults to 30,000. */
  readonly maxSchemaChars?: number;
}

/** What {@link GraphQuestionAnswerer.ask} resolves to. */
export interface GraphQuestionAnswer {
  /** The checked, read-only statement that ran, with its LIMIT. */
  readonly cypher: string;
  /** The result's column names, in order. */
  readonly columns: readonly string[];
  /** At most `maxRows` rows, each an array of cells in column order. */
  readonly rows: readonly (readonly JsonValue[])[];
  /** True when the query returned more than `maxRows` rows. */
  readonly truncated: boolean;
  /** The model's answer from the rows; absent when `answer` is false. */
  readonly answer?: string;
  /** How many Cypher attempts it took, refused ones included. */
  readonly attempts: number;
  /** Token usage of every model call, added up field by field; absent when no call reported any. */
  readonly usage?: ModelUsage;
}

/** A question-answering chain over one graph database. */
export interface GraphQuestionAnswerer {
  /** Write one read-only Cypher statement for `question`, run it and, unless `answer` is false, answer from its rows. */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<GraphQuestionAnswer>;
}

/**
 * Why {@link checkReadOnlyCypher} refused a statement: `no_statement`, `multiple_statements`, `not_read_only`
 * (a write, an administration or procedure clause, `UNION`, or a namespaced function such as `apoc.*`),
 * `unsupplied_parameter` (a `$parameter`), `limit_too_large` (a final LIMIT above `maxRows`), `too_long`, or
 * `unsupported_syntax` (anything the check cannot read with certainty).
 */
export type CypherRefusalCode =
  | "no_statement" | "multiple_statements" | "not_read_only" | "unsupplied_parameter" | "limit_too_large" | "too_long" | "unsupported_syntax";

/** The verdict of {@link checkReadOnlyCypher}: the statement to run with its effective LIMIT, or why it was refused. */
export type CypherCheckResult =
  | { readonly ok: true; readonly statement: string; readonly limit: number }
  | { readonly ok: false; readonly reason: CypherRefusalCode };

/** Why {@link GraphQuestionAnswerer.ask} failed. */
export type GraphQuestionErrorCode = "refused" | "query_error" | "attempts_exhausted" | "schema_error" | "schema_too_large" | "aborted";

/**
 * A payload-free failure of {@link GraphQuestionAnswerer.ask}. It holds codes and counts only: never the
 * question, the statement, the database's message or row data.
 */
export class GraphQuestionError extends Error {
  /** What went wrong. With more than one attempt allowed, a run of failures ends as `attempts_exhausted`. */
  readonly code: GraphQuestionErrorCode;
  /** Cypher attempts made before the failure. */
  readonly attempts: number;
  /** For `attempts_exhausted`: what the last attempt did. */
  readonly lastFailure?: "refused" | "query_error";
  /** For a refusal: why the statement was refused. */
  readonly refusal?: CypherRefusalCode;
  /**
   * For a database failure: `timeout`, the database's own status code when it gave one in the
   * Neo4j form (such as `Neo.ClientError.Statement.SyntaxError`), or else `database_error`.
   */
  readonly errorCode?: string;

  /** Build an error from a code, a fixed reason and the attempt count. */
  constructor(code: GraphQuestionErrorCode, reason: string, details: {
    attempts: number; lastFailure?: "refused" | "query_error"; refusal?: CypherRefusalCode; errorCode?: string;
  }) {
    super(`${code}: ${reason}`);
    this.name = "GraphQuestionError";
    this.code = code;
    this.attempts = details.attempts;
    if (details.lastFailure !== undefined) this.lastFailure = details.lastFailure;
    if (details.refusal !== undefined) this.refusal = details.refusal;
    if (details.errorCode !== undefined) this.errorCode = details.errorCode;
  }
}

// ---------------------------------------------------------------------------------------------------
// The read-only check
// ---------------------------------------------------------------------------------------------------

/** The longest statement {@link checkReadOnlyCypher} reads. */
export const GRAPH_QUESTION_MAX_STATEMENT_CHARS = 10_000;
// The longest model reply read for a statement; longer replies are refused without being scanned.
const MAX_REPLY_CHARS = 20_000;

// Words that write, administer, call procedures, change the graph in use or join queries. Matched without
// regard to case wherever they appear as a bare word, except as a property key (after ".") or a label or
// relationship type (after ":"). A map key with one of these names is refused too: conservative on purpose.
const DENIED = new Set([
  "CREATE", "MERGE", "DELETE", "DETACH", "SET", "REMOVE", "DROP", "LOAD", "CSV", "FOREACH", "CALL", "YIELD", "USE", "UNION",
  "INSERT", "ALTER", "GRANT", "DENY", "REVOKE", "RENAME", "SHOW", "START", "STOP", "TERMINATE", "ENABLE", "DISABLE",
  "COPY", "IMPORT", "EXPORT", "INSTALL", "ATTACH", "BEGIN", "COMMIT", "ROLLBACK", "CHECKPOINT", "FINISH", "PERIODIC", "TRANSACTIONS",
  // Functions without a namespace that change state (Kuzu sequences).
  "NEXTVAL", "SETVAL"
]);
// Read-only clauses and modifiers outside the allowed set: refused rather than reasoned about.
const UNSUPPORTED = new Set(["FILTER", "LET", "NEXT", "USING", "CYPHER", "EXPLAIN", "PROFILE"]);
// A statement starts with one of these clauses.
const FIRST = new Set(["MATCH", "OPTIONAL", "WITH", "UNWIND", "RETURN"]);
const PUNCTUATION = new Set(["(", ")", "[", "]", "{", "}", ",", ".", ":", "|", "&", "=", "<", ">", "!", "+", "-", "*", "/", "%", "^", "~", "?"]);
const WORD = /^[\p{L}\p{Nd}_]$/u;
const LETTER = /^[\p{L}_]$/u;
const DIGIT = /^[0-9]$/;
// An integer, decimal, exponent, hexadecimal or octal literal, read from at most 64 characters.
const NUMBER = /^(?:0x[0-9A-Fa-f_]+|0o[0-7_]+|[0-9][0-9_]*(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9]+)?)/;
/** The characters that end a `//` comment for the Cypher lexers. */
export const LINE_TERMINATORS: readonly string[] = ["\n", "\r", "\u2028", "\u2029", "\u0085"];

/**
 * The end of the `//` comment that starts at `start`: the index of its line terminator, or the length of `source`
 * when the comment runs to the end. Lexers differ on the other terminators (a lexer that ends a comment only at
 * LF reads past them), so a comment ended by "\r" alone, U+2028, U+2029 or U+0085 gives `undefined`: only LF,
 * CRLF or the end of the text reads the same to every lexer.
 */
export function lineCommentEnd(source: string, start: number): number | undefined {
  let cursor = start + 2;
  while (cursor < source.length && !LINE_TERMINATORS.includes(source[cursor]!)) cursor += 1;
  if (cursor === source.length || source[cursor] === "\n" || (source[cursor] === "\r" && source[cursor + 1] === "\n")) return cursor;
  return undefined;
}
const SPACE = /^[\s\u0085]$/u;

type Token = { readonly kind: "word" | "name" | "string" | "parameter" | "punctuation" | "semicolon"; readonly text: string; readonly start: number; readonly end: number };

/** Tokens of a statement, or a refusal. Linear in the input: every scan moves forward. */
function tokenize(source: string): Token[] | CypherRefusalCode {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (SPACE.test(char)) { index += 1; continue; }
    if (char === "/" && next === "/") {
      // A line comment ends at LF, CRLF or the end of the text; any other line terminator is refused.
      const end = lineCommentEnd(source, index);
      if (end === undefined) return "unsupported_syntax";
      index = end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end === -1) return "unsupported_syntax";
      index = end + 2;
      continue;
    }
    if (char === "'" || char === "\"") {
      let cursor = index + 1;
      for (;;) {
        if (cursor >= source.length) return "unsupported_syntax";
        const inner = source[cursor]!;
        if (inner === "\\") { cursor += 2; continue; }
        if (inner === char) break;
        cursor += 1;
      }
      tokens.push({ kind: "string", text: source.slice(index, cursor + 1), start: index, end: cursor + 1 });
      index = cursor + 1;
      continue;
    }
    if (char === "`") {
      // A backtick name; a doubled backtick inside it is one literal backtick.
      let cursor = index + 1;
      for (;;) {
        const close = source.indexOf("`", cursor);
        if (close === -1) return "unsupported_syntax";
        if (source[close + 1] === "`") { cursor = close + 2; continue; }
        cursor = close;
        break;
      }
      tokens.push({ kind: "name", text: source.slice(index, cursor + 1), start: index, end: cursor + 1 });
      index = cursor + 1;
      continue;
    }
    if (char === "$") {
      let cursor = index + 1;
      while (cursor < source.length && WORD.test(source[cursor]!)) cursor += 1;
      tokens.push({ kind: "parameter", text: source.slice(index, cursor), start: index, end: cursor });
      index = Math.max(cursor, index + 1);
      continue;
    }
    if (DIGIT.test(char)) {
      // A number is its own token: a keyword glued to it (`1SET`) would be a separate token to the database.
      const match = NUMBER.exec(source.slice(index, index + 64));
      const length = match === null ? 1 : match[0].length;
      const after = source[index + length];
      if (after !== undefined && WORD.test(after)) return "unsupported_syntax";
      tokens.push({ kind: "word", text: source.slice(index, index + length), start: index, end: index + length });
      index += length;
      continue;
    }
    if (WORD.test(char)) {
      if (!LETTER.test(char)) return "unsupported_syntax";
      let cursor = index + 1;
      while (cursor < source.length && WORD.test(source[cursor]!)) cursor += 1;
      tokens.push({ kind: "word", text: source.slice(index, cursor), start: index, end: cursor });
      index = cursor;
      continue;
    }
    if (char === ";") { tokens.push({ kind: "semicolon", text: char, start: index, end: index + 1 }); index += 1; continue; }
    if (PUNCTUATION.has(char)) { tokens.push({ kind: "punctuation", text: char, start: index, end: index + 1 }); index += 1; continue; }
    return "unsupported_syntax";
  }
  return tokens;
}

function boundedInteger(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * Check that `statement` is exactly one read-only Cypher query, and bound its rows. A conservative tokenizer
 * reads strings, backtick names and comments, then allows only `MATCH`, `OPTIONAL MATCH`, `WITH`, `WHERE`,
 * `RETURN`, `ORDER BY`, `SKIP`, `LIMIT` and `UNWIND` (with `EXISTS { … }` and pattern comprehensions). It
 * refuses every write and administration clause, `CALL` (procedures and subqueries alike, `apoc.*` and
 * `dbms.*` included), `USE`, `LOAD CSV`, `FOREACH`, `UNION`, `EXPLAIN`/`PROFILE`, namespaced function calls,
 * `$parameters` (none are supplied) and more than one statement, without regard to case.
 *
 * The query must end with `RETURN`. Without a final `LIMIT`, `LIMIT maxRows + 1` is appended on a line of its
 * own (so a caller can tell a truncated result); a final `LIMIT` must be an integer no larger than `maxRows`.
 * The check is a first line, not a sandbox: give the client a database user that can only read.
 *
 * @example
 * ```ts
 * checkReadOnlyCypher("MATCH (p:Person) RETURN p.name", { maxRows: 10 });
 * // { ok: true, statement: "MATCH (p:Person) RETURN p.name\nLIMIT 11", limit: 11 }
 * ```
 */
export function checkReadOnlyCypher(statement: string, options: { readonly maxRows?: number } = {}): CypherCheckResult {
  const maxRows = boundedInteger(options !== null && typeof options === "object" ? ownField(options, "maxRows") : undefined, "maxRows", 50, 1, 1_000);
  if (typeof statement !== "string") return { ok: false, reason: "no_statement" };
  if (statement.length > GRAPH_QUESTION_MAX_STATEMENT_CHARS) return { ok: false, reason: "too_long" };
  const tokens = tokenize(statement);
  if (typeof tokens === "string") return { ok: false, reason: tokens };
  const semicolon = tokens.findIndex((token) => token.kind === "semicolon");
  const body = semicolon === -1 ? tokens : tokens.slice(0, semicolon);
  if (semicolon !== -1 && tokens.slice(semicolon).some((token) => token.kind !== "semicolon")) {
    return { ok: false, reason: body.length === 0 ? "no_statement" : "multiple_statements" };
  }
  if (body.length === 0) return { ok: false, reason: "no_statement" };
  // A word right after "." is a property key and right after ":" a label or relationship type: never a clause.
  const keyword = (position: number): string | undefined => {
    const token = body[position]!;
    if (token.kind !== "word") return undefined;
    const before = body[position - 1];
    if (before !== undefined && before.kind === "punctuation" && (before.text === "." || before.text === ":")) return undefined;
    return token.text.toUpperCase();
  };
  for (let position = 0; position < body.length; position += 1) {
    const word = keyword(position);
    if (word !== undefined && DENIED.has(word)) return { ok: false, reason: "not_read_only" };
    // A namespaced function call (`apoc.create.uuid()`, `db.labels()`): its effects cannot be known here.
    // A namespaced function call (`apoc.create.uuid()`, `db.labels()`, with or without backtick segments) or
    // any backtick name called as a function: its effects cannot be known here.
    const token = body[position]!;
    const callee = body[position - 1];
    if (token.kind === "punctuation" && token.text === "(" && callee !== undefined &&
      (callee.kind === "name" || (callee.kind === "word" && position >= 2 && body[position - 2]!.kind === "punctuation" && body[position - 2]!.text === "."))) {
      return { ok: false, reason: "not_read_only" };
    }
  }
  for (let position = 0; position < body.length; position += 1) {
    const word = keyword(position);
    if (word !== undefined && UNSUPPORTED.has(word)) return { ok: false, reason: "unsupported_syntax" };
  }
  if (body.some((token) => token.kind === "parameter")) return { ok: false, reason: "unsupplied_parameter" };
  const first = keyword(0);
  if (first === undefined || !FIRST.has(first)) return { ok: false, reason: "unsupported_syntax" };
  // Clause positions at depth 0: the last RETURN, and a LIMIT after it.
  let depth = 0;
  let lastReturn = -1;
  let finalLimit = -1;
  for (let position = 0; position < body.length; position += 1) {
    const token = body[position]!;
    if (token.kind === "punctuation") {
      if (token.text === "(" || token.text === "[" || token.text === "{") depth += 1;
      else if (token.text === ")" || token.text === "]" || token.text === "}") {
        depth -= 1;
        if (depth < 0) return { ok: false, reason: "unsupported_syntax" };
      }
      continue;
    }
    if (depth !== 0) continue;
    const word = keyword(position);
    if (word === "RETURN") { lastReturn = position; finalLimit = -1; }
    else if (word === "LIMIT" && lastReturn !== -1) finalLimit = position;
  }
  if (depth !== 0 || lastReturn === -1) return { ok: false, reason: "unsupported_syntax" };
  const start = body[0]!.start;
  const text = statement.slice(start, body[body.length - 1]!.end);
  if (finalLimit === -1) return { ok: true, statement: `${text}\nLIMIT ${maxRows + 1}`, limit: maxRows + 1 };
  const value = body[finalLimit + 1];
  if (value === undefined || finalLimit + 2 !== body.length || value.kind !== "word" || !/^[0-9]{1,7}$/.test(value.text)) {
    return { ok: false, reason: "unsupported_syntax" };
  }
  const limit = Number(value.text);
  if (limit > maxRows) return { ok: false, reason: "limit_too_large" };
  return { ok: true, statement: text, limit };
}

// ---------------------------------------------------------------------------------------------------
// The answerer
// ---------------------------------------------------------------------------------------------------

const DIALECT_NAMES: Record<GraphDialect, string> = { neo4j: "Neo4j", memgraph: "Memgraph", kuzu: "Kuzu", falkordb: "FalkorDB" };
// The answer call sees rows until their JSON reaches this many characters.
const ANSWER_ROWS_CHARS = 20_000;
// Fixed read-only introspection, run only when dialect is "neo4j" and no schema is given.
const INTROSPECTION = {
  labels: "CALL db.labels() YIELD label RETURN label ORDER BY label LIMIT 1000",
  relationshipTypes: "CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType ORDER BY relationshipType LIMIT 1000",
  nodeProperties: "CALL db.schema.nodeTypeProperties() YIELD nodeLabels, propertyName, propertyTypes RETURN nodeLabels, propertyName, propertyTypes LIMIT 1000",
  relationshipProperties: "CALL db.schema.relTypeProperties() YIELD relType, propertyName, propertyTypes RETURN relType, propertyName, propertyTypes LIMIT 1000"
} as const;
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/;

/** The fixed system prompt of the Cypher call. It names the database and holds the schema. */
export function graphQuestionPrompt(dialect: GraphDialect, schema: string, maxRows: number): string {
  return [
    `You write one read-only ${DIALECT_NAMES[dialect]} Cypher query that answers the user's question.`,
    "Use only the node labels, relationship types and properties in the schema below.",
    "Use only MATCH, OPTIONAL MATCH, WITH, WHERE, RETURN, ORDER BY, SKIP, LIMIT and UNWIND: no CALL, no procedures, no writes and no comments.",
    "Write literal values; there are no $parameters.",
    `At most ${maxRows} rows are read: aggregate in Cypher, and add ORDER BY and LIMIT when the question asks for the top rows. A LIMIT must be at most ${maxRows}.`,
    "Reply with the query only, in a ```cypher code block.",
    "",
    "Schema:",
    schema
  ].join("\n");
}

/** A field the caller's object holds itself; inherited fields read as absent. */
function own(value: unknown, key: string): unknown {
  return value !== null && (typeof value === "object" || typeof value === "function") && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}

/** The statement in a model reply: the first fenced block, whatever its language tag, or else the whole reply. */
function extractCypher(reply: string): string {
  const open = reply.indexOf("```");
  if (open === -1) return reply.trim();
  const lineEnd = reply.indexOf("\n", open + 3);
  if (lineEnd === -1) return "";
  const close = reply.indexOf("```", lineEnd + 1);
  return (close === -1 ? reply.slice(lineEnd + 1) : reply.slice(lineEnd + 1, close)).trim();
}

function replyText(response: unknown): string {
  const content = own(response, "content");
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (let index = 0; index < content.length; index += 1) {
    const part: unknown = Object.hasOwn(content, index) ? content[index] : undefined;
    const text = own(part, "type") === "text" ? own(part, "text") : undefined;
    if (typeof text === "string") out += text;
  }
  return out;
}

function addUsage(total: Map<string, number>, response: unknown): void {
  const usage = own(response, "usage");
  if (usage === null || typeof usage !== "object") return;
  for (const key of Object.keys(usage)) {
    const value = own(usage, key);
    if (typeof value === "number" && Number.isFinite(value)) total.set(key, (total.get(key) ?? 0) + value);
  }
}

// A function, so a check after an await is not narrowed away by an earlier one.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function aborted(attempts: number): GraphQuestionError {
  return new GraphQuestionError("aborted", "the question was cancelled", { attempts });
}

/** A cell as JSON: bigints become numbers (or strings past 2^53), dates ISO strings, unknowns null. Shared with the Cypher template retriever. */
export function jsonCell(value: unknown, depth = 0): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  if (typeof value !== "object" || depth >= 8) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) out.push(jsonCell(Object.hasOwn(value, index) ? value[index] : undefined, depth + 1));
    return out;
  }
  const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
  for (const key of Object.keys(value)) out[key] = jsonCell(own(value, key), depth + 1);
  return { ...out };
}

type Rows = { columns: string[]; rows: JsonValue[][] };

function asRows(value: unknown): Rows {
  const fields = own(value, "fields");
  const values = own(value, "values");
  if (Array.isArray(fields) && Array.isArray(values)) {
    const columns = fields.map((field) => typeof field === "string" ? field : String(field));
    const rows = values.filter((row): row is unknown[] => Array.isArray(row)).map((row) => columns.map((_, index) => jsonCell(Object.hasOwn(row, index) ? row[index] : undefined)));
    return { columns, rows };
  }
  const objects = own(value, "rows");
  if (!Array.isArray(objects)) return { columns: [], rows: [] };
  const columns: string[] = [];
  const seen = new Set<string>();
  const records = objects.filter((row): row is object => row !== null && typeof row === "object" && !Array.isArray(row));
  for (const row of records) for (const key of Object.keys(row)) if (!seen.has(key)) { seen.add(key); columns.push(key); }
  return { columns, rows: records.map((row) => columns.map((column) => jsonCell(own(row, column)))) };
}

/** The database's own status code when it gave one in a safe form; never its message. */
function errorCodeOf(error: unknown): string {
  const code = own(error, "code");
  return typeof code === "string" && ERROR_CODE.test(code) ? code : "database_error";
}

class Timeout extends Error {}

/**
 * Build a chain that answers questions from a graph database, like LangChain's `GraphCypherQAChain` and
 * LlamaIndex's `KnowledgeGraphQueryEngine`, without their write risk. Each `ask` makes one model call that
 * writes one Cypher statement from {@link graphQuestionPrompt} (the database, the schema and the question),
 * extracts it from a fenced or bare reply (replies over 20,000 characters are refused unread), checks it with
 * {@link checkReadOnlyCypher} and runs the checked statement, with no parameters, through the client's
 * `runRead` when it has one (a read transaction) and otherwise its `run`. Then, unless `answer` is false, one
 * more model call answers from the question, the statement and at most `maxRows` rows.
 *
 * - The schema is the `schema` option (text, or a function read once), or for `dialect: "neo4j"` read once per
 *   answerer with fixed read-only procedure calls (labels, relationship types and their properties). A failed
 *   read is tried again by the next question; cancelling a question does not stop a read other questions share.
 * - A refused statement never runs. A refused or failed statement uses one of `maxAttempts`; the next attempt's
 *   prompt carries the model's previous statement and a code only ({@link CypherRefusalCode}, or the error code
 *   the database gave), never the database's message or rows.
 * - It never writes on purpose, but the check is a conservative first line, not a sandbox, and
 *   `createNeo4jQueryClient` has no read mode: give the client a database user that can only read what the
 *   model may see.
 * - Failures are {@link GraphQuestionError}s; model provider errors other than cancellation propagate as they are.
 *
 * @example
 * ```ts
 * const qa = createGraphQuestionAnswerer({ client: createNeo4jQueryClient({ url }), model });
 * const { cypher, rows, answer } = await qa.ask("Who works at Acme?");
 * ```
 */
export function createGraphQuestionAnswerer(options: GraphQuestionAnswererOptions): GraphQuestionAnswerer {
  if (options === null || typeof options !== "object") throw new TypeError("options must be an object");
  const client = own(options, "client");
  if (client === null || typeof client !== "object") throw new TypeError("client must be a graph client with run(statement, parameters)");
  const run = ownField(client, "run");
  if (typeof run !== "function") throw new TypeError("client.run must be a function");
  const runRead = ownField(client, "runRead");
  if (runRead !== undefined && typeof runRead !== "function") throw new TypeError("client.runRead must be a function when given");
  const provider = own(options, "model");
  if (provider === null || typeof provider !== "object") throw new TypeError("model must be a model provider");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") throw new TypeError("model.generate must be a function");
  const modelOption = own(options, "modelId") ?? ownField(provider, "id");
  if (typeof modelOption !== "string" || modelOption.trim() === "") throw new TypeError("modelId must be a non-empty string");
  const modelId = modelOption;
  const dialect = own(options, "dialect") ?? "neo4j";
  if (typeof dialect !== "string" || !Object.hasOwn(DIALECT_NAMES, dialect)) throw new TypeError("dialect must be neo4j, memgraph, kuzu or falkordb");
  const graphDialect = dialect as GraphDialect;
  const schemaOption = own(options, "schema");
  if (schemaOption !== undefined && typeof schemaOption !== "string" && typeof schemaOption !== "function") {
    throw new TypeError("schema must be a string or a function that returns one");
  }
  if (schemaOption === undefined && graphDialect !== "neo4j") throw new TypeError(`schema is required for ${graphDialect}: only neo4j can read its own schema`);
  const maxRows = boundedInteger(own(options, "maxRows"), "maxRows", 50, 1, 1_000);
  const maxAttempts = boundedInteger(own(options, "maxAttempts"), "maxAttempts", 2, 1, 5);
  const timeoutMs = boundedInteger(own(options, "timeoutMs"), "timeoutMs", 30_000, 0, 2_147_483_647);
  const maxSchemaChars = boundedInteger(own(options, "maxSchemaChars"), "maxSchemaChars", 30_000, 1, Number.MAX_SAFE_INTEGER);
  const answerOption = own(options, "answer") ?? true;
  if (typeof answerOption !== "boolean") throw new TypeError("answer must be a boolean");
  const runner = (typeof runRead === "function" ? runRead : run) as (statement: string, parameters: Record<string, unknown>) => unknown;

  /** One database call, bounded by the deadline and the signal. */
  const query = async (statement: string, signal: AbortSignal | undefined): Promise<unknown> => {
    if (isAborted(signal)) throw new Error("aborted");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.resolve(Reflect.apply(runner, client, [statement, {}]));
      const bounded = timeoutMs === 0 ? work : Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Timeout("timeout")), timeoutMs);
      })]);
      return await promiseWithAbort(bounded, signal, () => new Error("aborted"));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const introspect = async (): Promise<string> => {
    const list = (result: unknown) => asRows(result).rows.map((row) => row[0]).filter((cell): cell is string => typeof cell === "string");
    const labels = list(await query(INTROSPECTION.labels, undefined));
    const types = list(await query(INTROSPECTION.relationshipTypes, undefined));
    const lines = [`Node labels: ${labels.length === 0 ? "(none)" : labels.join(", ")}`, `Relationship types: ${types.length === 0 ? "(none)" : types.join(", ")}`];
    // Property procedures differ between versions: without them the schema still names labels and types.
    const properties = async (statement: string, heading: string, owner: (cell: JsonValue) => string) => {
      let result: unknown;
      try { result = await query(statement, undefined); } catch { return; }
      const byOwner = new Map<string, string[]>();
      for (const [ownerCell, name, typesCell] of asRows(result).rows) {
        if (typeof name !== "string") continue;
        const key = owner(ownerCell ?? null);
        const typeText = Array.isArray(typesCell) ? typesCell.filter((type) => typeof type === "string").join(" | ") : "";
        const entry = typeText === "" ? name : `${name} (${typeText})`;
        byOwner.set(key, [...(byOwner.get(key) ?? []), entry]);
      }
      if (byOwner.size === 0) return;
      lines.push(`${heading}:`);
      for (const [key, entries] of byOwner) lines.push(`  ${key}: ${entries.join(", ")}`);
    };
    await properties(INTROSPECTION.nodeProperties, "Node properties", (cell) => Array.isArray(cell) ? cell.filter((label) => typeof label === "string").join(":") : String(cell));
    await properties(INTROSPECTION.relationshipProperties, "Relationship properties", (cell) => typeof cell === "string" ? cell.replace(/^:/, "").replaceAll("`", "") : String(cell));
    return lines.join("\n");
  };
  let schemaRead: Promise<string> | undefined;
  const readSchema = async (): Promise<string> => {
    let text: unknown;
    try {
      text = typeof schemaOption === "string" ? schemaOption
        : typeof schemaOption === "function" ? await (schemaOption as () => Promise<string>)() : await introspect();
    } catch {
      throw new GraphQuestionError("schema_error", "the schema could not be read", { attempts: 0 });
    }
    if (typeof text !== "string") throw new GraphQuestionError("schema_error", "the schema function did not return a string", { attempts: 0 });
    if (text.length > maxSchemaChars) throw new GraphQuestionError("schema_too_large", `the schema is longer than maxSchemaChars (${maxSchemaChars})`, { attempts: 0 });
    return text;
  };
  const schema = (signal: AbortSignal | undefined): Promise<string> => {
    schemaRead ??= readSchema().catch((error: unknown) => { schemaRead = undefined; throw error; });
    return promiseWithAbort(schemaRead, signal, () => new Error("aborted")).catch((error: unknown) => {
      if (isAborted(signal)) throw aborted(0);
      throw error;
    });
  };

  const callModel = async (instructions: string, messages: Message[], signal: AbortSignal | undefined, usage: Map<string, number>, attempts: number) => {
    if (isAborted(signal)) throw aborted(attempts);
    const agent: AgentSpec = { id: "omega-graph-question-answerer", name: "Graph question answerer", model: modelId, instructions };
    const request: ModelRequest = {
      agent, messages: [{ role: "system", content: instructions }, ...messages],
      tools: [], modalities: ["text"], ...(signal === undefined ? {} : { signal })
    };
    let response: unknown;
    try {
      const work: Promise<unknown> = Promise.resolve(Reflect.apply(generate, provider, [request]));
      response = await promiseWithAbort(work, signal, () => new Error("aborted"));
    } catch (error) {
      if (isAborted(signal)) throw aborted(attempts);
      throw error;
    }
    if (isAborted(signal)) throw aborted(attempts);
    addUsage(usage, response);
    return replyText(response);
  };

  return {
    async ask(question, callOptions) {
      if (typeof question !== "string" || question.trim() === "") throw new TypeError("question must be a non-empty string");
      const signal = own(callOptions, "signal") as AbortSignal | undefined;
      if (isAborted(signal)) throw aborted(0);
      const schemaText = await schema(signal);
      const instructions = graphQuestionPrompt(graphDialect, schemaText, maxRows);
      const usage = new Map<string, number>();
      const messages: Message[] = [{ role: "user", content: `Question: ${question}` }];
      let attempts = 0;
      let failure: GraphQuestionError | undefined;
      for (;;) {
        attempts += 1;
        const reply = await callModel(instructions, messages, signal, usage, attempts - 1);
        const cypher = reply.length > MAX_REPLY_CHARS ? undefined : extractCypher(reply);
        const verdict: CypherCheckResult = cypher === undefined ? { ok: false, reason: "too_long" } : checkReadOnlyCypher(cypher, { maxRows });
        let feedback = "That query failed. Write a corrected query.";
        if (!verdict.ok) {
          failure = new GraphQuestionError("refused", `the model's statement was refused (${verdict.reason})`, { attempts, refusal: verdict.reason });
          feedback = `That query was refused before it ran (reason: ${verdict.reason}${verdict.reason === "limit_too_large" ? `; a LIMIT must be at most ${maxRows}` : ""}). ` +
            "Write one read-only query using only MATCH, OPTIONAL MATCH, WITH, WHERE, RETURN, ORDER BY, SKIP, LIMIT and UNWIND, with literal values and no parameters.";
        } else {
          let result: Rows | undefined;
          try {
            result = asRows(await query(verdict.statement, signal));
          } catch (error) {
            if (isAborted(signal)) throw aborted(attempts);
            const errorCode = error instanceof Timeout ? "timeout" : errorCodeOf(error);
            failure = new GraphQuestionError("query_error", "the database rejected the statement", { attempts, errorCode });
            feedback = `That query failed (error code: ${errorCode}). Write a corrected query.`;
          }
          if (result !== undefined) {
            if (isAborted(signal)) throw aborted(attempts);
            const truncated = result.rows.length > maxRows;
            const rows = truncated ? result.rows.slice(0, maxRows) : result.rows;
            let answer: string | undefined;
            if (answerOption) {
              let shown = rows.length;
              while (shown > 0 && JSON.stringify(rows.slice(0, shown)).length > ANSWER_ROWS_CHARS) shown = Math.floor(shown / 2);
              const omitted = rows.length - shown + (truncated ? 1 : 0);
              answer = (await callModel(
                "Answer the user's question from the query result only. If the result has no rows, say that nothing matched. Do not invent values that are not in the result.",
                [{ role: "user", content: [
                  `Question: ${question}`, "", "Cypher:", verdict.statement, "", `Columns: ${JSON.stringify(result.columns)}`,
                  `Rows: ${JSON.stringify(rows.slice(0, shown))}`, ...(omitted > 0 ? ["(More rows exist that are not shown.)"] : [])
                ].join("\n") }], signal, usage, attempts)).trim();
            }
            const total = usage.size > 0 ? Object.fromEntries(usage) as ModelUsage : undefined;
            return {
              cypher: verdict.statement, columns: result.columns, rows, truncated, attempts,
              ...(answer === undefined ? {} : { answer }), ...(total === undefined ? {} : { usage: total })
            };
          }
        }
        if (attempts >= maxAttempts || failure === undefined) {
          if (maxAttempts === 1 || failure === undefined) throw failure ?? new GraphQuestionError("query_error", "the database rejected the statement", { attempts, errorCode: "database_error" });
          throw new GraphQuestionError("attempts_exhausted", `no statement succeeded in ${attempts} attempts`, {
            attempts, lastFailure: failure.code === "refused" ? "refused" : "query_error",
            ...(failure.refusal === undefined ? {} : { refusal: failure.refusal }),
            ...(failure.errorCode === undefined ? {} : { errorCode: failure.errorCode })
          });
        }
        messages.push({ role: "assistant", content: cypher === undefined || cypher === "" ? "(no statement)" : cypher }, { role: "user", content: feedback });
      }
    }
  };
}
