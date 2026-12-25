/**
 * Native Zendesk Support connector: tools an agent uses to search tickets, users and organizations, read a ticket, its
 * comments and a user, and, behind approval, to create and update tickets, add comments and (unless `allowDelete` is false)
 * delete tickets.
 *
 * Every request goes to `https://{subdomain}.zendesk.com/api/v2` (https://developer.zendesk.com/api-reference/) with the
 * credential in the `Authorization` header only: an OAuth access token as a bearer, or, when `email` is given, the account's
 * API token as Basic `email/token:token`. The module does no OAuth; the caller supplies the token, or a `getToken`
 * function that returns a fresh one for each request. The credential never appears in a tool result, an error or a trace,
 * and an error carries the HTTP status and Zendesk's short error name, never the message or response body.
 *
 * A comment is public or an internal note, and the difference decides who can read it: `zendesk_add_comment` requires the
 * caller to pass `public` explicitly and has no default, and `zendesk_list_ticket_comments` flags each comment. A list
 * follows only the `next` link Zendesk returns when it is on the same subdomain under `/api/v2/`.
 *
 * Read tools are `readOnly` and low risk. Write tools are `destructive` with risk `"high"` (deleting a ticket
 * `"critical"`), so the runtime asks the `approveTool` handler before each call and refuses the call when there is none.
 * A write is never retried; a read that gets a 429 waits for `Retry-After` (at most 30 s) and retries once.
 */

import { ownField, regExpReplace, regExpTest, setOwn } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds one request may take before it is aborted, unless `timeoutMs` overrides it. */
export const ZENDESK_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns: `maxResults` can only lower it from this. */
export const ZENDESK_MAX_RESULTS = 1000;

/** Records a list call returns when `maxResults` is not set. */
export const ZENDESK_DEFAULT_MAX_RESULTS = 100;

/** The names of the tools {@link createZendeskTools} returns. */
export type ZendeskToolName =
  | "zendesk_search"
  | "zendesk_get_ticket"
  | "zendesk_list_ticket_comments"
  | "zendesk_get_user"
  | "zendesk_create_ticket"
  | "zendesk_update_ticket"
  | "zendesk_add_comment"
  | "zendesk_delete_ticket";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that records each
 * request. `headers` is read only for `Retry-After`.
 */
export type ZendeskFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createZendeskTools}. Pass `subdomain` and exactly one of `token` and `getToken`. */
export interface ZendeskToolsOptions {
  /** Your Zendesk subdomain: the `acme` of `acme.zendesk.com`. One host label, no dots. */
  readonly subdomain: string;
  /** An OAuth access token, or with `email` the account's API token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /** Returns the credential for each request. A rejection fails the call with code `credential_unavailable`, without its message. */
  readonly getToken?: () => string | Promise<string>;
  /** The agent's email. When given, the credential is an API token sent as Basic `email/token:token`; without it, an OAuth bearer. */
  readonly email?: string;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: ZendeskFetch;
  /** The API origin: https, or http on a loopback host; no path, query or credentials. For tests only. */
  readonly baseUrl?: string;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link ZENDESK_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one list call returns, 1 to {@link ZENDESK_MAX_RESULTS}. Default {@link ZENDESK_DEFAULT_MAX_RESULTS}. */
  readonly maxResults?: number;
  /** The most pages one list call follows, 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Default `false`. */
  readonly readOnly?: boolean;
  /** Return `zendesk_delete_ticket`. Default `true`; set `false` to leave it out. Ignored with `readOnly`. */
  readonly allowDelete?: boolean;
}

/** Why a Zendesk call failed. */
export type ZendeskToolErrorCode =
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
 * A failed Zendesk call. The message names the tool, the HTTP status and Zendesk's short error name; it never holds the
 * credential, the request body or the response body. A write is never retried, and one whose outcome is unknown (a timeout
 * or a dropped connection) may have been applied: read the ticket before repeating it.
 */
export class ZendeskToolError extends Error {
  /** What failed. */
  readonly code: ZendeskToolErrorCode;
  /** The HTTP status Zendesk answered with. */
  readonly status: number | undefined;
  /** Zendesk's short error name, such as `RecordNotFound`, when it sent one of at most 40 letters, digits, spaces and underscores. */
  readonly zendeskCode: string | undefined;

