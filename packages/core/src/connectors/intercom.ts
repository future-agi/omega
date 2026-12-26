/**
 * Native Intercom connector: tools an agent uses to search contacts and conversations, read a conversation with its parts
 * and list the workspace's admins, and, behind approval, to reply to (or leave a note on) a conversation, close and assign
 * it, add a note to a contact and (unless `allowDelete` is false) delete a contact.
 *
 * Every request goes to the Intercom REST API (https://developers.intercom.com/docs/references/rest-api/api.intercom.io)
 * of the workspace's region, `https://api.intercom.io`, `https://api.eu.intercom.io` or `https://api.au.intercom.io`, with
 * the access token in the `Authorization` header only, as a bearer, and the pinned `Intercom-Version` header
 * {@link INTERCOM_API_VERSION}. The module does no OAuth; the caller supplies the token, or a `getToken` function that
 * returns a fresh one for each request. The token never appears in a tool result, an error or a trace, and an error carries
 * the HTTP status and Intercom's short error code, never the message or the response body.
 *
 * A search takes one field from a fixed list, one operator from a fixed list and one value, so a model cannot query custom
 * attributes or build a compound query. A search follows only `pages.next.starting_after`, up to `maxPages` and
 * `maxResults`. Message bodies are returned as plain text, capped. Read tools are `readOnly` and low risk. Write tools are
 * `destructive` with risk `"high"` (deleting a contact `"critical"`), so the runtime asks the `approveTool` handler before
 * each call and refuses the call when there is none. A write is never retried; a read that gets a 429 waits for
 * `Retry-After`, at most 30 s, and retries once.
 */

import { ownField, regExpTest, setOwn } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The `Intercom-Version` header every request sends. */
export const INTERCOM_API_VERSION = "2.11";

/** The API origin of each Intercom region; `region` picks one. */
export const INTERCOM_API_BASE_URLS = {
  us: "https://api.intercom.io",
  eu: "https://api.eu.intercom.io",
  au: "https://api.au.intercom.io"
} as const;

/** Milliseconds one request may take before it is aborted, unless `timeoutMs` overrides it. */
export const INTERCOM_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one search or list call returns: `maxResults` can only lower it from this. */
export const INTERCOM_MAX_RESULTS = 1000;

/** Records a search or list call returns when `maxResults` is not set. */
export const INTERCOM_DEFAULT_MAX_RESULTS = 100;

/** The contact fields `intercom_search_contacts` can filter on. */
export const INTERCOM_CONTACT_SEARCH_FIELDS = ["email", "name", "phone", "external_id", "role", "created_at", "updated_at", "last_seen_at"] as const;

/** The conversation fields `intercom_search_conversations` can filter on. */
export const INTERCOM_CONVERSATION_SEARCH_FIELDS = [
  "state", "open", "read", "priority", "admin_assignee_id", "team_assignee_id", "contact_ids", "created_at", "updated_at", "source.author.email"
] as const;

/** The search operators: equals, not equals, contains, does not contain, starts with, ends with, greater than, less than. */
export const INTERCOM_SEARCH_OPERATORS = ["=", "!=", "~", "!~", "^", "$", ">", "<"] as const;

/** The names of the tools {@link createIntercomTools} returns. */
export type IntercomToolName =
  | "intercom_search_contacts"
  | "intercom_search_conversations"
  | "intercom_get_conversation"
  | "intercom_list_admins"
  | "intercom_reply"
  | "intercom_close_conversation"
  | "intercom_assign_conversation"
  | "intercom_create_contact_note"
  | "intercom_delete_contact";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that records each
 * request. `headers` is read only for `Retry-After`.
 */
