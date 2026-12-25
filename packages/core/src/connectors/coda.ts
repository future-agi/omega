/**
 * Native Coda connector: tools an agent uses to list docs, tables and rows and to read a page's metadata
 * and, behind approval, to upsert, update and delete table rows.
 *
 * Every request goes to the Coda API (`https://coda.io/apis/v1`, pinned in {@link CODA_API_BASE_URL}) with the
 * API token in the `Authorization` header only. The token never appears in a URL, a tool result, an error or
 * a trace. Errors carry the HTTP status and, when the answer holds one, Coda's short machine `code`, never its
 * message, the query or the request body. Redirects are not followed, and no link in a response is followed:
 * lists page with Coda's `pageToken` against the pinned base.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"` and
 * `coda_delete_row` is `"critical"`, so the runtime asks the `approveTool` handler before each call and refuses
 * the call when there is none. The delete tool is present unless `allowDelete` is `false` or `readOnly` is
 * `true`. Coda applies a row write asynchronously: it answers 202 with a `requestId`, which the write tool
 * returns; the connector does not poll for completion.
 *
 * Limits: a list call fetches at most `maxPages` pages and `maxResults` records. A result is at most
 * {@link CODA_MAX_RESULT_BYTES} bytes of JSON; whole records are dropped from the end and `truncated` is set.
 * A doc search is at most 256 characters, a row query at most 512; an id or name that goes into a path is
 * 1 to 128 ASCII letters, digits, spaces, underscores or hyphens. `coda_upsert_rows` takes 1 to 100 rows of 1
 * to 100 cells; a cell column is 1 to 128 characters and its value a string of at most 10000 characters, a
 * finite number or a boolean; at most 10 key columns. A row projects to `{ id, name, index, updatedAt, values }`
 * where `values` maps up to 50 column names to a scalar, or to an array of at most 10 scalars, each string cut
 * at 500 characters, within 16384 bytes of JSON per row: a cell past that budget is left out and the row gets
 * `clipped: true`, so one wide row still fits a result; a doc to `{ id, name, owner, browserLink, createdAt, updatedAt }`; a table to
 * `{ id, name, tableType, browserLink }`; a page to `{ id, name, subtitle, contentType, browserLink }`.
 */

import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The Coda API root every request goes to. The base is fixed; no option changes it. */
export const CODA_API_BASE_URL = "https://coda.io/apis/v1";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const CODA_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it. */
export const CODA_MAX_RESULTS = 100;

/** The most bytes of JSON one list result holds. A list stops at whole records below it and marks `truncated`. */
export const CODA_MAX_RESULT_BYTES = 65_536;

const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES = 50;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_NAME_LENGTH = 128;
const MAX_TOKEN_LENGTH = 4_096;
const MAX_CURSOR_LENGTH = 1_024;
const MAX_DOC_QUERY_LENGTH = 256;
const MAX_ROW_QUERY_LENGTH = 512;
const MAX_ROWS = 100;
const MAX_CELLS = 100;
const MAX_KEY_COLUMNS = 10;
const MAX_CELL_TEXT_LENGTH = 10_000;
const MAX_OUT_TEXT_LENGTH = 500;
const MAX_OUT_COLUMNS = 50;
const MAX_OUT_ARRAY = 10;
// Bytes of JSON one row's `values` may take in a list result, so a single row stays well below the result cap.
const MAX_ROW_VALUES_BYTES = 16_384;
const MAX_LINK_LENGTH = 512;
const MAX_CODE_LENGTH = 64;
// Room kept in a list result for the wrapper around its records.
const RESULT_WRAPPER_BYTES = 256;

/** The names of the tools {@link createCodaTools} returns. */
export type CodaToolName =
  | "coda_list_docs"
  | "coda_list_tables"
  | "coda_list_rows"
  | "coda_get_page"
  | "coda_upsert_rows"
  | "coda_update_row"
  | "coda_delete_row";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Redirects are never followed: `redirect` is always `"manual"`.
 */
export type CodaFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createCodaTools}. Pass exactly one of `token` and `getToken`. */
export interface CodaToolsOptions {
  /** A Coda API token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: CodaFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link CODA_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one list call returns, an integer from 1 to {@link CODA_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages one list call follows, an integer from 1 to 50. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Coda. Default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete tool. Default `true`; `false` leaves it out. `readOnly` leaves it out too. */
  readonly allowDelete?: boolean;
}

