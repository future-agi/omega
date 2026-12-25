/**
 * Native Webflow connector: tools an agent uses to read Webflow sites, CMS collections and collection
 * items, and, behind approval, to create, update, publish and delete items.
 *
 * Every request goes to the Webflow Data API v2 with the access token in the `Authorization` header only.
 * The token does not appear in a tool result, an error or a trace: errors carry the HTTP status and Webflow's
 * machine error code, not the response body, the request body or Webflow's message. Results are compact
 * projections of Webflow objects (listed per tool below) and whole records only: a result is capped at
 * {@link WEBFLOW_MAX_RESULT_BYTES} bytes of JSON, and a list that does not fit says `truncated: true`.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"`; publishing
 * and deleting items are `"critical"`, because they change or remove content on the live site. The runtime
 * asks the `approveTool` handler before each write and refuses the write when there is none. The delete tool
 * is present unless `allowDelete` is `false` or `readOnly` is `true`.
 *
 * Input caps: ids are 1 to 64 characters of letters, digits, `_` and `-`; `fieldData` holds at most 100
 * fields with names of at most 64 characters, strings of at most 20,000 characters, nesting of at most 4
 * levels and at most 100,000 characters of JSON in all; `publish_items` takes at most 100 ids.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The Webflow Data API root every request goes to. */
const WEBFLOW_API_BASE_URL = "https://api.webflow.com/v2";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const WEBFLOW_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns: the ceiling `maxResults` can be set to. The default is 25. */
export const WEBFLOW_MAX_RESULTS = 100;

/** The most bytes of JSON one tool result holds; a longer list is cut at a whole record and marked `truncated`. */
export const WEBFLOW_MAX_RESULT_BYTES = 100_000;

const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_ID_LENGTH = 64;
const MAX_TOKEN_LENGTH = 4096;
const MAX_FIELD_NAME_LENGTH = 64;
const MAX_FIELDS = 100;
const MAX_FIELD_STRING = 20_000;
const MAX_FIELD_DEPTH = 4;
const MAX_BODY_CHARS = 100_000;
const MAX_PUBLISH_IDS = 100;
const MAX_PROJECTED_STRING = 2_000;
const MAX_PROJECTED_FIELDS = 50;
const MAX_PROJECTED_ARRAY = 20;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_RESPONSE_CHARS = 5_000_000;

/** The names of the tools {@link createWebflowTools} returns. */
export type WebflowToolName =
  | "webflow_list_sites"
  | "webflow_list_collections"
  | "webflow_list_items"
  | "webflow_get_item"
  | "webflow_create_item"
  | "webflow_update_item"
  | "webflow_publish_items"
  | "webflow_delete_item";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Requests set `redirect: "manual"`, so a redirect answers with its 3xx status.
 */
export type WebflowFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createWebflowTools}. Pass exactly one of `token` and `getToken`. */
export interface WebflowToolsOptions {
  /** A Webflow API token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: WebflowFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link WEBFLOW_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list call returns, from 1 to {@link WEBFLOW_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages `webflow_list_items` follows in one call, from 1 to 50. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Webflow. `true` or `false`; default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete tool. `true` or `false`; default `true`. It is dropped when `readOnly` is `true`. */
  readonly allowDelete?: boolean;
}

/** Why a Webflow tool call failed. */
export type WebflowToolErrorCode =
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
 * A failed Webflow call. The message names the tool, the HTTP status and Webflow's error code; it does not hold
 * the token, the request body, the response body or Webflow's own message.
 */
export class WebflowToolError extends Error {
  /** What failed. */
  readonly code: WebflowToolErrorCode;
  /** The HTTP status Webflow answered with, when it answered. */
  readonly status: number | undefined;
  /** Webflow's machine error code, such as `not_found` or `validation_error`, when it sent one. */
  readonly webflowCode: string | undefined;

  constructor(message: string, code: WebflowToolErrorCode, status?: number, webflowCode?: string) {
    super(message);
    this.name = "WebflowToolError";
    this.code = code;
    this.status = status;
    this.webflowCode = webflowCode;
  }
}

const WEBFLOW_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "webflow",
  description: "A Webflow API token."
};

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: WebflowFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** A path under the API root, or a full same-origin URL for a next page. */
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
}

type Call = (name: WebflowToolName, request: Request, context: ToolExecutionContext) => Promise<unknown>;