  constructor(message: string, code: ZendeskToolErrorCode, status?: number, zendeskCode?: string) {
    super(message);
    this.name = "ZendeskToolError";
    this.code = code;
    this.status = status;
    this.zendeskCode = zendeskCode;
  }
}

const MAX_PAGES_LIMIT = 100;
const DEFAULT_MAX_PAGES = 10;
const MAX_QUERY = 512;
const MAX_TEXT = 4000;
const MAX_SUBJECT = 255;
const MAX_TAGS = 20;
const MAX_RESULT_CHARS = 200_000;
const MAX_RETRY_WAIT_MS = 30_000;
// The largest delay a timer takes; AbortSignal.timeout throws a RangeError above it.
const MAX_TIMEOUT_MS = 2_147_483_647;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const CODE_PATTERN = /^[A-Za-z0-9_ ]{1,40}$/;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TAG_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;
const SECONDS_PATTERN = /^\d{1,6}$/;
const STATUSES = ["new", "open", "pending", "hold", "solved"] as const;
const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
const SEARCH_TYPES = ["ticket", "user", "organization"] as const;

type Query = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly query: Query;
  readonly body?: JsonObject;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly email: string | undefined;
  readonly fetch: ZendeskFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

/**
 * Create the Zendesk tools: four read tools and, unless `readOnly` is set, three write tools that need approval
 * (`zendesk_create_ticket`, `zendesk_update_ticket`, `zendesk_add_comment`) and, unless `allowDelete` is false,
 * `zendesk_delete_ticket`. Throws a `TypeError` when `subdomain` is not one host label, neither or both of `token` and
 * `getToken` are given, `readOnly` or `allowDelete` is given and is not `true` or `false`, or an option is out of range.
 * Options are read as own properties only.
 */