export type IntercomFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createIntercomTools}. Pass exactly one of `token` and `getToken`. */
export interface IntercomToolsOptions {
  /** An Intercom access token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /** Returns the token for each request. A rejection fails the call with code `credential_unavailable`, without its message. */
  readonly getToken?: () => string | Promise<string>;
  /** The workspace's data region: `"us"` (the default), `"eu"` or `"au"`. See {@link INTERCOM_API_BASE_URLS}. */
  readonly region?: keyof typeof INTERCOM_API_BASE_URLS;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: IntercomFetch;
  /** The API origin: https, or http on a loopback host; no path, query or credentials. Overrides `region`; for tests. */
  readonly baseUrl?: string;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link INTERCOM_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one search or list call returns, 1 to {@link INTERCOM_MAX_RESULTS}. Default {@link INTERCOM_DEFAULT_MAX_RESULTS}. */
  readonly maxResults?: number;
  /** The most pages one search follows, 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Default `false`. Any value other than `true` or `false` throws a `TypeError`. */
  readonly readOnly?: boolean;
  /** Return `intercom_delete_contact`. Default `true`; set `false` to leave it out. Ignored with `readOnly`. Any value other than `true` or `false` throws a `TypeError`. */
  readonly allowDelete?: boolean;
}

/** Why an Intercom call failed. */
export type IntercomToolErrorCode =
  | "invalid_input"
  | "credential_unavailable"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "timeout"
  | "aborted"
  | "http_error"
  | "invalid_response";

/**
 * A failed Intercom call. The message names the tool, the HTTP status and Intercom's short error code; it never holds the
 * token, the request body or the response body. A write is never retried, and one whose outcome is unknown (a timeout or a
 * dropped connection) may have been applied: read the conversation before repeating it.
 */
export class IntercomToolError extends Error {
  /** What failed. */
  readonly code: IntercomToolErrorCode;
  /** The HTTP status Intercom answered with. */
  readonly status: number | undefined;
  /** Intercom's short error code, such as `not_found`, when it sent one of at most 64 lowercase letters, digits and underscores. */
  readonly intercomCode: string | undefined;

  constructor(message: string, code: IntercomToolErrorCode, status?: number, intercomCode?: string) {
    super(message);
    this.name = "IntercomToolError";
    this.code = code;
    this.status = status;
    this.intercomCode = intercomCode;
  }
}

const AUTH: ToolAuthRequirement = { type: "http", scheme: "bearer", name: "intercom", description: "An Intercom access token." };

const MAX_PAGES_LIMIT = 100;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGE_SIZE = 150;
const MAX_VALUE = 256;
const MAX_BODY = 10_000;
const MAX_TEXT = 4000;
const MAX_HTML = 20_000;
const MAX_PARTS = 100;
const MAX_RESULT_CHARS = 200_000;
const MAX_RETRY_WAIT_MS = 30_000;
// The largest delay a timer takes; AbortSignal.timeout throws a RangeError above it.
const MAX_TIMEOUT_MS = 2_147_483_647;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const ID_PATTERN = /^[A-Za-z0-9]{1,64}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9+/=_-]{1,512}$/;
const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const SECONDS_PATTERN = /^\d{1,6}$/;
const REPLY_TYPES = ["comment", "note"] as const;

