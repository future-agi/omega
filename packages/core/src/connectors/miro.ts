/**
 * Native Miro connector: tools an agent uses to list and read boards and board items and, behind approval,
 * to create sticky notes, text items and cards and to delete items.
 *
 * Every request goes to the Miro REST API (`https://api.miro.com/v2`) with the access token in the
 * `Authorization` header only. The token never appears in a URL, a tool result, an error or a trace. Errors
 * carry the HTTP status and Miro's machine error code, never the response body, the query or the message.
 * Results are compact projections of Miro objects.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"` and the delete
 * tool `"critical"`, so the runtime asks the `approveTool` handler before each call and refuses the call when
 * there is none. `readOnly: true` leaves out every write and delete tool; `allowDelete: false` leaves out the
 * delete tool only.
 *
 * Caps (a call over a cap is refused with `invalid_input` before any request): a board or item id is at most
 * {@link MIRO_MAX_ID_LENGTH} characters of letters, digits, `_`, `-` and `=`; a search query is at most 200
 * characters; sticky note and text content at most 6000 characters; a card title at most 255 and its
 * description at most 1024 characters; a position is a finite number between -100000 and 100000. A list call
 * returns at most `maxResults` records (default 25, at most {@link MIRO_MAX_RESULTS}) over at most `maxPages`
 * requests (default 10). A result is at most {@link MIRO_MAX_RESULT_BYTES} bytes of JSON: whole records are
 * dropped from the end until it fits, and `truncated` is `true` whenever the list is not complete.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const MIRO_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it. */
export const MIRO_MAX_RESULTS = 100;

/** The most requests one list call makes, unless `maxPages` lowers it. */
export const MIRO_MAX_PAGES = 50;

/** The longest board or item id a call accepts. */
export const MIRO_MAX_ID_LENGTH = 128;

/** The most bytes of JSON one list result holds. */
export const MIRO_MAX_RESULT_BYTES = 100_000;

const MIRO_API_ORIGIN = "https://api.miro.com";
const MIRO_API_BASE = `${MIRO_API_ORIGIN}/v2`;
const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGE_SIZE = 50;
const MAX_QUERY_LENGTH = 200;
const MAX_CONTENT_LENGTH = 6000;
const MAX_TITLE_LENGTH = 255;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_PROJECTED_TEXT = 1000;
const MAX_POSITION = 100_000;
const MAX_CURSOR_LENGTH = 2048;
const MAX_TIMER_MS = 2_147_483_647;
const ITEM_TYPES = ["app_card", "card", "document", "embed", "frame", "image", "shape", "sticky_note", "text"] as const;
const STICKY_COLORS = [
  "gray", "light_yellow", "yellow", "orange", "light_green", "green", "dark_green", "cyan",
  "light_pink", "pink", "violet", "red", "light_blue", "blue", "dark_blue", "black"
] as const;

/** The names of the tools {@link createMiroTools} returns. */
export type MiroToolName =
  | "miro_list_boards"
  | "miro_get_board"
  | "miro_list_items"
  | "miro_create_sticky_note"
  | "miro_create_text"
  | "miro_create_card"
  | "miro_delete_item";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Redirects are never followed: every request sets `redirect: "manual"`.
 */
export type MiroFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createMiroTools}. Pass exactly one of `token` and `getToken`. */
export interface MiroToolsOptions {
  /** A Miro access token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: MiroFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link MIRO_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list call returns, from 1 to {@link MIRO_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most requests a list call makes while it follows Miro's next cursor, from 1 to {@link MIRO_MAX_PAGES}. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Miro. `true` or `false`. Default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete tool (which needs approval). `true` or `false`. Default `true`; ignored when `readOnly` is `true`. */
  readonly allowDelete?: boolean;
}

/** Why a Miro tool call failed. */
export type MiroToolErrorCode =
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
 * A failed Miro call. The message names the tool, the HTTP status and Miro's machine error code; it never
 * holds the token, the request body, the query or the response body.
 */
export class MiroToolError extends Error {
  /** What failed. */
  readonly code: MiroToolErrorCode;
  /** The HTTP status Miro answered with, when it answered. */
  readonly status: number | undefined;
  /** Miro's own machine error code, such as `3.1004`, when it sent a well-formed one. */
  readonly miroCode: string | undefined;