/** Why a Coda tool call failed. */
export type CodaToolErrorCode =
  | "invalid_input"
  | "credential_unavailable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "aborted"
  | "http_error"
  | "invalid_response";

/**
 * A failed Coda call. The message names the tool, the HTTP status and Coda's machine code; it never holds
 * the token, the query, the request body or Coda's message.
 */
export class CodaToolError extends Error {
  /** What failed. */
  readonly code: CodaToolErrorCode;
  /** The HTTP status Coda answered with, when it answered. */
  readonly status: number | undefined;
  /** Coda's short machine code, when its error body holds one. */
  readonly codaCode: string | undefined;

  constructor(message: string, code: CodaToolErrorCode, status?: number, codaCode?: string) {
    super(message);
    this.name = "CodaToolError";
    this.code = code;
    this.status = status;
    this.codaCode = codaCode;
  }
}

const CODA_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "coda",
  description: "A Coda API token."
};

interface Request {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: CodaFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

type Call = (name: string, request: Request, context: ToolExecutionContext) => Promise<unknown>;
type Projector = (value: unknown) => JsonObject;

const DOC_ID = { type: "string", description: "The doc id, such as the part of its URL after /d/_d." } as const;
const TABLE_ID = { type: "string", description: "A table id (such as grid-abc) or its name." } as const;
const ROW_ID = { type: "string", description: "A row id (such as i-abc) or its name." } as const;
const CELLS_SCHEMA: JsonObject = {
  type: "array",
  minItems: 1,
  maxItems: MAX_CELLS,
  items: {
    type: "object",
    properties: {
      column: { type: "string", description: "The column id or name." },
      value: { type: ["string", "number", "boolean"], description: "A string, a finite number or a boolean." }
    },
    required: ["column", "value"],
    additionalProperties: false
  },
  description: `1 to ${MAX_CELLS} cells.`
};

/**
 * Create the Coda tools: four read tools and, unless `readOnly` is set, two write tools and, unless
 * `allowDelete` is `false`, the delete tool, all of which need approval. Throws a `TypeError` when neither or
 * both of `token` and `getToken` are given, or an option is out of range. Options are read as own data
 * properties only.
 */
export function createCodaTools(options: CodaToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call: Call = (name, request, context) => codaRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "coda_list_docs",
      description: `List the Coda docs the token can see, optionally matching a search text. Returns at most ${settings.maxResults} docs per call.`,
      inputSchema: objectSchema({ query: { type: "string", description: `Search text, at most ${MAX_DOC_QUERY_LENGTH} characters.` } }, []),
      annotations: readAnnotations("List Coda docs"),
      async execute(input, context) {
        const query: Array<readonly [string, string]> = [];
        const text = own(input, "query");
        if (text !== undefined) query.push(["query", freeText(text, "query", MAX_DOC_QUERY_LENGTH, "coda_list_docs")]);
        return listPages("coda_list_docs", "/docs", query, projectDoc, call, settings, context);
      }
    },
    {
      name: "coda_list_tables",
      description: `List the tables and views of one Coda doc. Returns at most ${settings.maxResults} tables per call.`,
      inputSchema: objectSchema({ docId: DOC_ID }, ["docId"]),
      annotations: readAnnotations("List Coda tables"),
      async execute(input, context) {
        const docId = pathName(own(input, "docId"), "docId", "coda_list_tables");
        return listPages("coda_list_tables", `/docs/${encodeURIComponent(docId)}/tables`, [], projectTable, call, settings, context);
      }
    },
    {
      name: "coda_list_rows",
      description: `List the rows of one Coda table with their values by column name, optionally matching a query of the form column:value. Returns at most ${settings.maxResults} rows per call.`,
      inputSchema: objectSchema({
        docId: DOC_ID,
        tableIdOrName: TABLE_ID,
        query: { type: "string", description: `A row filter such as Status:"Open", at most ${MAX_ROW_QUERY_LENGTH} characters.` }
      }, ["docId", "tableIdOrName"]),
      annotations: readAnnotations("List Coda rows"),
      async execute(input, context) {
        const docId = pathName(own(input, "docId"), "docId", "coda_list_rows");
        const table = pathName(own(input, "tableIdOrName"), "tableIdOrName", "coda_list_rows");
        const query: Array<readonly [string, string]> = [["useColumnNames", "true"], ["valueFormat", "simple"]];
        const text = own(input, "query");
        if (text !== undefined) query.push(["query", freeText(text, "query", MAX_ROW_QUERY_LENGTH, "coda_list_rows")]);
        return listPages("coda_list_rows", `${tablePath(docId, table)}/rows`, query, projectRow, call, settings, context);
      }
    },
    {
      name: "coda_get_page",
      description: "Retrieve the metadata of one Coda page by id or name: its name, subtitle and content type. It does not export the page's content.",
      inputSchema: objectSchema({ docId: DOC_ID, pageIdOrName: { type: "string", description: "A page id (such as canvas-abc) or its name." } }, ["docId", "pageIdOrName"]),
      annotations: readAnnotations("Get Coda page"),
      async execute(input, context) {
        const docId = pathName(own(input, "docId"), "docId", "coda_get_page");
        const page = pathName(own(input, "pageIdOrName"), "pageIdOrName", "coda_get_page");
        return projectPage(await call("coda_get_page", { method: "GET", path: `/docs/${encodeURIComponent(docId)}/pages/${encodeURIComponent(page)}`, query: [] }, context));
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "coda_upsert_rows",
      description: `Insert rows into a Coda table, or update the rows that match keyColumns. Takes 1 to ${MAX_ROWS} rows. Coda applies the change asynchronously and answers with a requestId. Needs approval.`,
      inputSchema: objectSchema({
        docId: DOC_ID,
        tableIdOrName: TABLE_ID,
        rows: {
          type: "array",
          minItems: 1,
          maxItems: MAX_ROWS,
          items: { type: "object", properties: { cells: CELLS_SCHEMA }, required: ["cells"], additionalProperties: false },
          description: `1 to ${MAX_ROWS} rows, each with its cells.`
        },
        keyColumns: { type: "array", maxItems: MAX_KEY_COLUMNS, items: { type: "string" }, description: "Columns that identify an existing row to update instead of inserting." }
      }, ["docId", "tableIdOrName", "rows"]),
      annotations: writeAnnotations("Upsert Coda rows", "high"),
      async execute(input, context) {
        const tool = "coda_upsert_rows";
        const docId = pathName(own(input, "docId"), "docId", tool);
        const table = pathName(own(input, "tableIdOrName"), "tableIdOrName", tool);
        const rows = own(input, "rows");
        if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) throw invalid(tool, `rows must be an array of 1 to ${MAX_ROWS} rows`);
        const body: Record<string, JsonValue> = {
          rows: (rows as unknown[]).map((row): JsonValue => {
            if (!isPlainObject(row) || !onlyKeys(row, ["cells"])) throw invalid(tool, "each row must be an object with only cells");
            return { cells: cellList(own(row, "cells"), tool) };
          })
        };
        const keyColumns = own(input, "keyColumns");
        if (keyColumns !== undefined) {
          if (!Array.isArray(keyColumns) || keyColumns.length > MAX_KEY_COLUMNS) throw invalid(tool, `keyColumns must be an array of at most ${MAX_KEY_COLUMNS} column names`);
          body.keyColumns = (keyColumns as unknown[]).map((column) => columnName(column, "keyColumns", tool));
        }
        return projectWrite(await call(tool, { method: "POST", path: `${tablePath(docId, table)}/rows`, query: [], body }, context));
      }
    },
    {
      name: "coda_update_row",
      description: "Set the given cells of one Coda row. Coda applies the change asynchronously and answers with a requestId. Needs approval.",
      inputSchema: objectSchema({ docId: DOC_ID, tableIdOrName: TABLE_ID, rowIdOrName: ROW_ID, cells: CELLS_SCHEMA }, ["docId", "tableIdOrName", "rowIdOrName", "cells"]),
      annotations: writeAnnotations("Update Coda row", "high"),
      async execute(input, context) {
        const tool = "coda_update_row";
        const docId = pathName(own(input, "docId"), "docId", tool);
        const table = pathName(own(input, "tableIdOrName"), "tableIdOrName", tool);
        const row = pathName(own(input, "rowIdOrName"), "rowIdOrName", tool);
        const cells = cellList(own(input, "cells"), tool);
        return projectWrite(await call(tool, {
          method: "PUT", path: `${tablePath(docId, table)}/rows/${encodeURIComponent(row)}`, query: [], body: { row: { cells } }
        }, context));
      }
    }
  );
  if (own(options, "allowDelete") === false) return tools;
  tools.push({
    name: "coda_delete_row",
    description: "Delete one Coda row permanently. Coda applies the change asynchronously and answers with a requestId. Needs approval.",
    inputSchema: objectSchema({ docId: DOC_ID, tableIdOrName: TABLE_ID, rowIdOrName: ROW_ID }, ["docId", "tableIdOrName", "rowIdOrName"]),
    annotations: writeAnnotations("Delete Coda row", "critical"),
    async execute(input, context) {
      const tool = "coda_delete_row";
      const docId = pathName(own(input, "docId"), "docId", tool);
      const table = pathName(own(input, "tableIdOrName"), "tableIdOrName", tool);
      const row = pathName(own(input, "rowIdOrName"), "rowIdOrName", tool);
      return projectWrite(await call(tool, { method: "DELETE", path: `${tablePath(docId, table)}/rows/${encodeURIComponent(row)}`, query: [] }, context));
    }
  });
  return tools;
}