/**
 * Create the Webflow tools: four read tools and, unless `readOnly` is set, three write tools and (unless
 * `allowDelete` is `false`) a delete tool, all of which need approval. Throws a `TypeError` when neither or
 * both of `token` and `getToken` are given, or an option is out of range. Options are read as own properties
 * only.
 *
 * Projected fields. Site: `id`, `displayName`, `shortName`, `lastPublished`, `lastUpdated`, `timeZone`.
 * Collection: `id`, `displayName`, `singularName`, `slug`, `lastUpdated`. Item: `id`, `isDraft`,
 * `isArchived`, `lastUpdated`, `lastPublished`, `fieldData` (primitive values and short arrays of them,
 * strings cut at 2,000 characters, at most 50 fields).
 */
export function createWebflowTools(options: WebflowToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call: Call = (name, request, context) => webflowRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "webflow_list_sites",
      description: "List the Webflow sites the token can access.",
      inputSchema: objectSchema({}, []),
      annotations: readAnnotations("List Webflow sites"),
      async execute(_input, context) {
        const body = await call("webflow_list_sites", { method: "GET", path: "/sites" }, context);
        return listResult("webflow_list_sites", field(body, "sites"), projectSite, settings);
      }
    },
    {
      name: "webflow_list_collections",
      description: "List the CMS collections of one Webflow site.",
      inputSchema: objectSchema({ siteId: { type: "string", description: "The Webflow site id." } }, ["siteId"]),
      annotations: readAnnotations("List Webflow collections"),
      async execute(input, context) {
        const siteId = idField(input, "siteId", "webflow_list_collections");
        const body = await call("webflow_list_collections", { method: "GET", path: `/sites/${encodeURIComponent(siteId)}/collections` }, context);
        return listResult("webflow_list_collections", field(body, "collections"), projectCollection, settings);
      }
    },
    {
      name: "webflow_list_items",
      description: `List the items of one CMS collection, ${settings.maxResults} at most per call. A result with truncated true has more items: pass nextOffset as offset.`,
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        offset: { type: "integer", minimum: 0, description: "Skip this many items: the nextOffset of the previous result." }
      }, ["collectionId"]),
      annotations: readAnnotations("List Webflow items"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_list_items");
        const offset = optionalOffset(input, "webflow_list_items");
        return listItems(settings, call, collectionId, offset, context);
      }
    },
    {
      name: "webflow_get_item",
      description: "Retrieve one CMS item by collection id and item id.",
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        itemId: { type: "string", description: "The item id." }
      }, ["collectionId", "itemId"]),
      annotations: readAnnotations("Get Webflow item"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_get_item");
        const itemId = idField(input, "itemId", "webflow_get_item");
        const body = await call("webflow_get_item", { method: "GET", path: itemPath(collectionId, itemId) }, context);
        return capObject(projectItem(body));
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "webflow_create_item",
      description: "Create a CMS item from its field data. It is a draft unless isDraft is false. Needs approval.",
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        fieldData: { type: "object", description: "The item's fields by slug, such as name and slug." },
        isDraft: { type: "boolean", description: "Create the item as a draft. Default true." }
      }, ["collectionId", "fieldData"]),
      annotations: writeAnnotations("Create Webflow item", "high"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_create_item");
        const fieldData = fieldDataOf(input, "webflow_create_item");
        const isDraft = optionalBoolean(input, "isDraft", "webflow_create_item") ?? true;
        const body = await call("webflow_create_item", {
          method: "POST", path: `/collections/${encodeURIComponent(collectionId)}/items`, body: { isDraft, fieldData }
        }, context);
        return capObject(projectItem(body));
      }
    },
    {
      name: "webflow_update_item",
      description: "Update the fields of one CMS item; fields not named keep their value. Needs approval.",
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        itemId: { type: "string", description: "The item id." },
        fieldData: { type: "object", description: "The fields to change, by slug." }
      }, ["collectionId", "itemId", "fieldData"]),
      annotations: writeAnnotations("Update Webflow item", "high"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_update_item");
        const itemId = idField(input, "itemId", "webflow_update_item");
        const fieldData = fieldDataOf(input, "webflow_update_item");
        const body = await call("webflow_update_item", {
          method: "PATCH", path: itemPath(collectionId, itemId), body: { fieldData }
        }, context);
        return capObject(projectItem(body));
      }
    },
    {
      name: "webflow_publish_items",
      description: "Publish CMS items, which changes the live site. Needs approval.",
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        itemIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_PUBLISH_IDS, description: "The ids of the items to publish." }
      }, ["collectionId", "itemIds"]),
      annotations: writeAnnotations("Publish Webflow items", "critical"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_publish_items");
        const itemIds = idList(input, "itemIds", "webflow_publish_items");
        const body = await call("webflow_publish_items", {
          method: "POST", path: `/collections/${encodeURIComponent(collectionId)}/items/publish`, body: { itemIds }
        }, context);
        const published = field(body, "publishedItemIds");
        // Only ids Webflow confirms are reported as live; a missing list is not read as success.
        if (!Array.isArray(published)) throw new WebflowToolError("Webflow webflow_publish_items failed: the response does not list the published items.", "invalid_response");
        const ids = published.filter((id): id is string => typeof id === "string").slice(0, MAX_PUBLISH_IDS);
        const errors = field(body, "errors");
        return Array.isArray(errors) && errors.length > 0 ? { publishedItemIds: ids, failedCount: errors.length } : { publishedItemIds: ids };
      }
    }
  );
  if (settings.allowDelete) {
    tools.push({
      name: "webflow_delete_item",
      description: "Delete one CMS item; it is removed from the live site too. Needs approval.",
      inputSchema: objectSchema({
        collectionId: { type: "string", description: "The CMS collection id." },
        itemId: { type: "string", description: "The item id." }
      }, ["collectionId", "itemId"]),
      annotations: writeAnnotations("Delete Webflow item", "critical"),
      async execute(input, context) {
        const collectionId = idField(input, "collectionId", "webflow_delete_item");
        const itemId = idField(input, "itemId", "webflow_delete_item");
        await call("webflow_delete_item", { method: "DELETE", path: itemPath(collectionId, itemId) }, context);
        return { deleted: true, itemId };
      }
    });
  }
  return tools;
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A field the caller's object holds itself; inherited fields, even from an `Object.create` base, read as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function isTokenChar(code: number): boolean {
  return code >= 0x21 && code <= 0x7e;
}