  constructor(message: string, code: MiroToolErrorCode, status?: number, miroCode?: string) {
    super(message);
    this.name = "MiroToolError";
    this.code = code;
    this.status = status;
    this.miroCode = miroCode;
  }
}

const MIRO_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "miro",
  description: "A Miro access token."
};

type Query = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query: Query;
  readonly body?: JsonObject;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: MiroFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

type Call = (name: string, request: Request, context: ToolExecutionContext) => Promise<{ readonly body: unknown; readonly raw: string }>;

/**
 * Create the Miro tools: three read tools and, unless `readOnly` is set, three write tools and (unless
 * `allowDelete` is `false`) one delete tool, all of which need approval. Throws a `TypeError` when neither or
 * both of `token` and `getToken` are given, or an option is out of range or is not of its type. Options are
 * read as own properties only.
 */
export function createMiroTools(options: MiroToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call: Call = (name, request, context) => miroRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "miro_list_boards",
      description: `List Miro boards the token can see, optionally matching a search query. Returns at most ${settings.maxResults} boards.`,
      inputSchema: objectSchema({ query: { type: "string", description: `Only boards whose name or description matches this text (at most ${MAX_QUERY_LENGTH} characters).` } }, []),
      annotations: readAnnotations("List Miro boards"),
      async execute(input, context) {
        const query: Query = [];
        const text = optionalText(input, "query", MAX_QUERY_LENGTH, "miro_list_boards");
        if (text !== undefined) query.push(["query", text]);
        return listAll("miro_list_boards", "boards", "/boards", query, projectBoard, call, settings, context);
      }
    },
    {
      name: "miro_get_board",
      description: "Retrieve one Miro board by id.",
      inputSchema: objectSchema({ boardId: { type: "string", description: "The Miro board id." } }, ["boardId"]),
      annotations: readAnnotations("Get Miro board"),
      async execute(input, context) {
        const boardId = idField(input, "boardId", "miro_get_board");
        const { body } = await call("miro_get_board", { method: "GET", path: `/boards/${encodeURIComponent(boardId)}`, query: [] }, context);
        return projectBoard(body);
      }
    },
    {
      name: "miro_list_items",
      description: `List the items on a Miro board, optionally of one type. Returns at most ${settings.maxResults} items.`,
      inputSchema: objectSchema({
        boardId: { type: "string", description: "The Miro board id." },
        type: { type: "string", enum: [...ITEM_TYPES], description: "Only items of this type." }
      }, ["boardId"]),
      annotations: readAnnotations("List Miro items"),
      async execute(input, context) {
        const boardId = idField(input, "boardId", "miro_list_items");
        const query: Query = [];
        const type = own(input, "type");
        if (type !== undefined) {
          if (typeof type !== "string" || !(ITEM_TYPES as readonly string[]).includes(type)) {
            throw invalid("miro_list_items", `type must be one of ${ITEM_TYPES.join(", ")}`);
          }
          query.push(["type", type]);
        }
        return listAll("miro_list_items", "items", `/boards/${encodeURIComponent(boardId)}/items`, query, projectItem, call, settings, context);
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "miro_create_sticky_note",
      description: "Add a sticky note to a Miro board. Needs approval.",
      inputSchema: objectSchema({
        boardId: { type: "string", description: "The Miro board id." },
        content: { type: "string", description: `The note's text (at most ${MAX_CONTENT_LENGTH} characters).` },
        x: POSITION_SCHEMA,
        y: POSITION_SCHEMA,
        color: { type: "string", enum: [...STICKY_COLORS], description: "The note's fill color." }
      }, ["boardId", "content"]),
      annotations: writeAnnotations("Create Miro sticky note", "high"),
      async execute(input, context) {
        const tool = "miro_create_sticky_note";
        const boardId = idField(input, "boardId", tool);
        const content = requiredText(input, "content", MAX_CONTENT_LENGTH, tool);
        const position = positionOf(input, tool);
        const color = own(input, "color");
        if (color !== undefined && (typeof color !== "string" || !(STICKY_COLORS as readonly string[]).includes(color))) {
          throw invalid(tool, `color must be one of ${STICKY_COLORS.join(", ")}`);
        }
        const body: Record<string, JsonValue> = { data: { content } };
        if (position !== undefined) body.position = position;
        if (typeof color === "string") body.style = { fillColor: color };
        const result = await call(tool, { method: "POST", path: `/boards/${encodeURIComponent(boardId)}/sticky_notes`, query: [], body }, context);
        return projectItem(result.body);
      }
    },
    {
      name: "miro_create_text",
      description: "Add a text item to a Miro board. Needs approval.",
      inputSchema: objectSchema({
        boardId: { type: "string", description: "The Miro board id." },
        content: { type: "string", description: `The text (at most ${MAX_CONTENT_LENGTH} characters).` },
        x: POSITION_SCHEMA,
        y: POSITION_SCHEMA
      }, ["boardId", "content"]),
      annotations: writeAnnotations("Create Miro text", "high"),
      async execute(input, context) {
        const tool = "miro_create_text";
        const boardId = idField(input, "boardId", tool);
        const content = requiredText(input, "content", MAX_CONTENT_LENGTH, tool);
        const position = positionOf(input, tool);
        const body: Record<string, JsonValue> = { data: { content } };
        if (position !== undefined) body.position = position;
        const result = await call(tool, { method: "POST", path: `/boards/${encodeURIComponent(boardId)}/texts`, query: [], body }, context);
        return projectItem(result.body);
      }
    },
    {
      name: "miro_create_card",
      description: "Add a card to a Miro board. Needs approval.",
      inputSchema: objectSchema({
        boardId: { type: "string", description: "The Miro board id." },
        title: { type: "string", description: `The card title (at most ${MAX_TITLE_LENGTH} characters).` },
        description: { type: "string", description: `The card description (at most ${MAX_DESCRIPTION_LENGTH} characters).` }
      }, ["boardId", "title"]),
      annotations: writeAnnotations("Create Miro card", "high"),
      async execute(input, context) {
        const tool = "miro_create_card";
        const boardId = idField(input, "boardId", tool);
        const title = requiredText(input, "title", MAX_TITLE_LENGTH, tool);
        const description = optionalText(input, "description", MAX_DESCRIPTION_LENGTH, tool);
        const body: JsonObject = { data: { title, ...(description === undefined ? {} : { description }) } };
        const result = await call(tool, { method: "POST", path: `/boards/${encodeURIComponent(boardId)}/cards`, query: [], body }, context);
        return projectItem(result.body);
      }
    }
  );
  if (own(options, "allowDelete") === false) return tools;
  tools.push({
    name: "miro_delete_item",
    description: "Delete one item from a Miro board. Removes the item for everyone with access; needs approval.",
    inputSchema: objectSchema({
      boardId: { type: "string", description: "The Miro board id." },
      itemId: { type: "string", description: "The id of the item to delete." }
    }, ["boardId", "itemId"]),
    annotations: writeAnnotations("Delete Miro item", "critical"),
    async execute(input, context) {
      const tool = "miro_delete_item";
      const boardId = idField(input, "boardId", tool);
      const itemId = idField(input, "itemId", tool);
      await call(tool, { method: "DELETE", path: `/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}`, query: [] }, context);
      return { deleted: true, boardId, itemId };
    }
  });
  return tools;
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A field the caller's object holds itself; inherited fields, even from an `Object.create` base, read as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function isPrintableAscii(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (value !== true && value !== false) throw new TypeError(`createMiroTools: ${key} must be true or false.`);
  return value;
}

function intOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createMiroTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function readSettings(options: MiroToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createMiroTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isPrintableAscii(token))) {
    throw new TypeError("createMiroTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createMiroTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createMiroTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createMiroTools: fetch must be a function.");
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as MiroFetch | undefined,
    timeoutMs: intOption(options, "timeoutMs", MIRO_DEFAULT_TIMEOUT_MS, MAX_TIMER_MS),
    maxResults: intOption(options, "maxResults", DEFAULT_MAX_RESULTS, MIRO_MAX_RESULTS),
    maxPages: intOption(options, "maxPages", DEFAULT_MAX_PAGES, MIRO_MAX_PAGES)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Tool helpers

const POSITION_SCHEMA: JsonObject = {
  type: "number",
  minimum: -MAX_POSITION,
  maximum: MAX_POSITION,
  description: "Board coordinate; the board's center is 0."
};

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["workspace-content"], auth: [MIRO_AUTH] };
}

function writeAnnotations(title: string, risk: "high" | "critical"): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["workspace-content"], auth: [MIRO_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only)

function invalid(tool: string, problem: string): MiroToolError {
  return new MiroToolError(`Miro ${tool} failed: ${problem}.`, "invalid_input");
}

function isIdChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45 || code === 61;
}

function idField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > MIRO_MAX_ID_LENGTH) {
    throw invalid(tool, `${key} must be a Miro id of 1 to ${MIRO_MAX_ID_LENGTH} characters`);
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isIdChar(value.charCodeAt(i))) throw invalid(tool, `${key} may hold only letters, digits, underscores, hyphens and equals signs`);
  }
  return value;
}