function tablePath(docId: string, table: string): string {
  return `/docs/${encodeURIComponent(docId)}/tables/${encodeURIComponent(table)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A value the object holds itself as data. Inherited values and accessors read as absent; a getter never runs. */
function own(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function isTokenText(value: string): boolean {
  if (value.length === 0 || value.length > MAX_TOKEN_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createCodaTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createCodaTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function readSettings(options: CodaToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createCodaTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isTokenText(token))) {
    throw new TypeError("createCodaTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createCodaTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createCodaTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createCodaTools: fetch must be a function.");
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as CodaFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", CODA_DEFAULT_TIMEOUT_MS, MAX_TIMER_MS),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, CODA_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, MAX_PAGES)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["documents"], auth: [CODA_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["documents"], auth: [CODA_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own data properties only, every check bounded)

function invalid(tool: string, problem: string): CodaToolError {
  return new CodaToolError(`Coda ${tool} failed: ${problem}.`, "invalid_input");
}

function isNameChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x2d || code === 0x20;
}

/**
 * An id or name that goes into a path: 1 to 128 ASCII letters, digits, spaces, underscores or hyphens, with
 * at least one letter or digit. The length is checked first; the caller encodes the value into the path.
 */
function pathName(value: unknown, key: string, tool: string): string {
  const problem = `${key} must be a Coda id or name of 1 to ${MAX_NAME_LENGTH} ASCII letters, digits, spaces, underscores or hyphens`;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_NAME_LENGTH) throw invalid(tool, problem);
  let solid = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isNameChar(code)) throw invalid(tool, problem);
    if (code !== 0x20 && code !== 0x5f && code !== 0x2d) solid = true;
  }
  if (!solid) throw invalid(tool, problem);
  return value;
}

function freeText(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: object, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function columnName(value: unknown, key: string, tool: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_NAME_LENGTH) throw invalid(tool, `${key} must name columns of 1 to ${MAX_NAME_LENGTH} characters`);
  return value;
}

/** Cells for a write body: 1 to 100 `{ column, value }` objects with own data properties and a scalar value. */
function cellList(value: unknown, tool: string): JsonValue[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CELLS) throw invalid(tool, `cells must be an array of 1 to ${MAX_CELLS} cells`);
  return (value as unknown[]).map((cell): JsonValue => {
    if (!isPlainObject(cell) || !onlyKeys(cell, ["column", "value"])) throw invalid(tool, "each cell must be an object with only column and value");
    const column = columnName(own(cell, "column"), "column", tool);
    const cellValue = own(cell, "value");
    if (typeof cellValue === "string") {
      if (cellValue.length > MAX_CELL_TEXT_LENGTH) throw invalid(tool, `a text value is at most ${MAX_CELL_TEXT_LENGTH} characters`);
    } else if (typeof cellValue === "number") {
      if (!Number.isFinite(cellValue)) throw invalid(tool, "a number value must be finite");
    } else if (typeof cellValue !== "boolean") {
      throw invalid(tool, "a cell value must be a string, a finite number or a boolean");
    }
    return { column, value: cellValue };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Paging

function isLinkLike(value: string): boolean {
  return value.startsWith("//") || value.startsWith("\\") || value.includes("://");
}

/** The page token to send for Coda's `nextPageToken`, or a failure when it is unusable or points off the API's origin. */
function nextToken(raw: string, tool: string): string {
  let token = raw;
  if (raw.length > MAX_CURSOR_LENGTH) throw new CodaToolError(`Coda ${tool} failed: the next page token is too long.`, "invalid_response");
  if (isLinkLike(raw)) {
    let link: URL;
    try {
      link = new URL(raw, CODA_API_BASE_URL);
    } catch {
      throw new CodaToolError(`Coda ${tool} failed: the next page link is not valid.`, "invalid_response");
    }
    if (link.origin !== new URL(CODA_API_BASE_URL).origin) {
      throw new CodaToolError(`Coda ${tool} failed: the next page link is on another origin.`, "invalid_response");
    }
    const inner = link.searchParams.get("pageToken");
    if (inner === null || inner.length > MAX_CURSOR_LENGTH || isLinkLike(inner)) {
      throw new CodaToolError(`Coda ${tool} failed: the next page link has no page token.`, "invalid_response");
    }
    token = inner;
  }
  if (token.length === 0 || !isTokenText(token)) throw new CodaToolError(`Coda ${tool} failed: the next page token is not valid.`, "invalid_response");
  return token;
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

async function listPages(
  tool: string,
  path: string,
  query: ReadonlyArray<readonly [string, string]>,
  project: Projector,
  call: Call,
  settings: Settings,
  context: ToolExecutionContext
): Promise<JsonObject> {
  const results: JsonObject[] = [];
  let used = RESULT_WRAPPER_BYTES;
  let truncated = false;
  let pageToken: string | undefined;
  for (let page = 1; ; page += 1) {
    const params: Array<readonly [string, string]> = [...query, ["limit", String(settings.maxResults)]];
    if (pageToken !== undefined) params.push(["pageToken", pageToken]);
    const response = await call(tool, { method: "GET", path, query: params }, context);
    const records = field(response, "items");
    if (!Array.isArray(records)) throw new CodaToolError(`Coda ${tool} failed: the response is not a list.`, "invalid_response");
    for (const record of records as unknown[]) {
      const projected = project(record);
      const size = byteLength(projected) + 1;
      if (results.length >= settings.maxResults || used + size > CODA_MAX_RESULT_BYTES) {
        truncated = true;
        break;
      }
      results.push(projected);
      used += size;
    }
    if (truncated) break;
    const next = field(response, "nextPageToken");
    if (typeof next !== "string" || next === "") break;
    // A call that stops here anyway keeps its records; the token is checked only when the next page is fetched.
    if (page >= settings.maxPages || results.length >= settings.maxResults) {
      truncated = true;
      break;
    }
    pageToken = nextToken(next, tool);
  }
  return { results, truncated };
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function encodeQuery(query: ReadonlyArray<readonly [string, string]>): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof CodaToolError) throw error;
      throw new CodaToolError(`Coda ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isTokenText(token)) {
    throw new CodaToolError(`Coda ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): CodaToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

/** Coda's machine code: a short lowercase `code` of letters, digits and underscores, else nothing. */
function vendorCode(body: unknown): string | undefined {
  const raw = field(body, "code");
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CODE_LENGTH) return undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (!((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x5f)) return undefined;
  }
  return raw;
}

async function codaRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = context === undefined || context === null ? undefined : (own(context, "signal") as AbortSignal | undefined);
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: CodaToolErrorCode, status?: number, codaCode?: string): CodaToolError =>
    new CodaToolError(`Coda ${tool} failed: ${problem}`, code, status, codaCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): CodaToolError => cancelled()
    ? fail("the call was cancelled.", "aborted")
    : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
  const settle = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const onAbort = (): void => reject(stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
  const token = await resolveToken(settings, tool, settle);
  const query = encodeQuery(request.query);
  const url = `${CODA_API_BASE_URL}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as CodaFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let raw: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal,
      redirect: "manual" as const
    })));
    status = response.status;
    ok = response.ok;
    raw = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof CodaToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  let parsed: unknown;
  try {
    parsed = raw === "" ? undefined : JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!ok) {
    const codaCode = vendorCode(parsed);
    throw fail(`HTTP ${status}${codaCode === undefined ? "" : ` (${codaCode})`}.`, statusCode(status), status, codaCode);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw fail("the response is not a JSON object.", "invalid_response");
  return parsed;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only, bounded strings.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function clip(value: string, max: number): string {
  return value.length > max ? textStart(value, max) : value;
}

function put(out: Record<string, JsonValue>, key: string, value: unknown, max?: number): void {
  if (typeof value === "string") out[key] = max === undefined ? value : clip(value, max);
  else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  else if (typeof value === "boolean") out[key] = value;
}

function projectDoc(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_NAME_LENGTH);
  put(out, "name", field(value, "name"), MAX_OUT_TEXT_LENGTH);
  put(out, "owner", field(value, "owner"), MAX_OUT_TEXT_LENGTH);
  put(out, "browserLink", field(value, "browserLink"), MAX_LINK_LENGTH);
  put(out, "createdAt", field(value, "createdAt"), 64);
  put(out, "updatedAt", field(value, "updatedAt"), 64);
  return out;
}

