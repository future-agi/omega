/**
 * Native Front connector: tools an agent uses to list shared-inbox conversations, read their messages and
 * internal comments, find teammates and tags, and, behind approval, to reply to a customer, comment, assign
 * and tag a conversation, and remove tags.
 *
 * Every request goes to the Front API at `https://api2.frontapp.com`, which Front documents as working even
 * when its responses carry company URLs such as `https://<company>.api.frontapp.com`, so there is no instance
 * or region option and the credential goes only to that one host. The token travels in the `Authorization`
 * header only. It never appears in a URL, a query, a body, a tool result, an error or a trace. No request
 * follows a redirect: Front answers a merged conversation with a 301, and that is reported as status 301.
 * Errors carry the HTTP status only. Front's error body is human-readable text with no machine code, so it is
 * dropped. Results are compact projections of Front objects.
 *
 * Paging uses Front's own cursor. A paged answer carries `_pagination.next`, a full URL whose host Front
 * documents as `<company>.api.frontapp.com`. The URL is not followed. It is accepted only when it is `https:`,
 * has no user info, names `api2.frontapp.com` or one `<label>.api.frontapp.com` host, and has the request's own
 * path; only its `page_token` is kept, and that is resent with the original query to the pinned host.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"`, and the tools
 * that reach a customer or remove data (`front_send_reply`, `front_untag_conversation`) are `"critical"`, so the
 * runtime asks the `approveTool` handler before each call and refuses the call when there is none.
 * `readOnly: true` drops every write and delete tool, `allowDelete: false` drops only the delete tool.
 */

import { ownField, regExpTest } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const FRONT_DEFAULT_TIMEOUT_MS = 30_000;

/** The most rows one list call returns. `maxResults` can only lower it (default 25). */
export const FRONT_MAX_RESULTS = 200;

/** The Front API root every request goes to. */
const FRONT_API_BASE_URL = "https://api2.frontapp.com";
const FRONT_API_HOST = "api2.frontapp.com";
const FRONT_COMPANY_HOST_SUFFIX = ".api.frontapp.com";
const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_LIMIT = 100;
const MAX_PAGE_SIZE = 50;
const MAX_RESULT_BYTES = 65_536;
const MAX_BODY_CHARS = 10_000;
const MAX_TEXT_CHARS = 4_000;
const MAX_SUBJECT_CHARS = 300;
const MAX_PAGE_TOKEN_CHARS = 1024;
const MAX_NEXT_URL_CHARS = 8192;
const MAX_HTML_CHARS = 200_000;
const MAX_ID_SUFFIX = 24;
const MAX_TAG_IDS = 10;
const CONVERSATION_ROWS = 100;
const MESSAGE_ROWS = 100;
const TAG_ROWS = 200;
const STATUSES = ["assigned", "unassigned", "archived", "trashed"] as const;

/** The names of the tools {@link createFrontTools} returns. */
export type FrontToolName =
  | "front_list_conversations"
  | "front_list_messages"
  | "front_list_comments"
  | "front_list_teammates"
  | "front_list_tags"
  | "front_send_reply"
  | "front_add_comment"
  | "front_assign_conversation"
  | "front_tag_conversation"
  | "front_untag_conversation";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. The connector always sets `redirect: "manual"`, so a 3xx answer reaches the caller.
 */
export type FrontFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect?: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createFrontTools}. Pass exactly one of `token` and `getToken`. */
export interface FrontToolsOptions {
  /** A Front API token or an OAuth access token. Sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that expires or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: FrontFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link FRONT_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /**
   * The most rows one list call returns, from 1 to {@link FRONT_MAX_RESULTS}. Default 25. A tool's own
   * ceiling can lower it further: 100 conversations, 100 messages, 200 tags.
   */
  readonly maxResults?: number;
  /** The most pages one list call fetches, from 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Front. Only `true` or `false`. Default `false`. */
  readonly readOnly?: boolean;
  /** Offer `front_untag_conversation`. Only `true` or `false`; `readOnly: true` removes it regardless. Default `true`. */
  readonly allowDelete?: boolean;
}