export function createZendeskTools(options: ZendeskToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const auth: ToolAuthRequirement = {
    type: "http",
    scheme: settings.email === undefined ? "bearer" : "basic",
    name: "zendesk",
    description: settings.email === undefined ? "A Zendesk OAuth access token." : "A Zendesk API token, sent as Basic email/token:token."
  };
  const call = (name: string, request: Request, context: ToolExecutionContext) => zendeskRequest(settings, name, request, context);
  const idSchema = (what: string): JsonObject => objectSchema({ id: { type: "integer", minimum: 1, description: `The ${what} id.` } }, ["id"]);
  const pageProperties: JsonObject = { limit: { type: "integer", minimum: 1, description: `Records to return; more than ${settings.maxResults} is lowered to it.` } };
  const output = (key: string, page: { items: JsonObject[]; truncated: boolean }): JsonObject => ({ [key]: page.items, truncated: page.truncated });
  const tools: ToolDefinition[] = [
    {
      name: "zendesk_search",
      description: `Search tickets, users and organizations with a Zendesk search query (at most ${MAX_QUERY} characters). Returns at most ${settings.maxResults} results.`,
      inputSchema: objectSchema({
        query: { type: "string", description: `A Zendesk search query, such as printer status:open, 1 to ${MAX_QUERY} characters.` },
        type: { type: "string", enum: [...SEARCH_TYPES], description: "Only this kind of result." },
        ...pageProperties
      }, ["query"]),
      annotations: readAnnotations("Search Zendesk", auth),
      async execute(input, context) {
        const tool = "zendesk_search";
        let query = text(own(input, "query"), "query", MAX_QUERY, tool);
        const type = own(input, "type");
        if (type !== undefined) {
          if (typeof type !== "string" || !SEARCH_TYPES.includes(type as typeof SEARCH_TYPES[number])) throw invalid(tool, "type must be ticket, user or organization");
          query = `${query} type:${type}`;
        }
        return output("results", await collect(settings, tool, "/api/v2/search.json", [["query", query]], "results", projectResult, input, context));
      }
    },
    {
      name: "zendesk_get_ticket",
      description: "Read one ticket by id.",
      inputSchema: idSchema("ticket"),
      annotations: readAnnotations("Get Zendesk ticket", auth),
      async execute(input, context) {
        const tool = "zendesk_get_ticket";
        return projectTicket(field(await call(tool, { method: "GET", path: `/api/v2/tickets/${idValue(own(input, "id"), "id", tool)}.json`, query: [] }, context), "ticket"));
      }
    },
    {
      name: "zendesk_list_ticket_comments",
      description: `List a ticket's comments, oldest first, each flagged public or an internal note. Bodies are cut at ${MAX_TEXT} characters. Returns at most ${settings.maxResults}.`,
      inputSchema: objectSchema({ id: { type: "integer", minimum: 1, description: "The ticket id." }, ...pageProperties }, ["id"]),
      annotations: readAnnotations("List Zendesk ticket comments", auth),
      async execute(input, context) {
        const tool = "zendesk_list_ticket_comments";
        const id = idValue(own(input, "id"), "id", tool);
        return output("comments", await collect(settings, tool, `/api/v2/tickets/${id}/comments.json`, [], "comments", projectComment, input, context));
      }
    },
    {
      name: "zendesk_get_user",
      description: "Read one user by id: name, email, role and organization.",
      inputSchema: idSchema("user"),
      annotations: readAnnotations("Get Zendesk user", auth),
      async execute(input, context) {
        const tool = "zendesk_get_user";
        return projectUser(field(await call(tool, { method: "GET", path: `/api/v2/users/${idValue(own(input, "id"), "id", tool)}.json`, query: [] }, context), "user"));
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "zendesk_create_ticket",
      description: "Create a ticket with a subject and its first comment. The first comment is public unless `public` is false. Needs approval.",
      inputSchema: objectSchema({
        subject: { type: "string", description: `The subject, at most ${MAX_SUBJECT} characters.` },
        comment: { type: "string", description: `The first comment, at most ${MAX_TEXT} characters.` },
        public: { type: "boolean", description: "Whether the first comment is public (the requester sees it). Omitted, Zendesk makes it public." },
        requester: objectSchema({ email: { type: "string" }, name: { type: "string" } }, ["email"]),
        priority: { type: "string", enum: [...PRIORITIES] },
        tags: { type: "array", items: { type: "string" }, maxItems: MAX_TAGS }
      }, ["subject", "comment"]),
      annotations: writeAnnotations("Create Zendesk ticket", "high", auth),
      async execute(input, context) {
        const tool = "zendesk_create_ticket";
        const comment: Record<string, JsonValue> = { body: text(own(input, "comment"), "comment", MAX_TEXT, tool) };
        if (own(input, "public") !== undefined) setOwn(comment, "public", flag(own(input, "public"), "public", tool));
        const ticket: Record<string, JsonValue> = { subject: text(own(input, "subject"), "subject", MAX_SUBJECT, tool), comment };
        const requester = own(input, "requester");
        if (requester !== undefined) {
          if (!isPlain(requester) || !Object.hasOwn(requester, "email")) throw invalid(tool, "requester needs an email");
          ticket.requester = { email: email(requester.email, "requester.email", tool), ...(Object.hasOwn(requester, "name") ? { name: text(requester.name, "requester.name", MAX_SUBJECT, tool) } : {}) };
        }
        ticketFields(input, ticket, tool, false);
        return projectTicket(field(await call(tool, { method: "POST", path: "/api/v2/tickets.json", query: [], body: { ticket } }, context), "ticket"));
      }
    },
    {
      name: "zendesk_update_ticket",
      description: "Change a ticket's status (new, open, pending, hold, solved), priority, assignee or tags. Needs approval.",
      inputSchema: objectSchema({
        id: { type: "integer", minimum: 1, description: "The ticket id." },
        status: { type: "string", enum: [...STATUSES] },
        priority: { type: "string", enum: [...PRIORITIES] },
        assignee_id: { type: "integer", minimum: 1 },
        tags: { type: "array", items: { type: "string" }, maxItems: MAX_TAGS, description: "Replaces the ticket's tags." }
      }, ["id"]),
      annotations: writeAnnotations("Update Zendesk ticket", "high", auth),
      async execute(input, context) {
        const tool = "zendesk_update_ticket";
        const id = idValue(own(input, "id"), "id", tool);
        const ticket: Record<string, JsonValue> = {};
        ticketFields(input, ticket, tool, true);
        if (Object.keys(ticket).length === 0) throw invalid(tool, "give at least one field to change");
        return projectTicket(field(await call(tool, { method: "PUT", path: `/api/v2/tickets/${id}.json`, query: [], body: { ticket } }, context), "ticket"));
      }
    },
    {
      name: "zendesk_add_comment",
      description: "Add a comment to a ticket. `public` is required: true shows it to the requester, false keeps it an internal note. Needs approval.",
      inputSchema: objectSchema({
        id: { type: "integer", minimum: 1, description: "The ticket id." },
        body: { type: "string", description: `The comment, at most ${MAX_TEXT} characters.` },
        public: { type: "boolean", description: "true: the requester sees it. false: an internal note. No default." }
      }, ["id", "body", "public"]),
      annotations: writeAnnotations("Add Zendesk comment", "high", auth),
      async execute(input, context) {
        const tool = "zendesk_add_comment";
        const id = idValue(own(input, "id"), "id", tool);
        const body = text(own(input, "body"), "body", MAX_TEXT, tool);
        if (own(input, "public") === undefined) throw invalid(tool, "public is required: true for a public reply, false for an internal note");
        const visible = flag(own(input, "public"), "public", tool);
        return projectTicket(field(await call(tool, { method: "PUT", path: `/api/v2/tickets/${id}.json`, query: [], body: { ticket: { comment: { body, public: visible } } } }, context), "ticket"));
      }
    }
  );
  if (settings.allowDelete) {
    tools.push({
      name: "zendesk_delete_ticket",
      description: "Delete a ticket. Zendesk keeps it in its deleted-tickets view for 30 days. Needs approval.",
      inputSchema: idSchema("ticket"),
      annotations: writeAnnotations("Delete Zendesk ticket", "critical", auth),
      async execute(input, context) {
        const tool = "zendesk_delete_ticket";
        const id = idValue(own(input, "id"), "id", tool);
        await call(tool, { method: "DELETE", path: `/api/v2/tickets/${id}.json`, query: [] }, context);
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

function readSettings(options: ZendeskToolsOptions): Settings {
  const who = "createZendeskTools";
  if (typeof options !== "object" || options === null) throw new TypeError(`${who}: options are required.`);
  const subdomain = own(options, "subdomain");
  if (typeof subdomain !== "string" || subdomain.length < 1 || subdomain.length > 63 || !regExpTest(DOMAIN_PATTERN, subdomain)) {
    throw new TypeError(`${who}: subdomain must be one host label of 1 to 63 lowercase letters, digits and hyphens.`);
  }
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token))) {
    throw new TypeError(`${who}: token must be a non-empty string of printable ASCII without spaces.`);
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError(`${who}: getToken must be a function.`);
  if ((token === undefined) === (getToken === undefined)) throw new TypeError(`${who}: pass exactly one of token and getToken.`);
  const emailOption = own(options, "email");
  if (emailOption !== undefined && (typeof emailOption !== "string" || !isEmail(emailOption))) throw new TypeError(`${who}: email must be an email address.`);
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError(`${who}: fetch must be a function.`);
  const timeoutMs = own(options, "timeoutMs") ?? ZENDESK_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`${who}: timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  const maxResults = own(options, "maxResults") ?? ZENDESK_DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > ZENDESK_MAX_RESULTS) {
    throw new TypeError(`${who}: maxResults must be an integer from 1 to ${ZENDESK_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    throw new TypeError(`${who}: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}.`);
  }
  // A switch that is not a boolean, such as the string "true" from an environment variable, is refused rather than read as
  // its default, so a caller who asked for a read-only agent does not get the write tools.
  const readOnly = booleanOption(own(options, "readOnly"), "readOnly", false);
  const allowDelete = booleanOption(own(options, "allowDelete"), "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    email: emailOption as string | undefined,
    fetch: fetchOption as ZendeskFetch | undefined,
    origin: readOrigin(own(options, "baseUrl"), subdomain),
    timeoutMs,
    maxResults,
    maxPages,
    readOnly,
    allowDelete
  };
}

/** `undefined` gives `fallback`; `true` or `false` is kept; any other value throws a `TypeError` that does not echo it. */
function booleanOption(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createZendeskTools: ${name} must be true or false.`);
  return value;
}

function readOrigin(value: unknown, subdomain: string): string {
  if (value === undefined) return `https://${subdomain}.zendesk.com`;
  const problem = new TypeError("createZendeskTools: baseUrl must be an https origin, or http on a loopback host, with no path, query or credentials.");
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
  return regExpReplace(url.origin, /\/+$/, "");
}

/** An address of one `@` with text on both sides and no whitespace, control character or colon. */
function isEmail(value: string): boolean {
  if (value.length < 3 || value.length > 254) return false;
  let at = -1;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127 || value[i] === ":") return false;
    if (value[i] === "@") {
      if (at !== -1) return false;
      at = i;
    }
  }
  return at > 0 && at < value.length - 1;
}

// ---------------------------------------------------------------------------------------------------------
// Tool helpers

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string, auth: ToolAuthRequirement): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["support-content"], auth: [auth] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel, auth: ToolAuthRequirement): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["support-content"], auth: [auth] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every value is checked before any request)