function projectTable(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_NAME_LENGTH);
  put(out, "name", field(value, "name"), MAX_OUT_TEXT_LENGTH);
  put(out, "tableType", field(value, "tableType"), 64);
  put(out, "browserLink", field(value, "browserLink"), MAX_LINK_LENGTH);
  return out;
}

function projectPage(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_NAME_LENGTH);
  put(out, "name", field(value, "name"), MAX_OUT_TEXT_LENGTH);
  put(out, "subtitle", field(value, "subtitle"), MAX_OUT_TEXT_LENGTH);
  put(out, "contentType", field(value, "contentType"), 64);
  put(out, "browserLink", field(value, "browserLink"), MAX_LINK_LENGTH);
  return out;
}

function scalar(value: unknown): JsonValue | undefined {
  if (typeof value === "string") return clip(value, MAX_OUT_TEXT_LENGTH);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
}

/** A cell value in the list result: a scalar, or an array of at most 10 scalars. Anything else is dropped. */
function projectCell(value: unknown): JsonValue | undefined {
  const one = scalar(value);
  if (one !== undefined) return one;
  if (!Array.isArray(value)) return undefined;
  const items: JsonValue[] = [];
  for (const item of (value as unknown[]).slice(0, MAX_OUT_ARRAY)) {
    const kept = scalar(item);
    if (kept !== undefined) items.push(kept);
  }
  return items;
}