/** Why a Front tool call failed. */
export type FrontToolErrorCode =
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
 * A failed Front call. The message names the tool and the HTTP status. Front's error body has no machine
 * code, only human-readable text, so none of it is kept: the message never holds the token, the request, the
 * response body or Front's own error text.
 */
export class FrontToolError extends Error {
  /** What failed. */
  readonly code: FrontToolErrorCode;
  /** The HTTP status Front answered with, when it answered. */
  readonly status: number | undefined;

  constructor(message: string, code: FrontToolErrorCode, status?: number) {
    super(message);
    this.name = "FrontToolError";
    this.code = code;
    this.status = status;
  }
}

const FRONT_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "front",
  description: "A Front API token or OAuth access token."
};

const DATA_CLASSES = ["support-content", "personal"];

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: FrontFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

type Query = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly query?: Query;
  readonly body?: JsonObject;
}

/**
 * Create the Front tools: five read tools and, unless `readOnly` is set, four write tools and (unless
 * `allowDelete` is `false`) one delete tool, all of which need approval. Throws a `TypeError` when neither or
 * both of `token` and `getToken` are given, or an option is out of range or not of its type. Options are read
 * as own properties only.
 *
 * Results are compact projections. A list returns `{ <rows>, truncated }`; `truncated` is `true` when more
 * rows existed than were returned, because of a row cap, `maxPages`, or the {@link MAX_RESULT_BYTES}-byte JSON
 * cap, which drops trailing whole records. Conversations carry `id`, `subject` (300 characters), `status`,
 * `assignee`, `recipient`, `tags` (20), `is_private` and `created_at`; messages carry `id`, `type`,
 * `is_inbound`, `created_at`, `subject`, `blurb`, `author`, `recipients` (10) and `body` as plain text (4,000
 * characters); comments carry `id`, `author`, `body` (4,000), `posted_at` and `is_pinned`.
 */
