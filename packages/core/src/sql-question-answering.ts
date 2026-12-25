import { checkReadOnlySql, createSqlTools, SqlConnectorError, type SqlConnectorErrorCode, type SqlDialect, type SqlQueryClient } from "./connectors/sql.js";
import { ownField } from "./own-fields.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { AgentSpec, JsonValue, Message, ModelProvider, ModelRequest, ModelUsage, ToolDefinition, ToolExecutionContext } from "./types.js";

/** Options for {@link createSqlQuestionAnswerer}. Only own fields are read; inherited fields are ignored. */
export interface SqlQuestionAnswererOptions {
  /**
   * The database client, as for `createSqlTools`. Queries run only through its read-only path; for
   * Postgres, use one dedicated connection so that `BEGIN`, the query and `ROLLBACK` share it.
   */
  readonly client: SqlQueryClient;
  /** The database dialect. Defaults to `"postgres"`. */
  readonly dialect?: SqlDialect;
  /** The model provider that writes the SQL and the answer. */
  readonly model: ModelProvider;
  /** The model identifier sent with each request. Defaults to the provider's `id`. */
  readonly modelId?: string;
  /**
   * Only these tables and views appear in the schema prompt. Names match `table` or, for Postgres,
   * `schema.table`, without regard to case and without quotes. This shapes the prompt only; it is not access control (see {@link createSqlQuestionAnswerer}).
   */
  readonly includeTables?: readonly string[];
  /** These tables and views never appear in the schema prompt, matched like {@link includeTables}. */
  readonly excludeTables?: readonly string[];
  /** Sample rows shown per table in the schema prompt, 0 to 10. Defaults to 3; 0 shows none. */
  readonly sampleRows?: number;
  /** Most rows a result keeps, 1 to 1,000; `truncated` is set when the query returned more. Defaults to 50. */
  readonly maxRows?: number;
  /** SQL attempts per question, 1 to 5, counting refused and failed statements. Defaults to 2. */
  readonly maxAttempts?: number;
  /** Deadline per database call in milliseconds, as for `createSqlTools`. Defaults to 30,000; zero disables it. */
  readonly timeoutMs?: number;
  /** Make one more model call that answers from the rows. Defaults to true; false returns only the SQL and rows. */
  readonly answer?: boolean;
  /** The largest schema prompt, in characters, before `ask` rejects with `schema_too_large`. Defaults to 30,000. */
  readonly maxSchemaChars?: number;
}

/** What {@link SqlQuestionAnswerer.ask} resolves to. */
export interface SqlQuestionAnswer {
  /** The checked, read-only statement that ran. */
  readonly sql: string;
  /** The result's column names, in order. */
  readonly columns: readonly string[];
  /** At most `maxRows` rows, each an array of cells in column order. */
  readonly rows: readonly (readonly JsonValue[])[];
  /** True when the query returned more than `maxRows` rows. */
  readonly truncated: boolean;
  /** The model's answer from the rows; absent when `answer` is false. */
  readonly answer?: string;
  /** How many SQL attempts it took, refused ones included. */
  readonly attempts: number;
  /** Token usage of every model call, added up field by field; absent when no call reported any. */
  readonly usage?: ModelUsage;
}

/** A question-answering chain over one SQL database. */
export interface SqlQuestionAnswerer {
  /** Write one read-only query for `question`, run it and, unless `answer` is false, answer from its rows. */
  ask(question: string, options?: { readonly signal?: AbortSignal }): Promise<SqlQuestionAnswer>;
}

/** Why {@link SqlQuestionAnswerer.ask} failed. */
export type SqlQuestionErrorCode = "refused" | "sql_error" | "attempts_exhausted" | "schema_too_large" | "aborted";

/**
 * Why a generated statement was refused before it ran: `no_statement` (the reply held no SQL),
 * `multiple_statements`, `not_read_only` (a write, a session change or a function with side effects)
 * or `unsupported_syntax` (something the read-only check cannot read with certainty).
 */
export type SqlRefusalCode = "no_statement" | "multiple_statements" | "not_read_only" | "unsupported_syntax";

/**
 * A payload-free failure of {@link SqlQuestionAnswerer.ask}. It holds a code and counts only: never
 * the question, the statement, the database's message or row data.
 */