/** A token is 1 to 4,096 printable ASCII characters without spaces; checked by hand, with no pattern. */
function validToken(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) if (!isTokenChar(value.charCodeAt(i))) return false;
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (value !== true && value !== false) throw new TypeError(`createWebflowTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, min: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`createWebflowTools: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readSettings(options: WebflowToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createWebflowTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && !validToken(token)) {
    throw new TypeError("createWebflowTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createWebflowTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createWebflowTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createWebflowTools: fetch must be a function.");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as WebflowFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", WEBFLOW_DEFAULT_TIMEOUT_MS, 1, MAX_TIMER_MS),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, 1, WEBFLOW_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, 1, 50),
    readOnly: booleanOption(options, "readOnly", false),
    allowDelete: booleanOption(options, "allowDelete", true)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Tool builders and annotations

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["workspace-content"], auth: [WEBFLOW_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["workspace-content"], auth: [WEBFLOW_AUTH] };
}

function itemPath(collectionId: string, itemId: string): string {
  return `/collections/${encodeURIComponent(collectionId)}/items/${encodeURIComponent(itemId)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, bounded checks, no patterns)

function invalid(tool: string, problem: string): WebflowToolError {
  return new WebflowToolError(`Webflow ${tool} failed: ${problem}.`, "invalid_input");
}

function isIdChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x2d;
}

/** The length is capped before any character is looked at. */
function validId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) if (!isIdChar(value.charCodeAt(i))) return false;
  return true;
}

function idField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (!validId(value)) throw invalid(tool, `${key} must be a Webflow id of 1 to ${MAX_ID_LENGTH} letters, digits, underscores or hyphens`);
  return value;
}

function idList(input: JsonObject, key: string, tool: string): string[] {
  const value = own(input, key);
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PUBLISH_IDS) {
    throw invalid(tool, `${key} must be a list of 1 to ${MAX_PUBLISH_IDS} ids`);
  }
  const ids: string[] = [];
  for (const entry of value as unknown[]) {
    if (!validId(entry)) throw invalid(tool, `${key} must hold Webflow ids of 1 to ${MAX_ID_LENGTH} letters, digits, underscores or hyphens`);
    ids.push(entry);
  }
  return ids;
}

function optionalBoolean(input: JsonObject, key: string, tool: string): boolean | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (value !== true && value !== false) throw invalid(tool, `${key} must be true or false`);
  return value;
}

function optionalOffset(input: JsonObject, tool: string): number {
  const value = own(input, "offset");
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(tool, "offset must be a non-negative integer");
  return value;
}

/** A plain JSON value of bounded depth and string length; objects are rebuilt from their own properties only. */
function cleanValue(value: unknown, depth: number, tool: string): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalid(tool, "fieldData numbers must be finite");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_FIELD_STRING) throw invalid(tool, `fieldData strings hold at most ${MAX_FIELD_STRING} characters`);
    return value;
  }
  if (depth >= MAX_FIELD_DEPTH) throw invalid(tool, `fieldData nests at most ${MAX_FIELD_DEPTH} levels`);
  if (Array.isArray(value)) {
    if (value.length > MAX_FIELDS) throw invalid(tool, `fieldData lists hold at most ${MAX_FIELDS} entries`);
    return value.map((entry: unknown) => cleanValue(entry, depth + 1, tool));
  }
  if (typeof value === "object") return cleanObject(value, depth + 1, tool);
  throw invalid(tool, "fieldData must be plain JSON");
}

function cleanObject(value: object, depth: number, tool: string): JsonObject {
  const keys = Object.keys(value);
  if (keys.length > MAX_FIELDS) throw invalid(tool, `fieldData holds at most ${MAX_FIELDS} fields`);
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (key.length === 0 || key.length > MAX_FIELD_NAME_LENGTH || key === "__proto__") {
      throw invalid(tool, `fieldData field names are 1 to ${MAX_FIELD_NAME_LENGTH} characters`);
    }
    Object.defineProperty(out, key, { value: cleanValue(ownField(value, key), depth, tool), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function fieldDataOf(input: JsonObject, tool: string): JsonObject {
  const value = own(input, "fieldData");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(tool, "fieldData must be an object");
  const clean = cleanObject(value, 0, tool);
  if (Object.keys(clean).length === 0) throw invalid(tool, "fieldData must name at least one field");
  if (JSON.stringify(clean).length > MAX_BODY_CHARS) throw invalid(tool, `fieldData holds at most ${MAX_BODY_CHARS} characters of JSON`);
  return clean;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

const API_BASE = new URL(WEBFLOW_API_BASE_URL);

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof WebflowToolError) throw error;
      throw new WebflowToolError(`Webflow ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (!validToken(token)) throw new WebflowToolError(`Webflow ${tool} failed: the token could not be read.`, "credential_unavailable");
  return token;
}

/** Webflow's machine error code: 1 to 64 lowercase letters, digits and underscores, checked by hand. */
function vendorCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return undefined;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x5f)) return undefined;
  }
  return value;
}