export function createFrontTools(options: FrontToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const tools: ToolDefinition[] = [
    {
      name: "front_list_conversations",
      description: `List Front conversations, newest activity first, from all inboxes or one inbox. Filter by status. Returns at most ${Math.min(settings.maxResults, CONVERSATION_ROWS)} compact records.`,
      inputSchema: objectSchema({
        inboxId: { type: "string", description: "Only conversations of this inbox (inb_...)." },
        statuses: { type: "array", items: { type: "string", enum: [...STATUSES] }, minItems: 1, maxItems: 4, uniqueItems: true, description: "Only conversations with one of these statuses." },
        limit: pageSizeSchema(25)
      }, []),
      annotations: readAnnotations("List Front conversations"),
      async execute(input, context) {
        const tool = "front_list_conversations";
        const inboxId = own(input, "inboxId") === undefined ? undefined : prefixedId(own(input, "inboxId"), "inb_", "inboxId", tool);
        const query: Query = [];
        const statuses = own(input, "statuses");
        if (statuses !== undefined) {
          if (!Array.isArray(statuses) || statuses.length === 0 || statuses.length > STATUSES.length) throw invalid(tool, "statuses must list 1 to 4 statuses");
          const seen = new Set<string>();
          for (const status of statuses) {
            if (typeof status !== "string" || !(STATUSES as readonly string[]).includes(status) || seen.has(status)) {
              throw invalid(tool, `statuses must be unique values of ${STATUSES.join(", ")}`);
            }
            seen.add(status);
            query.push(["q[statuses]", status]);
          }
        }
        const size = pageSize(input, tool, 25);
        const path = inboxId === undefined ? "/conversations" : `/inboxes/${inboxId}/conversations`;
        const page = await pagedRows(settings, tool, context, path, query, size, CONVERSATION_ROWS, projectConversation);
        return page("conversations");
      }
    },
    {
      name: "front_list_messages",
      description: `List the messages of a Front conversation, newest first, with the body as plain text. Returns at most ${Math.min(settings.maxResults, MESSAGE_ROWS)} compact records.`,
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation (cnv_...)." },
        limit: pageSizeSchema(20)
      }, ["conversationId"]),
      annotations: readAnnotations("List Front messages"),
      async execute(input, context) {
        const tool = "front_list_messages";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const size = pageSize(input, tool, 20);
        const page = await pagedRows(settings, tool, context, `/conversations/${id}/messages`, [], size, MESSAGE_ROWS, projectMessage);
        return page("messages");
      }
    },
    {
      name: "front_list_comments",
      description: "List the internal comments of a Front conversation, newest first. Comments are visible to teammates only.",
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation (cnv_...)." },
        limit: { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE, description: "Comments to return. Default 20." }
      }, ["conversationId"]),
      annotations: readAnnotations("List Front comments"),
      async execute(input, context) {
        const tool = "front_list_comments";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const rows = Math.min(pageSize(input, tool, 20), settings.maxResults);
        return unpagedRows(settings, tool, context, `/conversations/${id}/comments`, rows, projectComment, "comments");
      }
    },
    {
      name: "front_list_teammates",
      description: `List the Front teammates, to find a tea_ id for assigning a conversation or naming an author. Returns at most ${Math.min(settings.maxResults, 100)} compact records.`,
      inputSchema: objectSchema({ limit: { type: "integer", minimum: 1, maximum: 100, description: "Teammates to return. Default 50." } }, []),
      annotations: readAnnotations("List Front teammates"),
      async execute(input, context) {
        const tool = "front_list_teammates";
        const rows = Math.min(limitValue(input, tool, 50, 100), settings.maxResults);
        return unpagedRows(settings, tool, context, "/teammates", rows, projectTeammate, "teammates");
      }
    },
    {
      name: "front_list_tags",
      description: `List the Front tags, to find a tag_ id for tagging or untagging a conversation. Returns at most ${Math.min(settings.maxResults, TAG_ROWS)} compact records.`,
      inputSchema: objectSchema({ limit: pageSizeSchema(50) }, []),
      annotations: readAnnotations("List Front tags"),
      async execute(input, context) {
        const tool = "front_list_tags";
        const size = pageSize(input, tool, 50);
        const page = await pagedRows(settings, tool, context, "/tags", [], size, TAG_ROWS, projectTag);
        return page("tags");
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "front_send_reply",
      description: `Reply to a Front conversation. Front sends the message to the customer (email, SMS or chat) at the conversation's own recipients, and the conversation stays open. Body: 1 to ${MAX_BODY_CHARS} characters. Customer-visible; needs approval.`,
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation to reply to (cnv_...)." },
        body: { type: "string", description: `The reply text, 1 to ${MAX_BODY_CHARS} characters.` },
        authorId: { type: "string", description: "The teammate (tea_...) the reply is posted as. Omitted, it is posted as the token's owner." }
      }, ["conversationId", "body"]),
      annotations: writeAnnotations("Send Front reply", "critical"),
      async execute(input, context) {
        const tool = "front_send_reply";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const body = messageText(input, "body", tool);
        const author = own(input, "authorId");
        const payload: Record<string, JsonValue> = { body };
        if (author !== undefined) payload.author_id = prefixedId(author, "tea_", "authorId", tool);
        payload.options = { archive: false };
        const answer = await json(settings, tool, { method: "POST", path: `/conversations/${id}/messages`, body: payload }, context, true);
        const uid = field(answer, "message_uid");
        const status = field(answer, "status");
        return {
          ...(typeof status === "string" ? { status: clip(status, 64) } : {}),
          ...(typeof uid === "string" && alnum(uid, 64) ? { message_uid: uid } : {})
        };
      }
    },
    {
      name: "front_add_comment",
      description: `Add an internal comment to a Front conversation, visible to teammates only. Body: 1 to ${MAX_BODY_CHARS} characters. Needs approval.`,
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation (cnv_...)." },
        body: { type: "string", description: `The comment text, 1 to ${MAX_BODY_CHARS} characters.` },
        authorId: { type: "string", description: "The teammate (tea_...) the comment is posted as. Omitted, it is posted as the token's owner." }
      }, ["conversationId", "body"]),
      annotations: writeAnnotations("Add Front comment", "high"),
      async execute(input, context) {
        const tool = "front_add_comment";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const body = messageText(input, "body", tool);
        const author = own(input, "authorId");
        const payload: Record<string, JsonValue> = { body };
        if (author !== undefined) payload.author_id = prefixedId(author, "tea_", "authorId", tool);
        const comment = await json(settings, tool, { method: "POST", path: `/conversations/${id}/comments`, body: payload }, context, true);
        return pick(comment, ["id", "posted_at"]);
      }
    },
    {
      name: "front_assign_conversation",
      description: "Assign a Front conversation to a teammate, or unassign it with a null assigneeId. Needs approval.",
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation (cnv_...)." },
        assigneeId: { type: ["string", "null"], description: "The teammate (tea_...), or null to unassign." }
      }, ["conversationId", "assigneeId"]),
      annotations: writeAnnotations("Assign Front conversation", "high"),
      async execute(input, context) {
        const tool = "front_assign_conversation";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const assignee = own(input, "assigneeId");
        const assigneeId = assignee === null ? null : prefixedId(assignee, "tea_", "assigneeId", tool);
        await json(settings, tool, { method: "PUT", path: `/conversations/${id}/assignee`, body: { assignee_id: assigneeId } }, context, true);
        return { conversationId: id, assigneeId };
      }
    },
    {
      name: "front_tag_conversation",
      description: `Add 1 to ${MAX_TAG_IDS} tags to a Front conversation. Tags can fire company rules. Needs approval.`,
      inputSchema: objectSchema({
        conversationId: { type: "string", description: "The conversation (cnv_...)." },
        tagIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_TAG_IDS, uniqueItems: true, description: "The tags (tag_...) to add." }
      }, ["conversationId", "tagIds"]),
      annotations: writeAnnotations("Tag Front conversation", "high"),
      async execute(input, context) {
        const tool = "front_tag_conversation";
        const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
        const tagIds = tagList(input, tool);
        await json(settings, tool, { method: "POST", path: `/conversations/${id}/tags`, body: { tag_ids: tagIds } }, context, true);
        return { conversationId: id, tagIds };
      }
    }
  );
  if (own(options, "allowDelete") === false) return tools;
  tools.push({
    name: "front_untag_conversation",
    description: `Remove 1 to ${MAX_TAG_IDS} tags from a Front conversation. Tag removal can fire company rules. Needs approval.`,
    inputSchema: objectSchema({
      conversationId: { type: "string", description: "The conversation (cnv_...)." },
      tagIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_TAG_IDS, uniqueItems: true, description: "The tags (tag_...) to remove." }
    }, ["conversationId", "tagIds"]),
    annotations: writeAnnotations("Untag Front conversation", "critical"),
    async execute(input, context) {
      const tool = "front_untag_conversation";
      const id = prefixedId(own(input, "conversationId"), "cnv_", "conversationId", tool);
      const tagIds = tagList(input, tool);
      await json(settings, tool, { method: "DELETE", path: `/conversations/${id}/tags`, body: { tag_ids: tagIds } }, context, true);
      return { conversationId: id, tagIds };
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

// A Front token is printable ASCII with no spaces; anything else would be refused or mangled by fetch.
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

function booleanOption(options: object, key: string): void {
  const value = own(options, key);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`createFrontTools: ${key} must be true or false.`);
}

function integerOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createFrontTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function readSettings(options: FrontToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createFrontTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !regExpTest(TOKEN_PATTERN, token))) {
    throw new TypeError("createFrontTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createFrontTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createFrontTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createFrontTools: fetch must be a function.");
  booleanOption(options, "readOnly");
  booleanOption(options, "allowDelete");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as FrontFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", FRONT_DEFAULT_TIMEOUT_MS, 2_147_483_647),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, FRONT_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, MAX_PAGES_LIMIT)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function pageSizeSchema(fallback: number): JsonObject {
  return { type: "integer", minimum: 1, maximum: MAX_PAGE_SIZE, description: `Records asked of Front per page, 1 to ${MAX_PAGE_SIZE}. Default ${fallback}.` };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: DATA_CLASSES, auth: [FRONT_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: DATA_CLASSES, auth: [FRONT_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, hand-written bounded checks)

function invalid(tool: string, problem: string): FrontToolError {
  return new FrontToolError(`Front ${tool} failed: ${problem}.`, "invalid_input");
}

function isLowerBase36(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

/** A Front id: a fixed prefix and 1 to 24 characters of lowercase base 36. The length is checked first, then each character. */
function prefixedId(value: unknown, prefix: string, key: string, tool: string): string {
  const bad = invalid(tool, `${key} must be a ${prefix} id: ${prefix} and 1 to ${MAX_ID_SUFFIX} lowercase letters or digits`);
  if (typeof value !== "string" || value.length <= prefix.length || value.length > prefix.length + MAX_ID_SUFFIX || !value.startsWith(prefix)) throw bad;
  for (let i = prefix.length; i < value.length; i += 1) {
    if (!isLowerBase36(value.charCodeAt(i))) throw bad;
  }
  return value;
}

function alnum(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}

function limitValue(input: JsonObject, tool: string, fallback: number, max: number): number {
  const value = own(input, "limit");
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw invalid(tool, `limit must be an integer from 1 to ${max}`);
  return value;
}

function pageSize(input: JsonObject, tool: string, fallback: number): number {
  return limitValue(input, tool, fallback, MAX_PAGE_SIZE);
}

/** A message or comment text: 1 to 10,000 characters, no control character but newline and tab. */
function messageText(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_BODY_CHARS) throw invalid(tool, `${key} must be a string of 1 to ${MAX_BODY_CHARS} characters`);
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10) || c === 127) throw invalid(tool, `${key} must not contain control characters other than newline and tab`);
  }
  return value;
}