export class SqlQuestionError extends Error {
  /** What went wrong. With more than one attempt allowed, a run of failures ends as `attempts_exhausted`. */
  readonly code: SqlQuestionErrorCode;
  /** SQL attempts made before the failure. */
  readonly attempts: number;
  /** For `attempts_exhausted`: what the last attempt did, `refused` or `sql_error`. */
  readonly lastFailure?: "refused" | "sql_error";
  /** For a refusal: why the statement was refused. */
  readonly refusal?: SqlRefusalCode;
  /** For a database failure: the SQL tool's error code, such as `database_error` or `timeout`. */
  readonly errorCode?: SqlConnectorErrorCode;
  /** For a database failure: the SQLSTATE the database reported, when it reported one. */
  readonly sqlState?: string;

  /** Build an error from a code, a fixed reason and the attempt count. */
  constructor(code: SqlQuestionErrorCode, reason: string, details: {
    attempts: number;
    lastFailure?: "refused" | "sql_error";
    refusal?: SqlRefusalCode;
    errorCode?: SqlConnectorErrorCode;
    sqlState?: string;
  }) {
    super(`${code}: ${reason}`);
    this.name = "SqlQuestionError";
    this.code = code;
    this.attempts = details.attempts;
    if (details.lastFailure !== undefined) this.lastFailure = details.lastFailure;
    if (details.refusal !== undefined) this.refusal = details.refusal;
    if (details.errorCode !== undefined) this.errorCode = details.errorCode;
    if (details.sqlState !== undefined) this.sqlState = details.sqlState;
  }
}

const DIALECT_NAMES: Record<SqlDialect, string> = { postgres: "PostgreSQL", sqlite: "SQLite" };
// Sample cells longer than this are cut in the schema prompt.
const SAMPLE_CELL_CHARS = 80;
// The answer call sees rows until their JSON reaches this many characters.
const ANSWER_ROWS_CHARS = 20_000;
// The most tables the schema read lists; a larger catalog fails with `schema_too_large`.
const MAX_CATALOG_TABLES = 10_000;

/** A field the caller's object holds itself; inherited fields read as absent. */
function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function bounded(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function names(value: unknown, name: string): Set<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array of table names`);
  const out = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof entry !== "string" || entry.trim() === "") throw new TypeError(`${name} must hold non-empty strings`);
    // SQL folds unquoted names, so match without regard to case.
    out.add(entry.toLowerCase());
  }
  return out;
}

/** The fixed system prompt of the SQL call. It names the dialect and holds the schema. */
export function sqlQuestionPrompt(dialect: SqlDialect, schema: string, maxRows: number): string {
  return [
    `You write one read-only ${DIALECT_NAMES[dialect]} query that answers the user's question.`,
    "Use only the tables and columns in the schema below.",
    "Write exactly one SELECT or WITH statement: no comments, no other statements and nothing that changes data.",
    `At most ${maxRows} rows are read: aggregate in SQL, and add ORDER BY and LIMIT when the question asks for the top rows.`,
    "Reply with the SQL only, in a ```sql code block.",
    "",
    "Schema:",
    schema
  ].join("\n");
}

/** The statement in a model reply: the first fenced block, whatever its language tag, or else the whole reply. */
function extractSql(reply: string): string {
  const fenced = /```[^\n`]*\n([\s\S]*?)```/.exec(reply);
  return (fenced === null ? reply : fenced[1]!).trim();
}

function refusalCode(reason: string): SqlRefusalCode {
  // The check stops at a second statement with "only one statement is allowed"; "exactly one
  // statement is required" then means it found none, as for a reply of only comments or ";".
  if (reason === "exactly one statement is required") return "no_statement";
  if (/one statement/.test(reason)) return "multiple_statements";
  if (/not allowed in a read-only query|only a SELECT/.test(reason)) return "not_read_only";
  return "unsupported_syntax";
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

function aborted(attempts: number): SqlQuestionError {
  return new SqlQuestionError("aborted", "the question was cancelled", { attempts });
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

const quote = (identifier: string) => `"${identifier.replaceAll("\"", "\"\"")}"`;

function sampleCell(cell: JsonValue): JsonValue {
  return typeof cell === "string" && cell.length > SAMPLE_CELL_CHARS ? `${textStart(cell, SAMPLE_CELL_CHARS)}…` : cell;
}