function optionalText(input: JsonObject, key: string, max: number, tool: string): string | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw invalid(tool, `${key} must be a string of at most ${max} characters`);
  return value;
}

function requiredText(input: JsonObject, key: string, max: number, tool: string): string {
  const value = optionalText(input, key, max, tool);
  if (value === undefined || value.length === 0) throw invalid(tool, `${key} is required`);
  return value;
}

function positionOf(input: JsonObject, tool: string): JsonObject | undefined {
  const out: Record<string, JsonValue> = {};
  for (const key of ["x", "y"]) {
    const value = own(input, key);
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_POSITION) {
      throw invalid(tool, `${key} must be a finite number between -${MAX_POSITION} and ${MAX_POSITION}`);
    }
    out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

// ---------------------------------------------------------------------------------------------------------
// Paging

function encodeQuery(query: Query): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

/**
 * The next page of a list: Miro's `cursor` when it sends one, otherwise its own `links.next` (same origin and
 * path only, a board id's `=` raw or encoded; a link without a scheme is read as `https://`).
 */
function nextPage(body: unknown, path: string, filters: Query, tool: string): { readonly path: string; readonly query: Query } | undefined {
  const cursor = field(body, "cursor");
  if (typeof cursor === "string" && cursor !== "") {
    if (cursor.length > MAX_CURSOR_LENGTH || !isPrintableAscii(cursor)) {
      throw new MiroToolError(`Miro ${tool} failed: the next page cursor is not usable.`, "invalid_response");
    }
    return { path, query: [...filters, ["cursor", cursor]] };
  }
  const link = field(field(body, "links"), "next");
  if (typeof link === "string" && link !== "") {
    let url: URL;
    try {
      url = new URL(link.startsWith("api.miro.com/") ? `https://${link}` : link);
    } catch {
      throw new MiroToolError(`Miro ${tool} failed: the next page link is not a URL.`, "invalid_response");
    }
    // `path` holds only encodeURIComponent output of checked ids, so decoding it cannot throw.
    const samePath = url.pathname === `/v2${path}` || url.pathname === `/v2${decodeURIComponent(path)}`;
    if (url.origin !== MIRO_API_ORIGIN || url.username !== "" || url.password !== "" || !samePath) {
      throw new MiroToolError(`Miro ${tool} failed: the next page link leaves the Miro API.`, "invalid_response");
    }
    const query: Query = [];
    for (const [key, value] of url.searchParams) query.push([key, value]);
    return { path, query };
  }
  return undefined;
}

async function listAll(
  tool: MiroToolName,
  key: string,
  path: string,
  filters: Query,
  project: (value: unknown) => JsonObject,
  call: Call,
  settings: Settings,
  context: ToolExecutionContext
): Promise<JsonObject> {
  const records: JsonObject[] = [];
  let truncated = false;
  let page: { readonly path: string; readonly query: Query } | undefined = { path, query: [] };
  let pages = 0;
  while (page !== undefined) {
    if (pages >= settings.maxPages) { truncated = true; break; }
    pages += 1;
    const query: Query = (page.query.length === 0 ? filters : page.query).filter(([name]) => name !== "limit");
    query.push(["limit", String(Math.min(MAX_PAGE_SIZE, settings.maxResults - records.length))]);
    const { body } = await call(tool, { method: "GET", path, query }, context);
    const data = field(body, "data");
    if (!Array.isArray(data)) throw new MiroToolError(`Miro ${tool} failed: the response is not a list.`, "invalid_response");
    const room = settings.maxResults - records.length;
    for (const entry of data.slice(0, room)) records.push(project(entry));
    const following = nextPage(body, path, filters, tool);
    if (data.length > room || (following !== undefined && records.length >= settings.maxResults)) { truncated = true; break; }
    page = following;
  }
  return capResult(key, records, truncated);
}

function capResult(key: string, records: JsonObject[], truncated: boolean): JsonObject {
  let kept = records;
  let cut = truncated;
  while (kept.length > 0 && new TextEncoder().encode(JSON.stringify({ [key]: kept, truncated: true })).length > MIRO_MAX_RESULT_BYTES) {
    kept = kept.slice(0, kept.length - 1);
    cut = true;
  }
  return { [key]: kept, truncated: cut };
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof MiroToolError) throw error;
      throw new MiroToolError(`Miro ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isPrintableAscii(token)) {
    throw new MiroToolError(`Miro ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): MiroToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function isCodeChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45 || code === 46;
}