function projectRow(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_NAME_LENGTH);
  put(out, "name", field(value, "name"), MAX_OUT_TEXT_LENGTH);
  put(out, "index", field(value, "index"));
  put(out, "updatedAt", field(value, "updatedAt"), 64);
  const values = field(value, "values");
  if (isPlainObject(values)) {
    const projected: Record<string, JsonValue> = {};
    let count = 0;
    let bytes = 2;
    for (const column of Object.keys(values)) {
      if (count >= MAX_OUT_COLUMNS) break;
      const cell = projectCell(field(values, column));
      if (cell === undefined) continue;
      const key = clip(column, MAX_NAME_LENGTH);
      const size = byteLength(key) + byteLength(cell) + 2;
      if (bytes + size > MAX_ROW_VALUES_BYTES) {
        out.clipped = true;
        continue;
      }
      // Defined, not assigned, so a column named __proto__ is kept as a key rather than setting the prototype.
      Object.defineProperty(projected, key, { value: cell, enumerable: true, writable: true, configurable: true });
      bytes += size;
      count += 1;
    }
    out.values = projected;
  }
  return out;
}

/** The answer to a row write: Coda's `requestId` and the row ids it names. */
function projectWrite(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "requestId", field(value, "requestId"), MAX_NAME_LENGTH);
  put(out, "id", field(value, "id"), MAX_NAME_LENGTH);
  const added = field(value, "addedRowIds");
  if (Array.isArray(added)) {
    out.addedRowIds = (added as unknown[]).filter((id): id is string => typeof id === "string").slice(0, MAX_ROWS).map((id) => clip(id, MAX_NAME_LENGTH));
  }
  return out;
}
import { textStart } from "../society-text-cut.js";