/**
 * Build a chain that answers questions from a SQL database, like LangChain's SQL query chain and
 * LlamaIndex's `NLSQLTableQueryEngine`. Each `ask` makes one model call that writes one statement
 * from {@link sqlQuestionPrompt} (the dialect, the schema and the question), extracts it from a
 * fenced or bare reply, checks it with `checkReadOnlySql` and runs it through the read-only
 * `run_query` path of `createSqlTools` (for Postgres, inside `BEGIN TRANSACTION READ ONLY` and
 * `ROLLBACK`), keeping at most `maxRows` rows. Then, unless `answer` is false, one more model call
 * answers from the question, the statement and the rows.
 *
 * - The schema (tables, columns and up to `sampleRows` rows per table) is read once per instance and
 *   bounded by `maxSchemaChars`. Every table in the catalog, up to 10,000, is matched against
 *   `includeTables` and `excludeTables`; a larger catalog fails with `schema_too_large`. Cancelling
 *   every question that waits for that read stops it before its next database call. Sample rows are database data shown to the model; set `sampleRows: 0`
 *   to keep them out.
 * - A refused statement never runs. A refused or failed statement uses one of `maxAttempts`; the
 *   next attempt's prompt carries the model's previous statement and a code only (a
 *   {@link SqlRefusalCode}, or the SQL tool's error code and SQLSTATE), never the database's message
 *   or rows.
 * - It never writes: it builds its own tools with writes off and runs only checked statements. The
 *   check is a conservative first line, and `includeTables`/`excludeTables` only shape the prompt: a
 *   statement may still read any table the connection can see. Give the client a database role that
 *   can read only what the model may see.
 * - Failures are {@link SqlQuestionError}s; model provider errors other than cancellation propagate as
 *   they are. Questions run one database call at a time.
 *
 * @example
 * ```ts
 * const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model });
 * const { sql, rows, answer } = await qa.ask("Which customer spent the most?");
 * ```
 */