function statusCode(status: number): WebflowToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function buildUrl(request: Request): string {
  if (request.path.startsWith("https://")) return request.path;
  const query = request.query === undefined || request.query.length === 0
    ? ""
    : `?${request.query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`;
  return `${WEBFLOW_API_BASE_URL}${request.path}${query}`;
}

async function webflowRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: WebflowToolErrorCode, status?: number, webflowCode?: string): WebflowToolError =>
    new WebflowToolError(`Webflow ${tool} failed: ${problem}`, code, status, webflowCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): WebflowToolError => cancelled()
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
  const url = buildUrl(request);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as WebflowFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal,
      redirect: "manual"
    })));
    status = response.status;
    ok = response.ok;
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof WebflowToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  let body: unknown;
  if (text.length <= MAX_RESPONSE_CHARS) {
    try {
      body = text === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  if (!ok || (status >= 300 && status < 400)) {
    const code = vendorCode(field(body, "code"));
    throw fail(`HTTP ${status}${code === undefined ? "" : ` (${code})`}.`, statusCode(status), status, code);
  }
  if (request.method === "DELETE") return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw fail("the response is not a JSON object.", "invalid_response", status);
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// Paging and results

async function listItems(
  settings: Settings,
  call: Call,
  collectionId: string,
  startOffset: number,
  context: ToolExecutionContext
): Promise<JsonObject> {
  const name = "webflow_list_items";
  const perPage = Math.min(settings.maxResults, WEBFLOW_MAX_RESULTS);
  const base = `/collections/${encodeURIComponent(collectionId)}/items`;
  let request: Request = { method: "GET", path: base, query: [["limit", String(perPage)], ["offset", String(startOffset)]] };
  const collected: JsonObject[] = [];
  let offset = startOffset;
  let total: number | undefined;
  let more = false;
  for (let pages = 0; ; pages += 1) {
    const page = await call(name, request, context);
    const items = field(page, "items");
    if (!Array.isArray(items)) throw new WebflowToolError(`Webflow ${name} failed: the response is not a list.`, "invalid_response");
    for (const item of items) collected.push(projectItem(item));
    offset += items.length;
    const pagination = field(page, "pagination");
    const reported = field(pagination, "total");
    if (typeof reported === "number" && Number.isFinite(reported)) total = reported;
    const link = field(pagination, "next");
    let next: Request | undefined;
    if (typeof link === "string" && link !== "") {
      next = { method: "GET", path: sameOrigin(link, name) };
    } else if (items.length > 0 && total !== undefined && offset < total) {
      next = { method: "GET", path: base, query: [["limit", String(perPage)], ["offset", String(offset)]] };
    }
    if (next === undefined) break;
    more = true;
    if (collected.length >= settings.maxResults || pages + 1 >= settings.maxPages) break;
    more = false;
    request = next;
  }
  const kept = collected.slice(0, settings.maxResults);
  const fit = capRecords(kept);
  const truncated = more || collected.length > kept.length || fit.length < kept.length;
  const result: Record<string, JsonValue> = { items: fit, truncated };
  if (total !== undefined) result.total = total;
  if (truncated) result.nextOffset = startOffset + fit.length;
  return result;
}

/** A next-page link is followed only when it points at the pinned API origin, over https. */
function sameOrigin(link: string, tool: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new WebflowToolError(`Webflow ${tool} failed: the next page link is not a URL.`, "invalid_response");
  }
  if (url.origin !== API_BASE.origin || url.username !== "" || url.password !== "") {
    throw new WebflowToolError(`Webflow ${tool} failed: the next page link points at another origin.`, "invalid_response");
  }
  return url.href;
}

function listResult(tool: string, list: unknown, project: (value: unknown) => JsonObject, settings: Settings): JsonObject {
  if (!Array.isArray(list)) throw new WebflowToolError(`Webflow ${tool} failed: the response is not a list.`, "invalid_response");
  const kept = list.slice(0, settings.maxResults).map(project);
  const fit = capRecords(kept);
  return { items: fit, truncated: list.length > fit.length };
}

/** Whole records only: stop before the record that would push the JSON past the cap. */
function capRecords(records: JsonObject[]): JsonObject[] {
  const out: JsonObject[] = [];
  let bytes = 2;
  for (const record of records) {
    bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    if (bytes > WEBFLOW_MAX_RESULT_BYTES) break;
    out.push(record);
  }
  return out;
}

/** One record is returned whole or, when it alone is over the cap, with its field data dropped. */
function capObject(record: JsonObject): JsonObject {
  if (Buffer.byteLength(JSON.stringify(record)) <= WEBFLOW_MAX_RESULT_BYTES) return record;
  const { fieldData: _dropped, ...rest } = record;
  return { ...rest, truncated: true };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (v === null || typeof v === "number" || typeof v === "boolean") out[key] = v;
    else if (typeof v === "string") out[key] = textStart(v, MAX_PROJECTED_STRING);
  }
  return out;
}