function invalid(tool: string, problem: string): ZendeskToolError {
  return new ZendeskToolError(`Zendesk ${tool} failed: ${problem}.`, "invalid_input");
}

function idValue(value: unknown, key: string, tool: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid(tool, `${key} must be a positive integer id`);
  return value;
}

function text(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

function flag(value: unknown, key: string, tool: string): boolean {
  if (typeof value !== "boolean") throw invalid(tool, `${key} must be true or false`);
  return value;
}

function email(value: unknown, key: string, tool: string): string {
  if (typeof value !== "string" || !isEmail(value)) throw invalid(tool, `${key} must be an email address`);
  return value;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The ticket fields a create or an update may set; `forUpdate` allows status and assignee, which a create does not take here. */
function ticketFields(input: JsonObject, ticket: Record<string, JsonValue>, tool: string, forUpdate: boolean): void {
  const priority = own(input, "priority");
  if (priority !== undefined) {
    if (typeof priority !== "string" || !PRIORITIES.includes(priority as typeof PRIORITIES[number])) throw invalid(tool, "priority must be urgent, high, normal or low");
    setOwn(ticket, "priority", priority);
  }
  const tags = own(input, "tags");
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > MAX_TAGS || !tags.every((tag) => typeof tag === "string" && tag.length <= 80 && regExpTest(TAG_PATTERN, tag))) {
      throw invalid(tool, `tags holds at most ${MAX_TAGS} tags of letters, digits and _ . : -`);
    }
    setOwn(ticket, "tags", tags as string[]);
  }
  if (!forUpdate) return;
  const status = own(input, "status");
  if (status !== undefined) {
    if (typeof status !== "string" || !STATUSES.includes(status as typeof STATUSES[number])) throw invalid(tool, "status must be new, open, pending, hold or solved");
    setOwn(ticket, "status", status);
  }
  if (own(input, "assignee_id") !== undefined) setOwn(ticket, "assignee_id", idValue(own(input, "assignee_id"), "assignee_id", tool));
}