function tagList(input: JsonObject, tool: string): string[] {
  const value = own(input, "tagIds");
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TAG_IDS) throw invalid(tool, `tagIds must list 1 to ${MAX_TAG_IDS} tag ids`);
  const ids: string[] = [];
  for (const entry of value) {
    const id = prefixedId(entry, "tag_", "tagIds", tool);
    if (ids.includes(id)) throw invalid(tool, "tagIds must be unique");
    ids.push(id);
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function encodeQuery(query: Query): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

function codeOf(status: number): FrontToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

interface Session {
  call(req: Request): Promise<{ readonly status: number; readonly body: unknown }>;
  fail(problem: string, code: FrontToolErrorCode, status?: number): FrontToolError;
}

async function withSession<T>(settings: Settings, tool: string, context: ToolExecutionContext, work: (session: Session) => Promise<T>): Promise<T> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: FrontToolErrorCode, status?: number): FrontToolError =>
    new FrontToolError(`Front ${tool} failed: ${problem}`, code, status);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, every request and reading each answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): FrontToolError => cancelled()
    ? fail("the call was cancelled.", "aborted")
    : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
  const settle = <U>(promise: Promise<U>): Promise<U> => new Promise<U>((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const onAbort = (): void => reject(stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
  const token = async (): Promise<string> => {
    let value: unknown = settings.token;
    const getToken = settings.getToken;
    if (getToken !== undefined) {
      try {
        value = await settle(Promise.resolve().then(() => getToken()));
      } catch (error) {
        if (error instanceof FrontToolError) throw error;
        throw fail("the token could not be read.", "credential_unavailable");
      }
    }
    if (typeof value !== "string" || !regExpTest(TOKEN_PATTERN, value)) throw fail("the token could not be read.", "credential_unavailable");
    return value;
  };
  const session: Session = {
    async call(req) {
      const bearer = await token();
      const query = req.query === undefined || req.query.length === 0 ? "" : `?${encodeQuery(req.query)}`;
      const headers: Record<string, string> = { Authorization: `Bearer ${bearer}`, Accept: "application/json" };
      if (req.body !== undefined) headers["Content-Type"] = "application/json";
      const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as FrontFetch | undefined);
      if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
      let status: number;
      let text = "";
      try {
        const response = await settle(Promise.resolve().then(() => fetchImpl(`${FRONT_API_BASE_URL}${req.path}${query}`, {
          method: req.method,
          headers,
          ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
          signal,
          redirect: "manual"
        })));
        status = response.status;
        if (status < 300 || status >= 400) text = await settle(Promise.resolve().then(() => response.text()));
      } catch (error) {
        if (error instanceof FrontToolError) throw error;
        if (signal.aborted) throw stopped();
        throw fail("the request did not complete.", "http_error");
      }
      if (status < 200 || status >= 300) throw fail(`HTTP ${status}.`, codeOf(status), status);
      let body: unknown;
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        // A write Front accepted with a 2xx is done; a failure here would invite a retry that sends it twice.
        if (req.method !== "GET") return { status, body: undefined };
        throw fail("the response is not JSON.", "invalid_response", status);
      }
      return { status, body };
    },
    fail
  };
  return work(session);
}