function vendorCode(value: unknown): string | undefined {
  const raw = typeof value === "number" ? String(value) : value;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) return undefined;
  for (let i = 0; i < raw.length; i += 1) if (!isCodeChar(raw.charCodeAt(i))) return undefined;
  return raw;
}

async function miroRequest(
  settings: Settings,
  tool: string,
  request: Request,
  context: ToolExecutionContext
): Promise<{ readonly body: unknown; readonly raw: string }> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const aborted = (): MiroToolError => new MiroToolError(`Miro ${tool} failed: the call was cancelled.`, "aborted");
  if (cancelled()) throw aborted();
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): MiroToolError => cancelled()
    ? aborted()
    : new MiroToolError(`Miro ${tool} failed: no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const url = `${MIRO_API_BASE}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as MiroFetch | undefined);
  if (typeof fetchImpl !== "function") throw new MiroToolError(`Miro ${tool} failed: no fetch is available.`, "http_error");
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal,
      redirect: "manual"
    })));
    status = response.status;
    ok = response.ok;
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof MiroToolError) throw error;
    if (signal.aborted) throw stopped();
    throw new MiroToolError(`Miro ${tool} failed: the request did not complete.`, "http_error");
  }
  let parsed: unknown;
  try {
    parsed = text === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!ok || status < 200 || status >= 300) {
    const miroCode = vendorCode(field(parsed, "code"));
    throw new MiroToolError(`Miro ${tool} failed: HTTP ${status}${miroCode === undefined ? "" : ` (${miroCode})`}.`, statusCode(status), status, miroCode);
  }
  if (request.method === "DELETE" && text === "") return { body: undefined, raw: text };
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MiroToolError(`Miro ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return { body: parsed, raw: text };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function textOf(value: unknown, max = MAX_PROJECTED_TEXT): string | undefined {
  return typeof value === "string" ? (value.length > max ? textStart(value, max) : value) : undefined;
}

function put(out: Record<string, JsonValue>, key: string, value: JsonValue | undefined): void {
  if (value !== undefined) out[key] = value;
}

/** A board: `id`, `name`, `description` (at most 1000 characters), `viewLink`, `modifiedAt`. */
function projectBoard(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", textOf(field(value, "id"), MIRO_MAX_ID_LENGTH));
  put(out, "name", textOf(field(value, "name"), 255));
  put(out, "description", textOf(field(value, "description")));
  put(out, "viewLink", textOf(field(value, "viewLink"), 2048));
  put(out, "modifiedAt", textOf(field(value, "modifiedAt"), 64));
  return out;
}

/** An item: `id`, `type`, `content` or `title` and `description` (each at most 1000 characters), `x`, `y`, `parentId`. */
function projectItem(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", textOf(field(value, "id"), MIRO_MAX_ID_LENGTH));
  put(out, "type", textOf(field(value, "type"), 64));
  const data = field(value, "data");
  put(out, "content", textOf(field(data, "content")));
  put(out, "title", textOf(field(data, "title")));
  put(out, "description", textOf(field(data, "description")));
  const position = field(value, "position");
  const x = field(position, "x");
  const y = field(position, "y");
  if (typeof x === "number" && Number.isFinite(x)) out.x = x;
  if (typeof y === "number" && Number.isFinite(y)) out.y = y;
  const parent = field(value, "parent");
  put(out, "parentId", textOf(field(parent, "id"), MIRO_MAX_ID_LENGTH));
  return out;
}
import { textStart } from "../society-text-cut.js";