export function createSqlQuestionAnswerer(options: SqlQuestionAnswererOptions): SqlQuestionAnswerer {
  if (options === null || typeof options !== "object") throw new TypeError("options must be an object");
  const client = own(options, "client") as SqlQueryClient | undefined;
  const dialect = own(options, "dialect") ?? "postgres";
  if (dialect !== "postgres" && dialect !== "sqlite") throw new TypeError("dialect must be postgres or sqlite");
  const provider = own(options, "model");
  if (provider === null || typeof provider !== "object") throw new TypeError("model must be a model provider");
  const generate = ownField(provider, "generate");
  if (typeof generate !== "function") throw new TypeError("model.generate must be a function");
  const modelOption = own(options, "modelId") ?? ownField(provider, "id");
  if (typeof modelOption !== "string" || modelOption.trim() === "") throw new TypeError("modelId must be a non-empty string");
  const modelId = modelOption;
  const include = names(own(options, "includeTables"), "includeTables");
  const exclude = names(own(options, "excludeTables"), "excludeTables");
  const sampleRows = bounded(own(options, "sampleRows"), "sampleRows", 3, 0, 10);
  const maxRows = bounded(own(options, "maxRows"), "maxRows", 50, 1, 1_000);
  const maxAttempts = bounded(own(options, "maxAttempts"), "maxAttempts", 2, 1, 5);
  const maxSchemaChars = bounded(own(options, "maxSchemaChars"), "maxSchemaChars", 30_000, 1, Number.MAX_SAFE_INTEGER);
  const answerOption = own(options, "answer") ?? true;
  if (typeof answerOption !== "boolean") throw new TypeError("answer must be a boolean");
  const timeoutMs = own(options, "timeoutMs");
  // Writes stay off and Postgres reads stay in a read-only transaction, whatever the client allows.
  const tools = createSqlTools({
    client: client as SqlQueryClient, dialect, allowWrites: false, readOnlyTransaction: true, maxRows,
    ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number })
  });
  const tool = (suffix: string): ToolDefinition => tools.find((candidate) => candidate.name === `sql_${suffix}`)!;
  // The catalog is listed with its own cap, not `maxRows`, so that `includeTables` and
  // `excludeTables` apply to every table rather than to the first `maxRows` in name order.
  const listTables = createSqlTools({
    client: client as SqlQueryClient, dialect, allowWrites: false, readOnlyTransaction: true, maxRows: MAX_CATALOG_TABLES,
    ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number })
  }).find((candidate) => candidate.name === "sql_list_tables")!;
  const describeTable = tool("describe_table");
  const runQuery = tool("run_query");
  // The SQL tools read only `signal` from their context.
  const context = (signal?: AbortSignal) => (signal === undefined ? {} : { signal }) as unknown as ToolExecutionContext;

  const introspect = async (signal: AbortSignal): Promise<string> => {
    const listed = asResult(await listTables.execute({}, context(signal)));
    if (listed.truncated) {
      throw new SqlQuestionError("schema_too_large", `the database has more than ${MAX_CATALOG_TABLES} tables`, { attempts: 0 });
    }
    const blocks: string[] = [];
    let size = 0;
    for (const row of listed.rows) {
      const [schema, name, type] = dialect === "postgres" ? row : [null, ...row];
      if (typeof name !== "string") continue;
      const qualified = typeof schema === "string" ? `${schema}.${name}` : name;
      const matches = (set: Set<string>) => set.has(name.toLowerCase()) || set.has(qualified.toLowerCase());
      if ((include !== undefined && !matches(include)) || (exclude !== undefined && matches(exclude))) continue;
      const described = asResult(await describeTable.execute(
        typeof schema === "string" ? { table: name, schema } : { table: name }, context(signal)));
      const columns = described.rows.map((column) => {
        if (dialect === "postgres") {
          const [columnName, dataType, nullable] = column;
          return `${String(columnName)} ${String(dataType)}${nullable === "NO" ? " not null" : ""}`;
        }
        const [columnName, dataType, notNull, , pk] = column;
        return `${String(columnName)} ${String(dataType)}${typeof pk === "number" && pk > 0 ? " primary key" : notNull === 1 ? " not null" : ""}`;
      });
      const lines = [`Table ${qualified} (${String(type ?? "table").toLowerCase()})`, `Columns: ${columns.join("; ")}`];
      if (sampleRows > 0) {
        const target = typeof schema === "string" ? `${quote(schema)}.${quote(name)}` : quote(name);
        const sampleSql = `SELECT * FROM ${target} LIMIT ${sampleRows}`;
        // A table the check or the database refuses to sample is still described.
        if (checkReadOnlySql(sampleSql, dialect).ok) {
          try {
            const sample = asResult(await runQuery.execute({ sql: sampleSql }, context(signal)));
            if (sample.rows.length > 0) {
              lines.push(`Sample rows (${sample.columns.join(", ")}):`);
              for (const sampled of sample.rows.slice(0, sampleRows)) lines.push(JSON.stringify(sampled.map(sampleCell)));
            }
          } catch {
            // No samples for this table.
          }
        }
      }
      const block = lines.join("\n");
      size += block.length + 2;
      if (size > maxSchemaChars) {
        throw new SqlQuestionError("schema_too_large", `the schema is longer than maxSchemaChars (${maxSchemaChars})`, { attempts: 0 });
      }
      blocks.push(block);
    }
    return blocks.length === 0 ? "(no tables)" : blocks.join("\n\n");
  };
  // Read once per instance and shared by concurrent questions. The read stops when every question
  // waiting for it has been cancelled; a failed or stopped read is started again by the next question.
  type SchemaRead = { promise: Promise<string>; controller: AbortController; waiters: number; settled: boolean };
  let schemaRead: SchemaRead | undefined;
  const startSchemaRead = (): SchemaRead => {
    const controller = new AbortController();
    const read: SchemaRead = { promise: Promise.resolve(""), controller, waiters: 0, settled: false };
    read.promise = introspect(controller.signal).catch((error: unknown) => {
      if (schemaRead === read) schemaRead = undefined;
      if (controller.signal.aborted) throw aborted(0);
      if (error instanceof SqlQuestionError) throw error;
      const connector = error instanceof SqlConnectorError ? error : undefined;
      throw new SqlQuestionError("sql_error", "the schema could not be read", {
        attempts: 0,
        ...(connector === undefined ? {} : { errorCode: connector.code }),
        ...(connector?.sqlState === undefined ? {} : { sqlState: connector.sqlState })
      });
    });
    read.promise.then(() => { read.settled = true; }, () => { read.settled = true; });
    return read;
  };
  const schema = (signal: AbortSignal | undefined): Promise<string> => new Promise<string>((resolve, reject) => {
    schemaRead ??= startSchemaRead();
    const read = schemaRead;
    read.waiters += 1;
    let done = false;
    const leave = (): boolean => {
      if (done) return false;
      done = true;
      read.waiters -= 1;
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const onAbort = () => {
      if (!leave()) return;
      if (read.waiters === 0 && !read.settled) {
        read.controller.abort();
        if (schemaRead === read) schemaRead = undefined;
      }
      reject(aborted(0));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    read.promise.then((value) => { if (leave()) resolve(value); }, (error: unknown) => { if (leave()) reject(error); });
  });

  const callModel = async (instructions: string, messages: Message[], signal: AbortSignal | undefined, usage: Map<string, number>, attempts: number) => {
    if (isAborted(signal)) throw aborted(attempts);
    const agent: AgentSpec = { id: "omega-sql-question-answerer", name: "SQL question answerer", model: modelId, instructions };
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
      const instructions = sqlQuestionPrompt(dialect, schemaText, maxRows);
      const usage = new Map<string, number>();
      const messages: Message[] = [{ role: "user", content: `Question: ${question}` }];
      let attempts = 0;
      let failure: SqlQuestionError | undefined;
      for (;;) {
        attempts += 1;
        const sql = extractSql(await callModel(instructions, messages, signal, usage, attempts - 1));
        let feedback: string;
        const verdict = sql === "" ? { ok: false as const, reason: "" } : checkReadOnlySql(sql, dialect);
        if (!verdict.ok) {
          const refusal: SqlRefusalCode = sql === "" ? "no_statement" : refusalCode(verdict.reason);
          failure = new SqlQuestionError("refused", `the model's statement was refused (${refusal})`, { attempts, refusal });
          feedback = `That statement was refused before it ran (reason: ${refusal}). Write one read-only SELECT statement.`;
        } else {
          try {
            const result = asResult(await runQuery.execute({ sql }, context(signal)));
            if (isAborted(signal)) throw aborted(attempts);
            let answer: string | undefined;
            if (answerOption) {
              let shown = result.rows.length;
              while (shown > 0 && JSON.stringify(result.rows.slice(0, shown)).length > ANSWER_ROWS_CHARS) shown = Math.floor(shown / 2);
              const omitted = result.rows.length - shown + (result.truncated ? 1 : 0);
              const answerPrompt = [
                "Answer the user's question from the SQL result only. If the result has no rows, say that nothing matched.",
                "Do not invent values that are not in the result."
              ].join(" ");
              answer = (await callModel(answerPrompt, [{
                role: "user",
                content: [
                  `Question: ${question}`, "", "SQL:", sql, "", `Columns: ${JSON.stringify(result.columns)}`,
                  `Rows: ${JSON.stringify(result.rows.slice(0, shown))}`,
                  ...(omitted > 0 ? [`(More rows exist that are not shown.)`] : [])
                ].join("\n")
              }], signal, usage, attempts)).trim();
            }
            const total = usage.size > 0 ? Object.fromEntries(usage) as ModelUsage : undefined;
            return {
              sql, columns: result.columns, rows: result.rows, truncated: result.truncated, attempts,
              ...(answer === undefined ? {} : { answer }),
              ...(total === undefined ? {} : { usage: total })
            };
          } catch (error) {
            if (error instanceof SqlQuestionError) throw error;
            if (isAborted(signal) || (error instanceof SqlConnectorError && error.code === "aborted")) throw aborted(attempts);
            if (!(error instanceof SqlConnectorError)) throw error;
            failure = new SqlQuestionError("sql_error", "the database rejected the statement", {
              attempts, errorCode: error.code, ...(error.sqlState === undefined ? {} : { sqlState: error.sqlState })
            });
            feedback = `That statement failed (error code: ${error.code}${error.sqlState === undefined ? "" : `, SQLSTATE ${error.sqlState}`}). Write a corrected statement.`;
          }
        }
        if (attempts >= maxAttempts) {
          if (maxAttempts === 1) throw failure;
          const lastFailure = failure.code === "refused" ? "refused" : "sql_error";
          throw new SqlQuestionError("attempts_exhausted", `no statement succeeded in ${attempts} attempts`, {
            attempts, lastFailure,
            ...(failure.refusal === undefined ? {} : { refusal: failure.refusal }),
            ...(failure.errorCode === undefined ? {} : { errorCode: failure.errorCode }),
            ...(failure.sqlState === undefined ? {} : { sqlState: failure.sqlState })
          });
        }
        messages.push({ role: "assistant", content: sql === "" ? "(no statement)" : sql }, { role: "user", content: feedback });
      }
    }
  };
}
import { textStart } from "./society-text-cut.js";