// ---------------------------------------------------------------------------------------------------------
// Paging

/**
 * The request a `next` link stands for: only a link on this subdomain's own origin, under `/api/v2/`, with no
 * credentials, is followed, as its path and query. Anything else is an unusable response.
 */
function nextRequest(settings: Settings, value: unknown, tool: string): { path: string; query: Query } {
  const unusable = new ZendeskToolError(`Zendesk ${tool} failed: the response holds an unusable next link.`, "invalid_response");
  if (typeof value !== "string" || value.length > 2048) throw unusable;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw unusable;
  }
  if (url.origin !== settings.origin || url.username !== "" || url.password !== "" || !url.pathname.startsWith("/api/v2/") || url.hash !== "") throw unusable;
  return { path: url.pathname, query: [...url.searchParams.entries()] };
}

async function collect(
  settings: Settings, tool: string, path: string, params: Query, key: string, project: (value: unknown) => JsonObject, input: JsonObject, context: ToolExecutionContext
): Promise<{ items: JsonObject[]; truncated: boolean }> {
  const requested = own(input, "limit");
  if (requested !== undefined && (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1)) throw invalid(tool, "limit must be a positive integer");
  const limit = Math.min((requested as number | undefined) ?? settings.maxResults, settings.maxResults);
  const items: JsonObject[] = [];
  let request: { path: string; query: Query } = { path, query: [...params, ["per_page", String(Math.min(100, limit))]] };
  let chars = 0;
  for (let pages = 0; ; pages++) {
    if (pages >= settings.maxPages) return { items, truncated: true };
    const body = await zendeskRequest(settings, tool, { method: "GET", ...request }, context);
    const list = field(body, key) ?? [];
    if (!Array.isArray(list)) throw new ZendeskToolError(`Zendesk ${tool} failed: the response is not a list.`, "invalid_response");
    const link = field(field(body, "links"), "next") ?? field(body, "next_page");
    const next = link === undefined || link === null ? undefined : nextRequest(settings, link, tool);
    for (const raw of list) {
      const item = project(raw);
      const size = JSON.stringify(item).length;
      if (items.length >= limit || chars + size > MAX_RESULT_CHARS) return { items, truncated: true };
      chars += size;
      items.push(item);
    }
    if (next === undefined) return { items, truncated: false };
    if (items.length >= limit) return { items, truncated: true };
    request = next;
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
      if (error instanceof ZendeskToolError) throw error;
      throw new ZendeskToolError(`Zendesk ${tool} failed: the credential could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token)) {
    throw new ZendeskToolError(`Zendesk ${tool} failed: the credential could not be read.`, "credential_unavailable");
  }
  return token;
}

function encodeQuery(query: Query): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

/** One request and its answer. Its own deadline covers the credential lookup, the request and reading the answer. */
async function exchange(settings: Settings, tool: string, request: Request, outer: AbortSignal | undefined): Promise<Answer> {
  const fail = (problem: string, code: ZendeskToolErrorCode): ZendeskToolError => new ZendeskToolError(`Zendesk ${tool} failed: ${problem}`, code);
  const cancelled = (): boolean => outer?.aborted === true;
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): ZendeskToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const url = `${settings.origin}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = {
    Authorization: settings.email === undefined ? `Bearer ${token}` : `Basic ${Buffer.from(`${settings.email}/token:${token}`).toString("base64")}`,
    Accept: "application/json"
  };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as ZendeskFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, { method: request.method, headers, ...(body === undefined ? {} : { body }), signal })));
    const retryAfter = response.headers !== undefined && typeof response.headers.get === "function" ? response.headers.get("retry-after") : null;
    const text = await settle(Promise.resolve().then(() => response.text()));
    return { status: response.status, ok: response.ok, text, retryAfter: typeof retryAfter === "string" ? retryAfter : null };
  } catch (error) {
    if (error instanceof ZendeskToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
}

function sleep(ms: number, outer: AbortSignal | undefined, tool: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const aborted = (): ZendeskToolError => new ZendeskToolError(`Zendesk ${tool} failed: the call was cancelled.`, "aborted");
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

function codeFor(status: number): ZendeskToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function zendeskRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  let answer = await exchange(settings, tool, request, outer);
  // A read that is rate limited waits once, for at most 30 s; a write is never retried.
  if (answer.status === 429 && request.method === "GET") {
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
    const error = field(body, "error");
    const raw = typeof error === "string" ? error : field(error, "title");
    const zendeskCode = typeof raw === "string" && raw.length <= 40 && regExpTest(CODE_PATTERN, raw) ? raw : undefined;
    throw new ZendeskToolError(
      `Zendesk ${tool} failed: HTTP ${answer.status}${zendeskCode === undefined ? "" : ` (${zendeskCode})`}.`,
      codeFor(answer.status), answer.status, zendeskCode
    );
  }
  // A delete answers 204 with no body.
  if (body === undefined && request.method !== "GET" && answer.text === "") return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ZendeskToolError(`Zendesk ${tool} failed: the response is not a JSON object.`, "invalid_response", answer.status);
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only. Bodies are cut, and custom fields, attachments and `via` are dropped.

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

function projectTicket(value: unknown): JsonObject {
  const tags = field(value, "tags");
  return {
    ...pick(value, ["id", "subject", "description", "status", "priority", "type", "requester_id", "assignee_id", "organization_id", "created_at", "updated_at"]),
    ...(Array.isArray(tags) ? { tags: tags.filter((tag): tag is string => typeof tag === "string").slice(0, 50) } : {})
  };
}

function projectComment(value: unknown): JsonObject {
  return pick(value, ["id", "author_id", "body", "public", "created_at"]);
}

function projectUser(value: unknown): JsonObject {
  return pick(value, ["id", "name", "email", "role", "organization_id"]);
}

function projectResult(value: unknown): JsonObject {
  return pick(value, ["result_type", "id", "subject", "name", "status", "priority", "email", "created_at", "updated_at"]);
}
import { textStart } from "../society-text-cut.js";