function projectSite(value: unknown): JsonObject {
  return pick(value, ["id", "displayName", "shortName", "lastPublished", "lastUpdated", "timeZone"]);
}

function projectCollection(value: unknown): JsonObject {
  return pick(value, ["id", "displayName", "singularName", "slug", "lastUpdated"]);
}

function projectScalar(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return textStart(value, MAX_PROJECTED_STRING);
  return undefined;
}

function projectFieldData(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, JsonValue> = {};
  for (const key of Object.keys(value).slice(0, MAX_PROJECTED_FIELDS)) {
    const entry = ownField(value, key);
    const scalar = projectScalar(entry);
    if (scalar !== undefined) {
      Object.defineProperty(out, key, { value: scalar, enumerable: true, writable: true, configurable: true });
    } else if (Array.isArray(entry)) {
      const list = entry.slice(0, MAX_PROJECTED_ARRAY).map(projectScalar).filter((v): v is JsonValue => v !== undefined);
      Object.defineProperty(out, key, { value: list, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

function projectItem(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(value, ["id", "isDraft", "isArchived", "lastUpdated", "lastPublished"]) };
  const fieldData = projectFieldData(field(value, "fieldData"));
  if (fieldData !== undefined) out.fieldData = fieldData;
  return out;
}
import { textStart } from "../society-text-cut.js";