/** One request whose answer is a JSON object, or, when `emptyOk`, may be empty (a 204). */
async function json(settings: Settings, tool: string, req: Request, context: ToolExecutionContext, emptyOk: boolean): Promise<JsonObject> {
  return withSession(settings, tool, context, async (session) => {
    const { body } = await session.call(req);
    if (body === undefined && emptyOk) return {};
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw session.fail("the response is not a JSON object.", "invalid_response");
    return body as JsonObject;
  });
}

/** One request to an endpoint with no documented paging: the first answer's `_results`, cut to `rows`. */
async function unpagedRows(
  settings: Settings,
  tool: string,
  context: ToolExecutionContext,
  path: string,
  rows: number,
  project: (entry: unknown) => JsonObject,
  key: string
): Promise<JsonObject> {
  return withSession(settings, tool, context, async (session) => {
    const { body } = await session.call({ method: "GET", path });
    const list = field(body, "_results");
    if (!Array.isArray(list)) throw session.fail("the response is not a list.", "invalid_response");
    const kept = list.slice(0, rows).map(project);
    return fitResult(key, kept, list.length > rows);
  });
}

/** `next` is a Front company host: `api2.frontapp.com` or one `<label>.api.frontapp.com`, the label 1 to 63 of a-z, 0-9 and `-`, not edged by `-`. */
function frontHostOk(host: string): boolean {
  if (host === FRONT_API_HOST) return true;
  if (!host.endsWith(FRONT_COMPANY_HOST_SUFFIX)) return false;
  const label = host.slice(0, host.length - FRONT_COMPANY_HOST_SUFFIX.length);
  if (label.length === 0 || label.length > 63 || label.startsWith("-") || label.endsWith("-")) return false;
  for (let i = 0; i < label.length; i += 1) {
    const c = label.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

function tokenOk(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PAGE_TOKEN_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (!word && c !== 45 && c !== 46 && c !== 95 && c !== 126) return false; // - . _ ~
  }
  return true;
}

/**
 * The `page_token` of a `_pagination.next` link, or undefined when the link is not acceptable: not `https:`,
 * with user info or a port, on another host, on another path than the request's own, or without exactly one
 * plain `page_token`. Nothing else of the link is used.
 */
function nextToken(next: string, path: string): string | undefined {
  if (next.length === 0 || next.length > MAX_NEXT_URL_CHARS) return undefined;
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || !frontHostOk(url.hostname)) return undefined;
  if (url.pathname !== path) return undefined;
  const tokens = url.searchParams.getAll("page_token");
  if (tokens.length !== 1 || !tokenOk(tokens[0]!)) return undefined;
  return tokens[0];
}

