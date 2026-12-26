import { createBM25Retriever, type Retriever } from "./bm25-retriever.js";
import { createSqlTools, SqlConnectorError, type SqlConnectorErrorCode, type SqlDialect, type SqlQueryClient } from "./connectors/sql.js";
import { ownField } from "./own-fields.js";
import {
  createSqlQuestionAnswerer, type SqlQuestionAnswer, type SqlQuestionAnswererOptions
} from "./sql-question-answering.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { JsonValue, ModelProvider, ToolDefinition, ToolExecutionContext } from "./types.js";
import type { Doc, VectorStore } from "./vector-store.js";

/** One table or view as the table index sees it, like LlamaIndex's `SQLTableSchema`. */
export interface SqlTableSchema {
  /** The table or view name, 1 to 128 characters. */
  readonly name: string;
  /** The Postgres schema, 1 to 128 characters; absent for SQLite. */
  readonly schema?: string;
  /** What the table holds, in words, up to 2,000 characters. It is indexed with the name and columns. */
  readonly context?: string;
  /** At most 500 column descriptions of up to 200 characters each, such as `"total real not null"`. */
  readonly columns?: readonly string[];
}

/** Why a table-retrieval call failed. */
export type SqlTableRetrievalErrorCode = "invalid_option" | "no_tables" | "too_large" | "schema_read_failed" | "store_failed" | "aborted";

/** The step that failed: reading the catalog, building the index or retrieving tables for a question. */
export type SqlTableRetrievalStage = "read_schema" | "index" | "retrieve";

/**
 * A payload-free table-retrieval failure. It holds a code, a stage and counts only: never the
 * question, a table or column name, a context string, a statement or row data.
 */
export class SqlTableRetrievalError extends Error {
  /** What went wrong. */
  readonly code: SqlTableRetrievalErrorCode;
  /** The step that failed. */
  readonly stage: SqlTableRetrievalStage;
  /** A size: the tables or characters over a limit, or the tables in an index; absent when none applies. */
  readonly count?: number;
  /** For `schema_read_failed`: the SQL tool's error code, such as `database_error`. */
  readonly errorCode?: SqlConnectorErrorCode;
  /** For `schema_read_failed`: the SQLSTATE the database reported, when it reported one. */
  readonly sqlState?: string;

  /** Build an error from a code, a fixed reason and the stage. */
  constructor(code: SqlTableRetrievalErrorCode, reason: string, details: {
    stage: SqlTableRetrievalStage;
    count?: number;
    errorCode?: SqlConnectorErrorCode;
    sqlState?: string;
  }) {
    super(`${code}: ${reason}`);
    this.name = "SqlTableRetrievalError";
    this.code = code;
    this.stage = details.stage;
    if (details.count !== undefined) this.count = details.count;
    if (details.errorCode !== undefined) this.errorCode = details.errorCode;
    if (details.sqlState !== undefined) this.sqlState = details.sqlState;
  }
}

// Limits from the contract of this module.
const MAX_TABLES = 10_000;
const MAX_NAME_CHARS = 128;
const MAX_CONTEXT_CHARS = 2_000;
const MAX_COLUMNS = 500;
const MAX_COLUMN_CHARS = 200;
const MAX_DOC_CHARS = 8_000;
const MAX_TOP_K = 50;
const DEFAULT_TOP_K = 5;
const BM25_K = 50;
// The longest question the index itself takes; engines apply their own, smaller `maxQuestionChars`.
const MAX_INDEX_QUESTION_CHARS = 100_000;
// The longest per-call deadline `createSqlTools` takes.
const MAX_TIMEOUT_MS = 2_147_483_647;

// The helpers `own`, `bounded`, `names` and `asResult` below are copied from sql-question-answering.ts, where they are private.

/** A field the caller's object holds itself; inherited fields read as absent. */
function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function invalid(reason: string, stage: SqlTableRetrievalStage): SqlTableRetrievalError {
  return new SqlTableRetrievalError("invalid_option", reason, { stage });
}