interface Request {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: Array<readonly [string, string]>;
  readonly body?: JsonObject;
  /** A read: a 429 is retried once. */
  readonly read: boolean;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: IntercomFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

/**
 * Create the Intercom tools: four read tools and, unless `readOnly` is set, four write tools that need approval
 * (`intercom_reply`, `intercom_close_conversation`, `intercom_assign_conversation`, `intercom_create_contact_note`) and,
 * unless `allowDelete` is false, `intercom_delete_contact`. Throws a `TypeError` when neither or both of `token` and
 * `getToken` are given, `region` is not one of us, eu and au, `readOnly` or `allowDelete` is not `true` or `false`, or
 * an option is out of range. Options are read as own
 * properties only.
 */
export function createIntercomTools(options: IntercomToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call = (tool: string, request: Request, context: ToolExecutionContext) => intercomRequest(settings, tool, request, context);
  const adminSchema: JsonObject = { type: "string", description: "The id of the admin the action is made as (see intercom_list_admins)." };
  const conversationSchema: JsonObject = { type: "string", description: "The conversation id." };
  const searchTool = (name: IntercomToolName, title: string, what: string, endpoint: string, fields: readonly string[], resultKey: string, project: (raw: unknown) => JsonObject): ToolDefinition => ({
    name,
    description: `Search ${what} where one field compares to a value. Fields: ${fields.join(", ")}. Operators: ${INTERCOM_SEARCH_OPERATORS.join(" ")}. Returns at most ${settings.maxResults}.`,
    inputSchema: objectSchema({
      field: { type: "string", enum: [...fields], description: "The field to compare." },
      operator: { type: "string", enum: [...INTERCOM_SEARCH_OPERATORS], description: "= equals, != not equals, ~ contains, !~ does not contain, ^ starts with, $ ends with, > greater than, < less than." },
      value: { type: ["string", "number", "boolean"], description: `The value: a string of at most ${MAX_VALUE} characters, a number (timestamps are Unix seconds) or a boolean.` }
    }, ["field", "operator", "value"]),
    annotations: readAnnotations(title),
    async execute(input, context) {
      const query = searchQuery(input, fields, name);
      const page = await collect(settings, name, endpoint, query, project, context);
      return { [resultKey]: page.items, truncated: page.truncated };
    }
  });
  const tools: ToolDefinition[] = [
    searchTool("intercom_search_contacts", "Search Intercom contacts", "contacts (users and leads)", "/contacts/search", INTERCOM_CONTACT_SEARCH_FIELDS, "contacts", projectContact),
    searchTool("intercom_search_conversations", "Search Intercom conversations", "conversations", "/conversations/search", INTERCOM_CONVERSATION_SEARCH_FIELDS, "conversations", projectConversationSummary),
    {
      name: "intercom_get_conversation",
      description: `Read one conversation with its parts (replies, notes, assignments), oldest first. Bodies are plain text, cut at ${MAX_TEXT} characters; at most ${MAX_PARTS} parts.`,
      inputSchema: objectSchema({ id: conversationSchema }, ["id"]),
      annotations: readAnnotations("Get Intercom conversation"),
      async execute(input, context) {
        const tool = "intercom_get_conversation";
        const id = idValue(own(input, "id"), "id", tool);
        return projectConversation(await call(tool, { method: "GET", path: `/conversations/${encodeURIComponent(id)}`, read: true }, context));
      }
    },
    {
      name: "intercom_list_admins",
      description: `List the workspace's admins and whether each is away. Returns at most ${settings.maxResults}.`,
      inputSchema: objectSchema({}, []),
      annotations: readAnnotations("List Intercom admins"),
      async execute(_input, context) {
        const tool = "intercom_list_admins";
        const body = await call(tool, { method: "GET", path: "/admins", read: true }, context);
        const list = field(body, "admins") ?? [];
        if (!Array.isArray(list)) throw new IntercomToolError(`Intercom ${tool} failed: the response is not a list.`, "invalid_response");
        const page = capped(list, (raw) => pick(raw, ["id", "name", "email", "away_mode_enabled"]), settings.maxResults);
        return { admins: page.items, truncated: page.truncated };
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "intercom_reply",
      description: "Reply in a conversation as an admin: type comment is sent to the customer, type note is an internal note. type is required. Needs approval.",
      inputSchema: objectSchema({
        conversationId: conversationSchema,
        adminId: adminSchema,
        body: { type: "string", description: `The message, 1 to ${MAX_BODY} characters.` },
        type: { type: "string", enum: [...REPLY_TYPES], description: "comment: the customer sees it. note: only the team sees it. No default." }
      }, ["conversationId", "adminId", "body", "type"]),
      annotations: writeAnnotations("Reply to Intercom conversation", "high"),
      async execute(input, context) {
        const tool = "intercom_reply";
        const id = idValue(own(input, "conversationId"), "conversationId", tool);
        const admin = idValue(own(input, "adminId"), "adminId", tool);
        const body = text(own(input, "body"), "body", MAX_BODY, tool);
        const type = own(input, "type");
        if (typeof type !== "string" || !REPLY_TYPES.includes(type as typeof REPLY_TYPES[number])) throw invalid(tool, "type must be comment or note");
        return projectConversationSummary(await call(tool, {
          method: "POST", path: `/conversations/${encodeURIComponent(id)}/reply`, body: { message_type: type, type: "admin", admin_id: admin, body }, read: false
        }, context));
      }
    },
    {
      name: "intercom_close_conversation",
      description: "Close a conversation as an admin, with an optional closing message the customer sees. Needs approval.",
      inputSchema: objectSchema({
        conversationId: conversationSchema,
        adminId: adminSchema,
        body: { type: "string", description: `A closing message, 1 to ${MAX_BODY} characters.` }
      }, ["conversationId", "adminId"]),
      annotations: writeAnnotations("Close Intercom conversation", "high"),
      async execute(input, context) {
        const tool = "intercom_close_conversation";
        const id = idValue(own(input, "conversationId"), "conversationId", tool);
        const payload: Record<string, JsonValue> = { message_type: "close", type: "admin", admin_id: idValue(own(input, "adminId"), "adminId", tool) };
        if (own(input, "body") !== undefined) payload.body = text(own(input, "body"), "body", MAX_BODY, tool);
        return projectConversationSummary(await call(tool, { method: "POST", path: `/conversations/${encodeURIComponent(id)}/parts`, body: payload, read: false }, context));
      }
    },
    {
      name: "intercom_assign_conversation",
      description: "Assign a conversation to an admin or a team. Needs approval.",
      inputSchema: objectSchema({
        conversationId: conversationSchema,
        adminId: adminSchema,
        assigneeId: { type: "string", description: "The admin or team to assign it to." }
      }, ["conversationId", "adminId", "assigneeId"]),
      annotations: writeAnnotations("Assign Intercom conversation", "high"),
      async execute(input, context) {
        const tool = "intercom_assign_conversation";
        const id = idValue(own(input, "conversationId"), "conversationId", tool);
        const payload: JsonObject = {
          message_type: "assignment", type: "admin", admin_id: idValue(own(input, "adminId"), "adminId", tool), assignee_id: idValue(own(input, "assigneeId"), "assigneeId", tool)
        };
        return projectConversationSummary(await call(tool, { method: "POST", path: `/conversations/${encodeURIComponent(id)}/parts`, body: payload, read: false }, context));
      }
    },
    {
      name: "intercom_create_contact_note",
      description: "Add a note to a contact, as an admin. Only the team sees it. Needs approval.",
      inputSchema: objectSchema({
        contactId: { type: "string", description: "The contact id." },
        adminId: adminSchema,
        body: { type: "string", description: `The note, 1 to ${MAX_BODY} characters.` }
      }, ["contactId", "adminId", "body"]),
      annotations: writeAnnotations("Create Intercom contact note", "high"),
      async execute(input, context) {
        const tool = "intercom_create_contact_note";
        const contact = idValue(own(input, "contactId"), "contactId", tool);
        const payload: JsonObject = { admin_id: idValue(own(input, "adminId"), "adminId", tool), body: text(own(input, "body"), "body", MAX_BODY, tool) };
        const note = await call(tool, { method: "POST", path: `/contacts/${encodeURIComponent(contact)}/notes`, body: payload, read: false }, context);
        return { ...pick(note, ["id", "created_at"]), ...bodyText(field(note, "body")) };
      }
    }
  );
  if (settings.allowDelete) {
    tools.push({
      name: "intercom_delete_contact",
      description: "Delete a contact and its data. Intercom cannot restore it. Needs approval.",
      inputSchema: objectSchema({ id: { type: "string", description: "The contact id." } }, ["id"]),
      annotations: writeAnnotations("Delete Intercom contact", "critical"),
      async execute(input, context) {
        const tool = "intercom_delete_contact";
        const id = idValue(own(input, "id"), "id", tool);
        await call(tool, { method: "DELETE", path: `/contacts/${encodeURIComponent(id)}`, read: false }, context);
        return { id, deleted: true };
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

function readSettings(options: IntercomToolsOptions): Settings {
  const who = "createIntercomTools";
  if (typeof options !== "object" || options === null) throw new TypeError(`${who}: options are required.`);
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token))) {
    throw new TypeError(`${who}: token must be a non-empty string of printable ASCII without spaces.`);
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError(`${who}: getToken must be a function.`);
  if ((token === undefined) === (getToken === undefined)) throw new TypeError(`${who}: pass exactly one of token and getToken.`);
  const region = own(options, "region") ?? "us";
  if (region !== "us" && region !== "eu" && region !== "au") throw new TypeError(`${who}: region must be "us", "eu" or "au".`);
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError(`${who}: fetch must be a function.`);
  const timeoutMs = own(options, "timeoutMs") ?? INTERCOM_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`${who}: timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  const maxResults = own(options, "maxResults") ?? INTERCOM_DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > INTERCOM_MAX_RESULTS) {
    throw new TypeError(`${who}: maxResults must be an integer from 1 to ${INTERCOM_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    throw new TypeError(`${who}: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}.`);
  }
  const readOnly = (own(options, "readOnly") === undefined ? false : own(options, "readOnly"));
  if (typeof readOnly !== "boolean") throw new TypeError(`${who}: readOnly must be true or false.`);
  const allowDelete = (own(options, "allowDelete") === undefined ? true : own(options, "allowDelete"));
  if (typeof allowDelete !== "boolean") throw new TypeError(`${who}: allowDelete must be true or false.`);
  const baseUrl = own(options, "baseUrl");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as IntercomFetch | undefined,
    origin: baseUrl === undefined ? INTERCOM_API_BASE_URLS[region] : readOrigin(baseUrl),
    timeoutMs,
    maxResults,
    maxPages,
    readOnly,
    allowDelete
  };
}

function readOrigin(value: unknown): string {
  const problem = new TypeError("createIntercomTools: baseUrl must be an https origin, or http on a loopback host, with no path, query or credentials.");
  if (typeof value !== "string" || value.length > 2048) throw problem;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw problem;
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  const schemeOk = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  if (!schemeOk || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") throw problem;
  return url.origin;
}

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["support-content"], auth: [AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["support-content"], auth: [AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every value is checked before any request)

function invalid(tool: string, problem: string): IntercomToolError {
  return new IntercomToolError(`Intercom ${tool} failed: ${problem}.`, "invalid_input");
}

function idValue(value: unknown, key: string, tool: string): string {
  if (typeof value !== "string" || value.length > 64 || !regExpTest(ID_PATTERN, value)) throw invalid(tool, `${key} must be 1 to 64 letters and digits`);
  return value;
}

function text(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

/** The single-condition query of a search: an allowlisted field, an allowlisted operator and a plain value. */
function searchQuery(input: JsonObject, fields: readonly string[], tool: string): JsonObject {
  const fieldName = own(input, "field");
  if (typeof fieldName !== "string" || !fields.includes(fieldName)) throw invalid(tool, `field must be one of ${fields.join(", ")}`);
  const operator = own(input, "operator");
  if (typeof operator !== "string" || !(INTERCOM_SEARCH_OPERATORS as readonly string[]).includes(operator)) {
    throw invalid(tool, `operator must be one of ${INTERCOM_SEARCH_OPERATORS.join(" ")}`);
  }
  const value = own(input, "value");
  const ok = (typeof value === "string" && value.length <= MAX_VALUE) || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
  if (!ok) throw invalid(tool, `value must be a string of at most ${MAX_VALUE} characters, a finite number or a boolean`);
  return { field: fieldName, operator, value: value as string | number | boolean };
}

// ---------------------------------------------------------------------------------------------------------
// Paging

function capped(list: unknown[], project: (raw: unknown) => JsonObject, limit: number): { items: JsonObject[]; truncated: boolean } {
  const items: JsonObject[] = [];
  let chars = 0;
  for (const raw of list) {
    const item = project(raw);
    const size = JSON.stringify(item).length;
    if (items.length >= limit || chars + size > MAX_RESULT_CHARS) return { items, truncated: true };
    chars += size;
    items.push(item);
  }
  return { items, truncated: false };
}

/** The `pages.next.starting_after` cursor of a search page: absent at the last page, otherwise an opaque token. */
function nextCursor(body: unknown, tool: string): string | undefined {
  const next = field(field(body, "pages"), "next");
  if (next === undefined || next === null) return undefined;
  const cursor = field(next, "starting_after");
  if (typeof cursor !== "string" || cursor.length > 512 || !regExpTest(CURSOR_PATTERN, cursor)) {
    throw new IntercomToolError(`Intercom ${tool} failed: the response holds an unusable cursor.`, "invalid_response");
  }
  return cursor;
}

async function collect(
  settings: Settings, tool: string, endpoint: string, query: JsonObject, project: (raw: unknown) => JsonObject, context: ToolExecutionContext
): Promise<{ items: JsonObject[]; truncated: boolean }> {
  const items: JsonObject[] = [];
  let cursor: string | undefined;
  let chars = 0;
  for (let pages = 0; ; pages++) {
    if (pages >= settings.maxPages) return { items, truncated: true };
    const pagination: Record<string, JsonValue> = { per_page: Math.min(MAX_PAGE_SIZE, settings.maxResults - items.length) };
    if (cursor !== undefined) pagination.starting_after = cursor;
    const body = await intercomRequest(settings, tool, { method: "POST", path: endpoint, body: { query, pagination }, read: true }, context);
    const list = field(body, "data");
    if (!Array.isArray(list)) throw new IntercomToolError(`Intercom ${tool} failed: the response is not a list.`, "invalid_response");
    const next = nextCursor(body, tool);
    for (const raw of list) {
      const item = project(raw);
      const size = JSON.stringify(item).length;
      if (items.length >= settings.maxResults || chars + size > MAX_RESULT_CHARS) return { items, truncated: true };
      chars += size;
      items.push(item);
    }
    if (next === undefined) return { items, truncated: false };
    if (items.length >= settings.maxResults) return { items, truncated: true };
    cursor = next;
  }
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

interface Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly retryAfter: string | null;
}

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof IntercomToolError) throw error;
      throw new IntercomToolError(`Intercom ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token)) {
    throw new IntercomToolError(`Intercom ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

/** One request and its answer. Its own deadline covers the token lookup, the request and reading the answer. */
async function exchange(settings: Settings, tool: string, request: Request, outer: AbortSignal | undefined): Promise<Answer> {
  const fail = (problem: string, code: IntercomToolErrorCode): IntercomToolError => new IntercomToolError(`Intercom ${tool} failed: ${problem}`, code);
  const cancelled = (): boolean => outer?.aborted === true;
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): IntercomToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const query = (request.query ?? []).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
  const url = `${settings.origin}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Intercom-Version": INTERCOM_API_VERSION, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as IntercomFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, { method: request.method, headers, ...(body === undefined ? {} : { body }), signal })));
    const retryAfter = response.headers !== undefined && typeof response.headers.get === "function" ? response.headers.get("retry-after") : null;
    const text = await settle(Promise.resolve().then(() => response.text()));
    return { status: response.status, ok: response.ok, text, retryAfter: typeof retryAfter === "string" ? retryAfter : null };
  } catch (error) {
    if (error instanceof IntercomToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
}

function sleep(ms: number, outer: AbortSignal | undefined, tool: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const aborted = (): IntercomToolError => new IntercomToolError(`Intercom ${tool} failed: the call was cancelled.`, "aborted");
    if (outer?.aborted === true) {
      reject(aborted());
      return;
    }
    const onAbort = (): void => { clearTimeout(timer); reject(aborted()); };
    const timer = setTimeout(() => { outer?.removeEventListener("abort", onAbort); resolve(); }, ms);
    outer?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryWaitMs(retryAfter: string | null): number {
  if (retryAfter === null || retryAfter.length > 6 || !regExpTest(SECONDS_PATTERN, retryAfter)) return MAX_RETRY_WAIT_MS;
  return Math.min(Number(retryAfter) * 1000, MAX_RETRY_WAIT_MS);
}

function codeFor(status: number): IntercomToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function intercomRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  let answer = await exchange(settings, tool, request, outer);
  // A read (a GET, or a search, which Intercom serves as a POST) that is rate limited waits once, for at most 30 s; a write is never retried.
  if (answer.status === 429 && request.read) {
    await sleep(retryWaitMs(answer.retryAfter), outer, tool);
    answer = await exchange(settings, tool, request, outer);
  }
  let body: unknown;
  try {
    body = answer.text === "" ? undefined : JSON.parse(answer.text);
  } catch {
    body = undefined;
  }
  if (!answer.ok) {
    const errors = field(body, "errors");
    const raw = Array.isArray(errors) ? field(errors[0], "code") : undefined;
    const intercomCode = typeof raw === "string" && raw.length <= 64 && regExpTest(CODE_PATTERN, raw) ? raw : undefined;
    throw new IntercomToolError(
      `Intercom ${tool} failed: HTTP ${answer.status}${intercomCode === undefined ? "" : ` (${intercomCode})`}.`,
      codeFor(answer.status), answer.status, intercomCode
    );
  }
  if (body === undefined && request.method === "DELETE" && answer.text === "") return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new IntercomToolError(`Intercom ${tool} failed: the response is not a JSON object.`, "invalid_response", answer.status);
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only. Custom attributes, locations, attachments and avatars are dropped.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (typeof v === "string") setOwn(out, key, v.length > MAX_TEXT ? textStart(v, MAX_TEXT) : v);
    else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) setOwn(out, key, v);
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'" };

/**
 * A message body as plain text: tags are dropped (a paragraph or line break becomes a new line), the common entities are
 * decoded, and the result is trimmed and cut at {@link MAX_TEXT} characters. The input is cut first, so the work is bounded.
 */
function plainText(html: string): string {
  const source = html.length > MAX_HTML ? textStart(html, MAX_HTML) : html;
  let out = "";
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === "<") {
      const end = source.indexOf(">", i + 1);
      if (end === -1) {
        // Not a tag: keep the rest as text rather than dropping it.
        out += source.slice(i);
        break;
      }
      const tag = source.slice(i + 1, Math.min(end, i + 8)).toLowerCase();
      if (tag.startsWith("br") || tag.startsWith("/p") || tag.startsWith("/div") || tag.startsWith("/li")) out += "\n";
      i = end + 1;
    } else if (char === "&") {
      const end = source.indexOf(";", i + 1);
      const name = end === -1 || end - i > 8 ? undefined : source.slice(i + 1, end);
      const decoded = name === undefined ? undefined : Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined;
      if (decoded === undefined) {
        out += char;
        i++;
      } else {
        out += decoded;
        i = end + 1;
      }
    } else {
      out += char;
      i++;
    }
  }
  const trimmed = out.trim();
  return trimmed.length > MAX_TEXT ? textStart(trimmed, MAX_TEXT) : trimmed;
}

function bodyText(value: unknown): JsonObject {
  return typeof value === "string" ? { body: plainText(value) } : {};
}

function projectContact(value: unknown): JsonObject {
  return pick(value, ["id", "external_id", "role", "email", "name", "phone", "created_at", "updated_at", "last_seen_at"]);
}

function projectConversationSummary(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {
    ...pick(value, ["id", "title", "state", "open", "read", "priority", "admin_assignee_id", "team_assignee_id", "created_at", "updated_at"])
  };
  const contacts = field(field(value, "contacts"), "contacts");
  if (Array.isArray(contacts)) {
    const ids = contacts.map((contact) => field(contact, "id")).filter((id): id is string => typeof id === "string").slice(0, 20);
    if (ids.length > 0) setOwn(out, "contact_ids", ids);
  }
  return out;
}

function projectConversation(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...projectConversationSummary(value) };
  const source = field(value, "source");
  Object.assign(out, bodyText(field(source, "body")));
  const author = pick(field(source, "author"), ["type", "id"]);
  if (Object.keys(author).length > 0) setOwn(out, "author", author);
  const parts = field(field(value, "conversation_parts"), "conversation_parts");
  let truncated = false;
  if (Array.isArray(parts)) {
    const kept: JsonValue[] = [];
    let chars = 0;
    for (const part of parts) {
      const item: Record<string, JsonValue> = { ...pick(part, ["id", "part_type", "created_at"]), ...bodyText(field(part, "body")) };
      const partAuthor = pick(field(part, "author"), ["type", "id", "name"]);
      if (Object.keys(partAuthor).length > 0) setOwn(item, "author", partAuthor);
      const size = JSON.stringify(item).length;
      if (kept.length >= MAX_PARTS || chars + size > MAX_RESULT_CHARS) {
        truncated = true;
        break;
      }
      chars += size;
      kept.push(item);
    }
    setOwn(out, "parts", kept);
    const total = field(field(value, "conversation_parts"), "total_count");
    if (typeof total === "number" && total > kept.length) truncated = true;
  }
  setOwn(out, "truncated", truncated);
  return out;
}
import { textStart } from "../society-text-cut.js";