/**
 * Collect rows across pages with Front's own cursor. Each page is asked for on the pinned API base with the
 * original query and the accepted `page_token`, so no response can send a request to another host. The loop
 * stops at the row cap or `maxPages` pages, and `truncated` says more existed. A `next` that is not acceptable
 * ends paging and counts as more rows.
 */
async function pagedRows(
  settings: Settings,
  tool: string,
  context: ToolExecutionContext,
  path: string,
  base: Query,
  size: number,
  toolRows: number,
  project: (entry: unknown) => JsonObject
): Promise<(key: string) => JsonObject> {
  const cap = Math.min(settings.maxResults, toolRows);
  return withSession(settings, tool, context, async (session) => {
    const rows: JsonObject[] = [];
    let token: string | undefined;
    let more = false;
    for (let page = 0; page < settings.maxPages; page += 1) {
      const query: Query = [...base, ["limit", String(size)]];
      if (token !== undefined) query.push(["page_token", token]);
      const { body } = await session.call({ method: "GET", path, query });
      const list = field(body, "_results");
      if (!Array.isArray(list)) throw session.fail("the response is not a list.", "invalid_response");
      const room = cap - rows.length;
      for (const entry of list.slice(0, room)) rows.push(project(entry));
      const raw = field(field(body, "_pagination"), "next");
      const hasNext = raw !== undefined && raw !== null && raw !== "";
      more = list.length > room || hasNext;
      if (!more) break;
      if (rows.length >= cap) break;
      token = typeof raw === "string" ? nextToken(raw, path) : undefined;
      if (token === undefined) break;
      if (page === settings.maxPages - 1) break;
    }
    return (key: string) => fitResult(key, rows, more);
  });
}