function bounded(value: unknown, name: string, fallback: number, min: number, max: number, stage: SqlTableRetrievalStage): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer from ${min} to ${max}`, stage);
  }
  return value;
}

function names(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid(`${name} must be an array of table names`, "read_schema");
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof entry !== "string" || entry.trim() === "") throw invalid(`${name} must hold non-empty strings`, "read_schema");
    out.push(entry.toLowerCase());
  }
  return out;
}

type Result = { columns: string[]; rows: JsonValue[][]; truncated: boolean };

function asResult(value: unknown): Result {
  const columns = own(value, "columns");
  const rows = own(value, "rows");
  return {
    columns: Array.isArray(columns) ? columns.filter((column): column is string => typeof column === "string") : [],
    rows: Array.isArray(rows) ? rows.filter((row): row is JsonValue[] => Array.isArray(row)) : [],
    truncated: own(value, "truncated") === true
  };
}

// A function, so a check after an await is not narrowed away by an earlier one.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function aborted(stage: SqlTableRetrievalStage): SqlTableRetrievalError {
  return new SqlTableRetrievalError("aborted", "the call was cancelled", { stage });
}

function signalOf(options: unknown): AbortSignal | undefined {
  const signal = own(options, "signal");
  if (signal === undefined) return undefined;
  if (typeof AbortSignal === "undefined" || !(signal instanceof AbortSignal)) throw invalid("signal must be an AbortSignal", "retrieve");
  return signal;
}

function dialectOf(options: unknown, stage: SqlTableRetrievalStage): SqlDialect {
  const dialect = own(options, "dialect") ?? "postgres";
  if (dialect !== "postgres" && dialect !== "sqlite") throw invalid("dialect must be postgres or sqlite", stage);
  return dialect;
}

function clientOf(options: unknown, stage: SqlTableRetrievalStage): SqlQueryClient {
  const client = own(options, "client");
  if (client === null || typeof client !== "object" || typeof ownField(client, "query") !== "function") {
    throw invalid("client must be an object with a query function", stage);
  }
  return client as SqlQueryClient;
}

function qualifiedName(table: { readonly name: string; readonly schema?: string | undefined }): string {
  return table.schema === undefined ? table.name : `${table.schema}.${table.name}`;
}

function checkedText(value: unknown, what: string, min: number, max: number, stage: SqlTableRetrievalStage): string {
  if (typeof value !== "string" || value.length < min || value.length > max) throw invalid(`${what} must be a string of ${min} to ${max} characters`, stage);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Reading table schemas

/** Options for {@link readSqlTableSchemas}. Only own fields are read; inherited fields are ignored. */
export interface ReadSqlTableSchemasOptions {
  /** The database client, as for `createSqlTools`. */
  readonly client: SqlQueryClient;
  /** The database dialect. Defaults to `"postgres"`. */
  readonly dialect?: SqlDialect;
  /** Only these tables and views are read. Names match `table` or, for Postgres, `schema.table`, without regard to case. */
  readonly includeTables?: readonly string[];
  /** These tables and views are skipped, matched like {@link includeTables}. */
  readonly excludeTables?: readonly string[];
  /** The most tables to read, 1 to 10,000. Defaults to 2,000; more tables fail with `too_large`. */
  readonly maxTables?: number;
  /** The deadline per database call in milliseconds, 0 to 2,147,483,647. Defaults to 30,000; zero disables it. */
  readonly timeoutMs?: number;
  /** Stops the read before its next database call. */
  readonly signal?: AbortSignal;
}

/**
 * Read the name and columns of every table and view, for {@link createSqlTableIndex}. It uses only the
 * read-only `sql_list_tables` and `sql_describe_table` tools and reads no rows. Context strings are not
 * in the catalog: add them to the result before indexing. Failures are {@link SqlTableRetrievalError}s.
 */
export async function readSqlTableSchemas(options: ReadSqlTableSchemasOptions): Promise<SqlTableSchema[]> {
  if (options === null || typeof options !== "object") throw invalid("options must be an object", "read_schema");
  const client = clientOf(options, "read_schema");
  const dialect = dialectOf(options, "read_schema");
  const include = names(own(options, "includeTables"), "includeTables");
  const exclude = names(own(options, "excludeTables"), "excludeTables");
  const maxTables = bounded(own(options, "maxTables"), "maxTables", 2_000, 1, MAX_TABLES, "read_schema");
  const timeoutMs = bounded(own(options, "timeoutMs"), "timeoutMs", 30_000, 0, MAX_TIMEOUT_MS, "read_schema");
  const signal = signalOf(options);
  const tools = createSqlTools({
    client, dialect, allowWrites: false, readOnlyTransaction: true, maxRows: Math.max(maxTables + 1, MAX_COLUMNS + 1), timeoutMs
  });
  const tool = (suffix: string): ToolDefinition => tools.find((candidate) => candidate.name === `sql_${suffix}`)!;
  const listTables = tool("list_tables");
  const describeTable = tool("describe_table");
  const context = (signal === undefined ? {} : { signal }) as unknown as ToolExecutionContext;
  const failed = (error: unknown): SqlTableRetrievalError => {
    if (error instanceof SqlTableRetrievalError) return error;
    if (isAborted(signal) || (error instanceof SqlConnectorError && error.code === "aborted")) return aborted("read_schema");
    const connector = error instanceof SqlConnectorError ? error : undefined;
    return new SqlTableRetrievalError("schema_read_failed", "the table schemas could not be read", {
      stage: "read_schema",
      ...(connector === undefined ? {} : { errorCode: connector.code }),
      ...(connector?.sqlState === undefined ? {} : { sqlState: connector.sqlState })
    });
  };
  try {
    if (isAborted(signal)) throw aborted("read_schema");
    const listed = asResult(await listTables.execute({}, context));
    const wanted: { name: string; schema?: string }[] = [];
    for (const row of listed.rows) {
      const [schema, name] = dialect === "postgres" ? row : [null, ...row];
      if (typeof name !== "string") continue;
      const schemaName = typeof schema === "string" ? schema : undefined;
      const qualified = qualifiedName({ name, ...(schemaName === undefined ? {} : { schema: schemaName }) });
      const matches = (set: readonly string[]) => set.includes(name.toLowerCase()) || set.includes(qualified.toLowerCase());
      if ((include !== undefined && !matches(include)) || (exclude !== undefined && matches(exclude))) continue;
      wanted.push({ name, ...(schemaName === undefined ? {} : { schema: schemaName }) });
    }
    if (listed.truncated || wanted.length > maxTables) {
      throw new SqlTableRetrievalError("too_large", `there are more than maxTables (${maxTables}) tables`, { stage: "read_schema", count: wanted.length });
    }
    const out: SqlTableSchema[] = [];
    for (const table of wanted) {
      if (isAborted(signal)) throw aborted("read_schema");
      const described = asResult(await describeTable.execute(
        table.schema === undefined ? { table: table.name } : { table: table.name, schema: table.schema }, context));
      const columns = described.rows.slice(0, MAX_COLUMNS).map((column) => {
        const [columnName, dataType, third, , pk] = column;
        const flag = dialect === "postgres"
          ? (third === "NO" ? " not null" : "")
          : (typeof pk === "number" && pk > 0 ? " primary key" : third === 1 ? " not null" : "");
        return textStart(`${String(columnName)} ${String(dataType)}${flag}`, MAX_COLUMN_CHARS);
      });
      out.push({ ...table, columns });
    }
    return out;
  } catch (error) {
    throw failed(error);
  }
}

// ---------------------------------------------------------------------------------------------
// The table index

/** A table the index found for a question. */
export interface SqlTableMatch {
  /** `schema.name`, or `name` without a schema; pass it to `includeTables`. */
  readonly qualified: string;
  /** The table name. */
  readonly name: string;
  /** The schema, when the table has one. */
  readonly schema?: string;
  /** The index's relevance score, when it reports one. */
  readonly score?: number;
}

/** Options for {@link createSqlTableIndex}. Only own fields are read; inherited fields are ignored. */
export interface SqlTableIndexOptions {
  /** One entry per table, 1 to 10,000; qualified names must be unique without regard to case. */
  readonly tables: readonly SqlTableSchema[];
  /**
   * Where the table documents go. They are added with `addDocuments` and found with
   * `similaritySearch(question, topK)`. Without it, an in-memory BM25 index is built once.
   */
  readonly store?: VectorStore;
}

/** Options for {@link SqlTableIndex.retrieve}. */
export interface SqlTableRetrieveOptions {
  /** How many tables to return, 1 to 50. Defaults to 5. */
  readonly topK?: number;
  /** Stops retrieval before the store call. */
  readonly signal?: AbortSignal;
}

/** An index of table schemas, like LlamaIndex's `ObjectIndex` over `SQLTableSchema`s. */
export interface SqlTableIndex {
  /** How many tables the index holds. */
  readonly size: number;
  /**
   * The most relevant tables for `question`, best first. Fails with `no_tables` when the question has no
   * words or the index finds nothing, and with `too_large` for a question over 100,000 characters.
   */
  retrieve(question: string, options?: SqlTableRetrieveOptions): Promise<SqlTableMatch[]>;
}

type Entry = { readonly name: string; readonly schema?: string; readonly qualified: string };

function validateTables(value: unknown): { entries: Entry[]; docs: Doc[] } {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TABLES) {
    throw invalid(`tables must be an array of 1 to ${MAX_TABLES} tables`, "index");
  }
  const seen = new Set<string>();
  const entries: Entry[] = [];
  const docs: Doc[] = [];
  for (let position = 0; position < value.length; position += 1) {
    const table: unknown = Object.hasOwn(value, position) ? value[position] : undefined;
    if (table === null || typeof table !== "object") throw invalid("each table must be an object", "index");
    const name = checkedText(own(table, "name"), "table name", 1, MAX_NAME_CHARS, "index");
    const schemaValue = own(table, "schema");
    const schema = schemaValue === undefined ? undefined : checkedText(schemaValue, "table schema", 1, MAX_NAME_CHARS, "index");
    const contextValue = own(table, "context");
    const context = contextValue === undefined ? undefined : checkedText(contextValue, "table context", 0, MAX_CONTEXT_CHARS, "index");
    const columnsValue = own(table, "columns");
    const columns: string[] = [];
    if (columnsValue !== undefined) {
      if (!Array.isArray(columnsValue) || columnsValue.length > MAX_COLUMNS) throw invalid(`columns must be an array of at most ${MAX_COLUMNS} strings`, "index");
      for (let at = 0; at < columnsValue.length; at += 1) {
        const column: unknown = Object.hasOwn(columnsValue, at) ? columnsValue[at] : undefined;
        columns.push(checkedText(column, "a column", 0, MAX_COLUMN_CHARS, "index"));
      }
    }
    const qualified = qualifiedName({ name, ...(schema === undefined ? {} : { schema }) });
    const key = qualified.toLowerCase();
    if (seen.has(key)) throw invalid("table names must be unique", "index");
    seen.add(key);
    entries.push({ name, ...(schema === undefined ? {} : { schema }), qualified });
    const text = textStart([`Table ${qualified}`, `Columns: ${columns.join("; ")}`, `Context: ${context ?? ""}`].join("\n"), MAX_DOC_CHARS);
    docs.push({
      id: key, pageContent: text,
      metadata: { table: name, ...(schema === undefined ? {} : { schema }), qualified }
    });
  }
  return { entries, docs };
}

function hasWords(text: string): boolean {
  // Callers cap the length first.
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Index table schemas so the tables a question needs can be found by it, like LlamaIndex's
 * `ObjectIndex` of `SQLTableSchema`. Each table is one document (name, columns and `context`, never
 * row data). Without a `store` the index is an in-memory BM25 index over those documents; with one,
 * the documents are added once and every retrieval is a `similaritySearch`. Results are mapped back
 * to tables by document id, never by reading the text.
 */
export async function createSqlTableIndex(options: SqlTableIndexOptions): Promise<SqlTableIndex> {
  if (options === null || typeof options !== "object") throw invalid("options must be an object", "index");
  const { entries, docs } = validateTables(own(options, "tables"));
  const store = own(options, "store") as VectorStore | undefined;
  if (store !== undefined && (store === null || typeof store !== "object" || typeof ownField(store, "addDocuments") !== "function"
    || typeof ownField(store, "similaritySearch") !== "function")) {
    throw invalid("store must be a vector store", "index");
  }
  const byId = new Map<string, Entry>(entries.map((entry) => [entry.qualified.toLowerCase(), entry]));
  let bm25: Retriever | undefined;
  if (store === undefined) {
    bm25 = createBM25Retriever(docs, { k: Math.min(BM25_K, docs.length) });
  } else {
    try {
      await store.addDocuments(docs, { ids: docs.map((doc) => doc.id!) });
    } catch {
      throw new SqlTableRetrievalError("store_failed", "the vector store could not index the tables", { stage: "index", count: docs.length });
    }
  }
  const entryOf = (doc: unknown): Entry | undefined => {
    const id = own(doc, "id");
    if (typeof id === "string" && byId.has(id.toLowerCase())) return byId.get(id.toLowerCase());
    const qualified = own(own(doc, "metadata"), "qualified");
    return typeof qualified === "string" ? byId.get(qualified.toLowerCase()) : undefined;
  };
  return {
    size: entries.length,
    async retrieve(question, retrieveOptions) {
      const topK = bounded(own(retrieveOptions, "topK"), "topK", DEFAULT_TOP_K, 1, MAX_TOP_K, "retrieve");
      const signal = signalOf(retrieveOptions);
      if (typeof question !== "string") throw invalid("question must be a string", "retrieve");
      if (question.length > MAX_INDEX_QUESTION_CHARS) {
        throw new SqlTableRetrievalError("too_large", "the question is too long", { stage: "retrieve", count: question.length });
      }
      if (isAborted(signal)) throw aborted("retrieve");
      if (!hasWords(question)) throw new SqlTableRetrievalError("no_tables", "the question has no words to search for", { stage: "retrieve" });
      let found: unknown[];
      try {
        const work: Promise<unknown[]> = store === undefined
          ? bm25!.invoke(question)
          : Promise.resolve(Reflect.apply(ownField(store, "similaritySearch") as (...args: unknown[]) => unknown, store, [question, topK]) as Promise<unknown[]>);
        found = await promiseWithAbort(work, signal, () => new Error("aborted"));
      } catch {
        if (isAborted(signal)) throw aborted("retrieve");
        throw new SqlTableRetrievalError("store_failed", "the table search failed", { stage: "retrieve" });
      }
      if (isAborted(signal)) throw aborted("retrieve");
      const out: SqlTableMatch[] = [];
      const taken = new Set<Entry>();
      for (const doc of Array.isArray(found) ? found : []) {
        const entry = entryOf(doc);
        if (entry === undefined || taken.has(entry)) continue;
        taken.add(entry);
        out.push({ qualified: entry.qualified, name: entry.name, ...(entry.schema === undefined ? {} : { schema: entry.schema }) });
        if (out.length >= topK) break;
      }
      if (out.length === 0) throw new SqlTableRetrievalError("no_tables", "no table matched the question", { stage: "retrieve" });
      return out;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The query engine

/** Options for {@link createSqlTableRetrieverQueryEngine}. Only own fields are read; inherited fields are ignored. */
export interface SqlTableRetrieverQueryEngineOptions {
  /** The database client, as for `createSqlQuestionAnswerer`. */
  readonly client: SqlQueryClient;
  /** The database dialect. Defaults to `"postgres"`. */
  readonly dialect?: SqlDialect;
  /** The model provider that writes the SQL and the answer. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /**
   * The table index. Without it, one is built on the first `ask` from the database's own tables with
   * BM25, once per engine; a failed build is tried again by the next `ask`. That build reads at most
   * 2,000 tables: for a larger catalog, build the index with {@link readSqlTableSchemas} and
   * {@link createSqlTableIndex} and pass it here.
   */
  readonly index?: SqlTableIndex;
  /** Context text by qualified table name (matched without regard to case), for the default index only. */
  readonly tableContext?: Readonly<Record<string, string>>;
  /** Tables retrieved per question, 1 to 50. Defaults to 5. */
  readonly topK?: number;
  /** The longest question in characters, 1 to 100,000. Defaults to 8,000. */
  readonly maxQuestionChars?: number;
  /** Passed to `createSqlQuestionAnswerer`: sample rows per table, 0 to 10. */
  readonly sampleRows?: number;
  /** Passed to `createSqlQuestionAnswerer`: the most rows a result keeps. */
  readonly maxRows?: number;
  /** Passed to `createSqlQuestionAnswerer`: SQL attempts per question. */
  readonly maxAttempts?: number;
  /** Passed to `createSqlQuestionAnswerer` and to the default index's catalog read: the deadline per database call in milliseconds. */
  readonly timeoutMs?: number;
  /** Make one more model call that answers from the rows. Defaults to true. */
  readonly answer?: boolean;
  /** Passed to `createSqlQuestionAnswerer`: the largest schema prompt in characters. */
  readonly maxSchemaChars?: number;
}

/** What {@link SqlTableRetrieverQueryEngine.ask} resolves to: the chain's answer and the tables it used. */
export type SqlTableRetrievalAnswer = SqlQuestionAnswer & {
  /** The qualified names of the retrieved tables the SQL prompt was limited to, best first. */
  readonly tables: readonly string[];
};

/** A text-to-SQL chain that retrieves the relevant tables for each question first. */
export interface SqlTableRetrieverQueryEngine {
  /** Retrieve the tables for `question`, then write, run and (unless `answer` is false) answer it from them. */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<SqlTableRetrievalAnswer>;
}

/**
 * Build a chain like LlamaIndex's `SQLTableRetrieverQueryEngine`: each `ask` retrieves the top-k tables
 * for the question from a {@link SqlTableIndex}, then runs `createSqlQuestionAnswerer` with
 * `includeTables` set to those tables, so the schema prompt holds only them. That keeps a schema larger
 * than `maxSchemaChars` answerable. On Postgres, tables go as `schema.table`.
 *
 * `includeTables` shapes the prompt only; it is not access control. Give the client a database role that
 * can read only what the model may see. A {@link SqlQuestionError} from the inner chain passes through
 * unchanged; other failures are {@link SqlTableRetrievalError}s.
 */
export function createSqlTableRetrieverQueryEngine(options: SqlTableRetrieverQueryEngineOptions): SqlTableRetrieverQueryEngine {
  if (options === null || typeof options !== "object") throw invalid("options must be an object", "retrieve");
  const client = clientOf(options, "retrieve");
  const dialect = dialectOf(options, "retrieve");
  const model = own(options, "model");
  if (model === null || typeof model !== "object") throw invalid("model must be a model provider", "retrieve");
  const topK = bounded(own(options, "topK"), "topK", DEFAULT_TOP_K, 1, MAX_TOP_K, "retrieve");
  const maxQuestionChars = bounded(own(options, "maxQuestionChars"), "maxQuestionChars", 8_000, 1, MAX_INDEX_QUESTION_CHARS, "retrieve");
  const answerOption = own(options, "answer");
  if (answerOption !== undefined && answerOption !== true && answerOption !== false) {
    throw new TypeError("createSqlTableRetrieverQueryEngine: answer must be true or false.");
  }
  const answer = answerOption ?? true;
  const customIndex = own(options, "index") as SqlTableIndex | undefined;
  if (customIndex !== undefined && (customIndex === null || typeof customIndex !== "object" || typeof ownField(customIndex, "retrieve") !== "function")) {
    throw invalid("index must be a table index", "retrieve");
  }
  const contextOption = own(options, "tableContext");
  const tableContext = new Map<string, string>();
  if (contextOption !== undefined) {
    if (contextOption === null || typeof contextOption !== "object" || Array.isArray(contextOption)) throw invalid("tableContext must be an object", "retrieve");
    if (Object.keys(contextOption).length > MAX_TABLES) throw invalid(`tableContext must hold at most ${MAX_TABLES} entries`, "retrieve");
    for (const key of Object.keys(contextOption)) {
      const text = own(contextOption, key);
      tableContext.set(key.toLowerCase(), checkedText(text, "a table context", 0, MAX_CONTEXT_CHARS, "retrieve"));
    }
  }
  const passthrough: Record<string, unknown> = {};
  for (const key of ["modelId", "sampleRows", "maxRows", "maxAttempts", "timeoutMs", "maxSchemaChars"] as const) {
    const value = own(options, key);
    if (value !== undefined) passthrough[key] = value;
  }
  const inner = (includeTables?: readonly string[]) => createSqlQuestionAnswerer({
    client, dialect, model: model as ModelProvider, answer, ...passthrough,
    ...(includeTables === undefined ? {} : { includeTables })
  } as SqlQuestionAnswererOptions);
  // The inner chain checks its options; check them now, not at the first question.
  try {
    inner();
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw invalid("an option passed to the SQL chain is invalid", "retrieve");
    throw error;
  }

  // The default index is built once per engine and shared by concurrent questions, like the inner
  // chain's schema read. The build stops before its next database call when every question waiting
  // for it has been cancelled; a failed or stopped build is started again by the next question.
  const buildTimeoutMs = passthrough["timeoutMs"];
  type Build = { promise: Promise<SqlTableIndex>; controller: AbortController; waiters: number; settled: boolean };
  let build: Build | undefined;
  const startBuild = (): Build => {
    const controller = new AbortController();
    const state = { waiters: 0, settled: false };
    const promise: Promise<SqlTableIndex> = (async () => {
      const schemas = await readSqlTableSchemas({
        client, dialect, signal: controller.signal,
        ...(typeof buildTimeoutMs === "number" ? { timeoutMs: buildTimeoutMs } : {})
      });
      if (schemas.length === 0) throw new SqlTableRetrievalError("no_tables", "the database has no tables", { stage: "read_schema", count: 0 });
      const withContext = schemas.map((table) => {
        const text = tableContext.get(qualifiedName(table).toLowerCase());
        return text === undefined ? table : { ...table, context: text };
      });
      return createSqlTableIndex({ tables: withContext });
    })().catch((error: unknown) => {
      if (build !== undefined && build.promise === promise) build = undefined;
      throw error;
    });
    const current: Build = Object.assign(state, { promise, controller });
    promise.then(() => { current.settled = true; }, () => { current.settled = true; });
    return current;
  };
  const indexFor = (signal: AbortSignal | undefined): Promise<SqlTableIndex> => new Promise<SqlTableIndex>((resolve, reject) => {
    if (customIndex !== undefined) {
      resolve(customIndex);
      return;
    }
    build ??= startBuild();
    const current = build;
    current.waiters += 1;
    let done = false;
    const leave = (): boolean => {
      if (done) return false;
      done = true;
      current.waiters -= 1;
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const onAbort = () => {
      if (!leave()) return;
      if (current.waiters === 0 && !current.settled) {
        current.controller.abort();
        if (build === current) build = undefined;
      }
      reject(aborted("retrieve"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    current.promise.then((value) => { if (leave()) resolve(value); }, (error: unknown) => { if (leave()) reject(error); });
  });

  return {
    async ask(question, callOptions) {
      if (typeof question !== "string" || question.trim() === "") throw invalid("question must be a non-empty string", "retrieve");
      if (question.length > maxQuestionChars) {
        throw new SqlTableRetrievalError("too_large", `the question is longer than maxQuestionChars (${maxQuestionChars})`, { stage: "retrieve", count: question.length });
      }
      const signal = signalOf(callOptions);
      if (isAborted(signal)) throw aborted("retrieve");
      const index = await indexFor(signal);
      if (isAborted(signal)) throw aborted("retrieve");
      const matches = await index.retrieve(question, { topK, ...(signal === undefined ? {} : { signal }) });
      if (isAborted(signal)) throw aborted("retrieve");
      const tables = matches.map((match) => (dialect === "postgres" && match.schema === undefined && !match.qualified.includes(".")
        ? `public.${match.qualified}`
        : match.qualified));
      const result = await inner(tables).ask(question, signal === undefined ? {} : { signal });
      return { ...result, tables };
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The tool

/** Options for {@link sqlTableRetrievalTool}. */
export interface SqlTableRetrievalToolOptions {
  /** The tool name. Defaults to `"sql_find_tables"`. */
  readonly name?: string;
  /** Tables returned per call, 1 to 50. Defaults to 5. */
  readonly topK?: number;
}

/**
 * A read-only tool that lets an agent look up which tables are relevant to a question. It takes
 * `{ question }` and returns `{ tables }`, the qualified names, best first. It reads only the index.
 */
export function sqlTableRetrievalTool(index: SqlTableIndex, options: SqlTableRetrievalToolOptions = {}): ToolDefinition {
  if (index === null || typeof index !== "object" || typeof ownField(index, "retrieve") !== "function") throw invalid("index must be a table index", "retrieve");
  const name = own(options, "name") ?? "sql_find_tables";
  if (typeof name !== "string" || name.trim() === "") throw invalid("name must be a non-empty string", "retrieve");
  const topK = bounded(own(options, "topK"), "topK", DEFAULT_TOP_K, 1, MAX_TOP_K, "retrieve");
  return {
    name,
    description: "Find the database tables that are relevant to a question, best first. Returns qualified table names.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", description: "The question to find tables for." } },
      required: ["question"],
      additionalProperties: false
    },
    annotations: { readOnly: true, idempotent: true },
    execute: async (input, context) => {
      const question = own(input, "question");
      if (typeof question !== "string") throw invalid("question must be a string", "retrieve");
      const signal = context !== null && typeof context === "object" ? ownField(context, "signal") : undefined;
      const matches = await index.retrieve(question, { topK, ...(signal instanceof AbortSignal ? { signal } : {}) });
      return { tables: matches.map((match) => match.qualified) };
    }
  };
}
import { textStart } from "./society-text-cut.js";