/** Drop trailing whole records until the result's JSON fits the byte cap. */
function fitResult(key: string, rows: JsonObject[], truncatedAlready: boolean): JsonObject {
  let kept = rows;
  let truncated = truncatedAlready;
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify({ [key]: kept, truncated: true }), "utf8") > MAX_RESULT_BYTES) {
    kept = kept.slice(0, -1);
    truncated = true;
  }
  return { [key]: kept, truncated };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only, bounded text.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** The first `max` UTF-16 units of a string, without cutting a surrogate pair in half. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

function pick(value: unknown, keys: readonly string[], limits: Record<string, number> = {}): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (typeof v === "string") out[key] = clip(v, limits[key] ?? 500);
    else if (v === null || typeof v === "number" || typeof v === "boolean") out[key] = v;
  }
  return out;
}

function ref(value: unknown, keys: readonly string[]): JsonObject | null {
  if (typeof value !== "object" || value === null) return null;
  return pick(value, keys);
}

function list(value: unknown, max: number, project: (entry: unknown) => JsonObject): JsonObject[] {
  return Array.isArray(value) ? value.slice(0, max).map(project) : [];
}

function projectConversation(value: unknown): JsonObject {
  return {
    ...pick(value, ["id", "subject", "status"], { subject: MAX_SUBJECT_CHARS }),
    assignee: ref(field(value, "assignee"), ["id", "email"]),
    recipient: ref(field(value, "recipient"), ["handle", "role"]),
    tags: list(field(value, "tags"), 20, (tag) => pick(tag, ["id", "name"], { name: 100 })),
    ...pick(value, ["is_private", "created_at"])
  };
}

function projectMessage(value: unknown): JsonObject {
  const body = field(value, "body");
  return {
    ...pick(value, ["id", "type", "is_inbound", "created_at", "subject", "blurb"], { subject: MAX_SUBJECT_CHARS, blurb: MAX_SUBJECT_CHARS }),
    author: ref(field(value, "author"), ["id", "email"]),
    recipients: list(field(value, "recipients"), 10, (entry) => pick(entry, ["handle", "role"])),
    ...(typeof body === "string" ? { body: clip(htmlToText(body), MAX_TEXT_CHARS) } : {})
  };
}

function projectComment(value: unknown): JsonObject {
  const body = field(value, "body");
  return {
    ...pick(value, ["id"]),
    author: ref(field(value, "author"), ["id", "email"]),
    body: typeof body === "string" ? clip(body, MAX_TEXT_CHARS) : "",
    ...pick(value, ["posted_at", "is_pinned"])
  };
}

function projectTeammate(value: unknown): JsonObject {
  return pick(value, ["id", "email", "username", "first_name", "last_name", "is_available", "type"]);
}

function projectTag(value: unknown): JsonObject {
  return pick(value, ["id", "name", "description", "is_private"], { name: 100, description: 200 });
}

// ---------------------------------------------------------------------------------------------------------
// Plain text from a message body (HTML or text), by a single bounded scan.

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const BREAK_TAGS = new Set(["br", "p", "div", "li", "tr", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "ul", "ol", "table"]);

function isLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function htmlToText(source: string): string {
  const html = source.length > MAX_HTML_CHARS ? textStart(source, MAX_HTML_CHARS) : source;
  const lower = html.toLowerCase();
  let out = "";
  const space = (): void => { if (out !== "" && !out.endsWith(" ") && !out.endsWith("\n")) out += " "; };
  const newline = (): void => {
    if (out.endsWith(" ")) out = out.slice(0, -1);
    if (out !== "" && !out.endsWith("\n")) out += "\n";
  };
  let i = 0;
  // Once no `>` is left, every later `<` is text, so the search for one runs at most once to the end.
  let noClose = false;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === "<") {
      // Markup starts with a letter, `/`, `!` or `?`; any other `<`, as in "a < b", is text.
      const next = html.charCodeAt(i + 1);
      const markup = (next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 47 || next === 33 || next === 63;
      if (!markup) {
        out += "<";
        i += 1;
        continue;
      }
      if (lower.startsWith("<!--", i)) {
        const end = lower.indexOf("-->", i + 4);
        i = end < 0 ? html.length : end + 3;
        continue;
      }
      const close = noClose ? -1 : html.indexOf(">", i + 1);
      if (close < 0) {
        // An unclosed `<` is text, so the rest of the body still reaches the model.
        noClose = true;
        out += "<";
        i += 1;
        continue;
      }
      let j = i + 1;
      const closing = html[j] === "/";
      if (closing) j += 1;
      const start = j;
      while (j < close && isLetter(lower.charCodeAt(j))) j += 1;
      const name = lower.slice(start, j);
      i = close + 1;
      if (name.length === 0) continue;
      if (!closing && (name === "script" || name === "style")) {
        const end = lower.indexOf(`</${name}`, i);
        const stop = end < 0 ? -1 : lower.indexOf(">", end);
        i = stop < 0 ? html.length : stop + 1;
        continue;
      }
      if (BREAK_TAGS.has(name)) newline();
      continue;
    }
    if (ch === "&") {
      // An entity ends within 8 characters, so the `;` is looked for only there and the scan stays linear.
      let semi = -1;
      const last = Math.min(i + 8, html.length - 1);
      for (let k = i + 1; k <= last; k += 1) {
        if (html.charCodeAt(k) === 59) {
          semi = k;
          break;
        }
      }
      if (semi > 0) {
        const entityName = html.slice(i + 1, semi).toLowerCase();
        const entity = Object.hasOwn(ENTITIES, entityName) ? ENTITIES[entityName] : undefined;
        if (entity !== undefined) {
          if (entity === " ") space();
          else out += entity;
          i = semi + 1;
          continue;
        }
      }
      out += "&";
      i += 1;
      continue;
    }
    if (ch === "\n") newline();
    else if (ch === " " || ch === "\t" || ch === "\r") space();
    else out += ch;
    i += 1;
  }
  return out.trim();
}
import { textStart } from "../society-text-cut.js";
