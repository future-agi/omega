/**
 * Native Help Scout connector: tools an agent uses to list mailboxes, conversations and customers and to read a
 * conversation and its threads, and, behind approval, to reply to a customer, add an internal note, change a
 * conversation's status or assignee, and delete a conversation.
 *
 * Every request goes to the one pinned host `https://api.helpscout.net`, on the `/v2/...` and `/v3/...` paths the
 * tools name, with an OAuth2 access token in the `Authorization: Bearer` header only. The token never appears in a
 * URL, a query, a body, a tool result or an error. Redirects are not followed: a merged conversation answers 301
 * and surfaces as status 301. Errors carry the HTTP status and Help Scout's machine error code (the fragment of the
 * error's documentation link), never the message, the rejected value, the field path, the request body or the token.
 *
 * Paging follows the API's own `_links.next.href` whole, and only when it stays on the pinned origin and on the
 * tool's own request path. The connector never builds a `page` or `cursor` itself and never sends `sortField`,
 * `sortOrder`, `query`, `embed` or `customFieldsByIds`.
 *
 * Caps: a reply or note is 1 to 20,000 characters; a projected `preview` keeps 300 characters, a thread `body`
 * 4,000 and any other text 1,000; a result holds whole records only and at most 65,536 bytes of JSON, and
 * carries `truncated: true` when records were left out.
 *
 * Read tools are `readOnly` and low risk. Write tools are `destructive` with risk `"high"`; a customer-visible
 * reply and deleting a conversation are `"critical"`. The runtime asks the `approveTool` handler before each one
 * and refuses the call when there is none.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const HELP_SCOUT_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one call returns. The `maxResults` option can only set a value up to it. */
export const HELP_SCOUT_MAX_RESULTS = 200;

const ORIGIN = "https://api.helpscout.net";
const DEFAULT_MAX_RESULTS = 25;
const MAILBOX_DEFAULT_RESULTS = 50;
const MAILBOX_MAX_RESULTS = 200;
const LIST_MAX_RESULTS = 100;
const MAX_PAGES_LIMIT = 10;
const MAX_RESULT_BYTES = 65_536;
const MAX_TEXT_CHARS = 1000;
const MAX_PREVIEW_CHARS = 300;
const MAX_THREAD_BODY_CHARS = 4000;
const MAX_NOTE_CHARS = 20_000;
const MAX_ID_CHARS = 15;
const MAX_TAG_CHARS = 64;
const MAX_EMAIL_CHARS = 254;
const MAX_NAME_CHARS = 40;
const MAX_HREF_CHARS = 4096;
const MAX_TIMER_MS = 2_147_483_647;
const ERRORS_PATH = "/mailbox-api/overview/errors";

/** The names of the tools {@link createHelpScoutTools} returns. */
export type HelpScoutToolName =
  | "help_scout_list_mailboxes"
  | "help_scout_list_conversations"
  | "help_scout_get_conversation"
  | "help_scout_list_threads"
  | "help_scout_list_customers"
  | "help_scout_reply_conversation"
  | "help_scout_add_note"
  | "help_scout_update_conversation"
  | "help_scout_delete_conversation";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. `headers` is read only for the `Resource-Id` header of a created thread.
 */
export type HelpScoutFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createHelpScoutTools}. Pass exactly one of `accessToken` and `getAccessToken`. */
export interface HelpScoutToolsOptions {
  /** A Help Scout OAuth2 access token. It is sent only in the `Authorization` header. */
  readonly accessToken?: string;
  /**
   * Returns the token for each request instead of a fixed `accessToken`, for a token that expires (every two
   * days) or lives in a secret store. A rejection fails the call with code `credential_unavailable`, without its
   * message.
   */
  readonly getAccessToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: HelpScoutFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link HELP_SCOUT_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /**
   * The records a list call returns when the model passes no `maxResults`: an integer from 1 to
   * {@link HELP_SCOUT_MAX_RESULTS}. Default 25 (50 for mailboxes). The model's own `maxResults` is lowered to the
   * tool's cap: 200 for mailboxes, 100 for the other lists.
   */
  readonly maxResults?: number;
  /** The most pages one list call fetches: an integer from 1 to 10. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Must be `true` or `false`. Default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete tool when `readOnly` is off. Must be `true` or `false`. Default `true`. */
  readonly allowDelete?: boolean;
}

/** Why a Help Scout tool call failed. */
export type HelpScoutToolErrorCode =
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
 * A failed Help Scout call. The message names the tool, the HTTP status and Help Scout's error code; it never
 * holds the token, the query, the request body or the response message.
 */
export class HelpScoutToolError extends Error {
  /** What failed. */
  readonly code: HelpScoutToolErrorCode;
  /** The HTTP status Help Scout answered with, when it answered. */
  readonly status: number | undefined;
  /** Help Scout's machine error code, such as `NotEmpty`, when it sent a well-formed one. */
  readonly helpScoutCode: string | undefined;

  constructor(message: string, code: HelpScoutToolErrorCode, status?: number, helpScoutCode?: string) {
    super(message);
    this.name = "HelpScoutToolError";
    this.code = code;
    this.status = status;
    this.helpScoutCode = helpScoutCode;
  }
}

const HELP_SCOUT_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "help-scout",
  description: "A Help Scout OAuth2 access token."
};

const DATA_CLASSES = ["message_content", "customer_data"];
const READ_STATUSES = ["active", "open", "pending", "closed", "spam", "all"] as const;
const WRITE_STATUSES = ["active", "pending", "closed"] as const;

interface Settings {
  readonly accessToken: string | undefined;
  readonly getAccessToken: (() => string | Promise<string>) | undefined;
  readonly fetch: HelpScoutFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number | undefined;
  readonly maxPages: number;
}

interface Answer {
  readonly body: unknown;
  readonly resourceId: string | undefined;
}

interface Target {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly url: string;
  readonly body?: JsonValue;
}

/**
 * Create the Help Scout tools: five read tools and, unless `readOnly` is set, three write tools plus a delete
 * tool (unless `allowDelete` is `false`), all of which need approval. Throws a `TypeError` when neither or both
 * of `accessToken` and `getAccessToken` are given, or an option is out of range or not of its type. Options are
 * read as own properties only.
 */
export function createHelpScoutTools(options: HelpScoutToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const readOnly = booleanOption(options, "readOnly", false);
  const allowDelete = booleanOption(options, "allowDelete", true);
  const send = (name: string, target: Target, context: ToolExecutionContext): Promise<Answer> => helpScoutRequest(settings, name, target, context);
  const list = (
    name: string, path: string, query: Array<readonly [string, string]>, embedded: string, project: (value: unknown) => JsonObject,
    limit: number, context: ToolExecutionContext
  ): Promise<JsonObject> => collect(settings, send, name, path, query, embedded, project, limit, context);

  const tools: ToolDefinition[] = [
    {
      name: "help_scout_list_mailboxes",
      description: `List the Help Scout mailboxes the credentials can see: id, name and email. Returns at most ${MAILBOX_MAX_RESULTS} mailboxes.`,
      inputSchema: objectSchema({ maxResults: maxResultsSchema(MAILBOX_MAX_RESULTS) }, []),
      annotations: readAnnotations("List Help Scout mailboxes"),
      async execute(input, context) {
        const name = "help_scout_list_mailboxes";
        const limit = resultLimit(input, name, settings.maxResults ?? MAILBOX_DEFAULT_RESULTS, MAILBOX_MAX_RESULTS);
        return list(name, "/v2/mailboxes", [], "mailboxes", projectMailbox, limit, context);
      }
    },
    {
      name: "help_scout_list_conversations",
      description: `List Help Scout conversations, filtered by mailbox, status, one tag, assignee, number or modification time. Returns at most ${LIST_MAX_RESULTS} conversations; a preview is cut to ${MAX_PREVIEW_CHARS} characters.`,
      inputSchema: objectSchema({
        mailboxId: idSchema("Only conversations in this mailbox."),
        status: { type: "string", enum: [...READ_STATUSES], description: "Only conversations with this status." },
        tag: { type: "string", description: `One tag: 1 to ${MAX_TAG_CHARS} letters, digits, spaces, hyphens or underscores.` },
        assignedId: idSchema("Only conversations assigned to this user id."),
        number: idSchema("Only the conversation with this number."),
        modifiedSince: { type: "string", description: "Only conversations modified since this UTC time, as YYYY-MM-DDTHH:MM:SSZ." },
        maxResults: maxResultsSchema(LIST_MAX_RESULTS)
      }, []),
      annotations: readAnnotations("List Help Scout conversations"),
      async execute(input, context) {
        const name = "help_scout_list_conversations";
        const query: Array<readonly [string, string]> = [];
        const mailboxId = optionalId(input, "mailboxId", name);
        if (mailboxId !== undefined) query.push(["inboxId", mailboxId]);
        const status = own(input, "status");
        if (status !== undefined) {
          if (typeof status !== "string" || !(READ_STATUSES as readonly string[]).includes(status)) throw invalid(name, `status must be one of ${READ_STATUSES.join(", ")}`);
          query.push(["status", status]);
        }
        const tag = own(input, "tag");
        if (tag !== undefined) {
          if (typeof tag !== "string" || !isTag(tag)) throw invalid(name, `tag must be one tag of 1 to ${MAX_TAG_CHARS} letters, digits, spaces, hyphens or underscores`);
          query.push(["tag", tag]);
        }
        const assignedId = optionalId(input, "assignedId", name);
        if (assignedId !== undefined) query.push(["assignedId", assignedId]);
        const number = optionalId(input, "number", name);
        if (number !== undefined) query.push(["number", number]);
        const since = optionalTimestamp(input, "modifiedSince", name);
        if (since !== undefined) query.push(["modifiedSince", since]);
        const limit = resultLimit(input, name, settings.maxResults ?? DEFAULT_MAX_RESULTS, LIST_MAX_RESULTS);
        return list(name, "/v3/conversations", query, "conversations", (value) => projectConversation(value, false), limit, context);
      }
    },
    {
      name: "help_scout_get_conversation",
      description: "Retrieve one Help Scout conversation by id, with its tags, cc and bcc addresses, source and custom fields. A merged conversation answers with status 301 and is not followed.",
      inputSchema: objectSchema({ conversationId: idSchema("The conversation id.") }, ["conversationId"]),
      annotations: readAnnotations("Get Help Scout conversation"),
      async execute(input, context) {
        const name = "help_scout_get_conversation";
        const id = idField(input, "conversationId", name);
        const answer = await send(name, { method: "GET", url: `${ORIGIN}/v3/conversations/${encodeURIComponent(id)}` }, context);
        return objectBody(answer.body, name, (value) => projectConversation(value, true));
      }
    },
    {
      name: "help_scout_list_threads",
      description: `List the threads of one Help Scout conversation, newest first. A body is cut to ${MAX_THREAD_BODY_CHARS} characters; attachments are reduced to names and sizes. Returns at most ${LIST_MAX_RESULTS} threads.`,
      inputSchema: objectSchema({ conversationId: idSchema("The conversation id."), maxResults: maxResultsSchema(LIST_MAX_RESULTS) }, ["conversationId"]),
      annotations: readAnnotations("List Help Scout threads"),
      async execute(input, context) {
        const name = "help_scout_list_threads";
        const id = idField(input, "conversationId", name);
        const limit = resultLimit(input, name, settings.maxResults ?? DEFAULT_MAX_RESULTS, LIST_MAX_RESULTS);
        return list(name, `/v3/conversations/${encodeURIComponent(id)}/threads`, [], "threads", projectThread, limit, context);
      }
    },
    {
      name: "help_scout_list_customers",
      description: `List Help Scout customers, filtered by one email address, first name, last name or modification time. Needs the directory permission. Returns at most ${LIST_MAX_RESULTS} customers.`,
      inputSchema: objectSchema({
        email: { type: "string", description: "One email address." },
        firstName: { type: "string", description: `A first name of 1 to ${MAX_NAME_CHARS} characters, without commas.` },
        lastName: { type: "string", description: `A last name of 1 to ${MAX_NAME_CHARS} characters, without commas.` },
        modifiedSince: { type: "string", description: "Only customers modified since this UTC time, as YYYY-MM-DDTHH:MM:SSZ." },
        maxResults: maxResultsSchema(LIST_MAX_RESULTS)
      }, []),
      annotations: readAnnotations("List Help Scout customers"),
      async execute(input, context) {
        const name = "help_scout_list_customers";
        const query: Array<readonly [string, string]> = [];
        if (own(input, "email") !== undefined) query.push(["email", emailField(input, "email", name)]);
        const firstName = optionalName(input, "firstName", name);
        if (firstName !== undefined) query.push(["firstName", firstName]);
        const lastName = optionalName(input, "lastName", name);
        if (lastName !== undefined) query.push(["lastName", lastName]);
        const since = optionalTimestamp(input, "modifiedSince", name);
        if (since !== undefined) query.push(["modifiedSince", since]);
        const limit = resultLimit(input, name, settings.maxResults ?? DEFAULT_MAX_RESULTS, LIST_MAX_RESULTS);
        return list(name, "/v3/customers", query, "customers", projectCustomer, limit, context);
      }
    }
  ];
  if (readOnly) return tools;

  tools.push(
    {
      name: "help_scout_reply_conversation",
      description: "Reply to a customer in a Help Scout conversation. A published reply is emailed to the customer; with draft true it is saved unsent and can be sent later. If status is omitted, Help Scout reopens the conversation. Needs approval.",
      inputSchema: objectSchema({
        conversationId: idSchema("The conversation id."),
        customerId: idSchema("The customer the reply is addressed to."),
        text: { type: "string", description: `The reply text, 1 to ${MAX_NOTE_CHARS} characters.` },
        status: { type: "string", enum: [...WRITE_STATUSES], description: "The conversation's status after the reply. Omitted, Help Scout reopens it." },
        draft: { type: "boolean", description: "Save the reply as a draft instead of sending it. Default false." }
      }, ["conversationId", "customerId", "text"]),
      annotations: writeAnnotations("Reply in Help Scout conversation", "critical"),
      async execute(input, context) {
        const name = "help_scout_reply_conversation";
        const id = idField(input, "conversationId", name);
        const customerId = idField(input, "customerId", name);
        const fields: Record<string, JsonValue> = { customer: { id: Number(customerId) }, text: textField(input, "text", name, MAX_NOTE_CHARS) };
        const status = optionalWriteStatus(input, name);
        const body: Record<string, JsonValue> = status === undefined ? fields : { ...fields, status };
        const draft = own(input, "draft");
        if (draft !== undefined) {
          if (typeof draft !== "boolean") throw invalid(name, "draft must be true or false");
          body.draft = draft;
        }
        const answer = await send(name, { method: "POST", url: `${ORIGIN}/v2/conversations/${encodeURIComponent(id)}/reply`, body }, context);
        return created(answer);
      }
    },
    {
      name: "help_scout_add_note",
      description: "Add an internal note to a Help Scout conversation. The note is not emailed to the customer. If status is omitted, the conversation keeps its status. Needs approval.",
      inputSchema: objectSchema({
        conversationId: idSchema("The conversation id."),
        text: { type: "string", description: `The note text, 1 to ${MAX_NOTE_CHARS} characters.` },
        status: { type: "string", enum: [...WRITE_STATUSES], description: "The conversation's status after the note." }
      }, ["conversationId", "text"]),
      annotations: writeAnnotations("Add Help Scout note", "high"),
      async execute(input, context) {
        const name = "help_scout_add_note";
        const id = idField(input, "conversationId", name);
        const fields: Record<string, JsonValue> = { text: textField(input, "text", name, MAX_NOTE_CHARS) };
        const status = optionalWriteStatus(input, name);
        const body: Record<string, JsonValue> = status === undefined ? fields : { ...fields, status };
        const answer = await send(name, { method: "POST", url: `${ORIGIN}/v2/conversations/${encodeURIComponent(id)}/notes`, body }, context);
        return created(answer);
      }
    },
    {
      name: "help_scout_update_conversation",
      description: "Change one thing about a Help Scout conversation per call: its status (active, pending or closed), its assignee (a user or team id), or remove its assignee with unassign true. Needs approval.",
      inputSchema: objectSchema({
        conversationId: idSchema("The conversation id."),
        status: { type: "string", enum: [...WRITE_STATUSES], description: "The new status." },
        assigneeId: idSchema("The user or team id to assign the conversation to."),
        unassign: { type: "boolean", description: "Pass true to remove the assignee; false is no change." }
      }, ["conversationId"]),
      annotations: writeAnnotations("Update Help Scout conversation", "high"),
      async execute(input, context) {
        const name = "help_scout_update_conversation";
        const id = idField(input, "conversationId", name);
        const status = optionalWriteStatus(input, name);
        const assigneeId = optionalId(input, "assigneeId", name);
        const unassign = own(input, "unassign");
        if (unassign !== undefined && typeof unassign !== "boolean") throw invalid(name, "unassign must be true or false");
        const changes = (status === undefined ? 0 : 1) + (assigneeId === undefined ? 0 : 1) + (unassign === true ? 1 : 0);
        if (changes !== 1) throw invalid(name, "give exactly one of status, assigneeId and unassign");
        const patch: JsonObject = status !== undefined
          ? { op: "replace", path: "/status", value: status }
          : assigneeId !== undefined
            ? { op: "replace", path: "/assignTo", value: Number(assigneeId) }
            : { op: "remove", path: "/assignTo" };
        await send(name, { method: "PATCH", url: `${ORIGIN}/v2/conversations/${encodeURIComponent(id)}`, body: patch }, context);
        return { conversationId: id, updated: true };
      }
    }
  );
  if (!allowDelete) return tools;

  tools.push({
    name: "help_scout_delete_conversation",
    description: "Delete a Help Scout conversation. Needs approval.",
    inputSchema: objectSchema({ conversationId: idSchema("The conversation id.") }, ["conversationId"]),
    annotations: writeAnnotations("Delete Help Scout conversation", "critical"),
    async execute(input, context) {
      const name = "help_scout_delete_conversation";
      const id = idField(input, "conversationId", name);
      await send(name, { method: "DELETE", url: `${ORIGIN}/v2/conversations/${encodeURIComponent(id)}` }, context);
      return { conversationId: id, deleted: true };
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
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createHelpScoutTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, min: number, max: number): number | undefined {
  const value = own(options, key);
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`createHelpScoutTools: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readSettings(options: HelpScoutToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createHelpScoutTools: options are required.");
  const accessToken = own(options, "accessToken");
  const getAccessToken = own(options, "getAccessToken");
  if (accessToken !== undefined && (typeof accessToken !== "string" || !isPrintableAscii(accessToken))) {
    throw new TypeError("createHelpScoutTools: accessToken must be a non-empty string of printable ASCII without spaces.");
  }
  if (getAccessToken !== undefined && typeof getAccessToken !== "function") throw new TypeError("createHelpScoutTools: getAccessToken must be a function.");
  if ((accessToken === undefined) === (getAccessToken === undefined)) throw new TypeError("createHelpScoutTools: pass exactly one of accessToken and getAccessToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createHelpScoutTools: fetch must be a function.");
  return {
    accessToken: accessToken as string | undefined,
    getAccessToken: getAccessToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as HelpScoutFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", 1, MAX_TIMER_MS) ?? HELP_SCOUT_DEFAULT_TIMEOUT_MS,
    maxResults: integerOption(options, "maxResults", 1, HELP_SCOUT_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", 1, MAX_PAGES_LIMIT) ?? MAX_PAGES_LIMIT
  };
}

// ---------------------------------------------------------------------------------------------------------
// Annotations and schemas

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function idSchema(description: string): JsonObject {
  return { type: "string", description: `${description} Digits only, without a leading zero.` };
}

function maxResultsSchema(max: number): JsonObject {
  return { type: "integer", minimum: 1, maximum: max, description: `The most records to return; more than ${max} is refused.` };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: [...DATA_CLASSES], auth: [HELP_SCOUT_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: [...DATA_CLASSES], auth: [HELP_SCOUT_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every check is bounded by a length cap first)

function invalid(tool: string, problem: string): HelpScoutToolError {
  return new HelpScoutToolError(`Help Scout ${tool} failed: ${problem}.`, "invalid_input");
}

/** 1 to 15 ASCII digits, no leading zero, no sign or separator. A safe integer number is accepted as its digits. */
function checkedId(value: unknown): string | undefined {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 1) return undefined;
    text = String(value);
  } else if (typeof value === "string") {
    text = value;
  } else {
    return undefined;
  }
  if (text.length < 1 || text.length > MAX_ID_CHARS || text.charCodeAt(0) === 0x30) return undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return undefined;
  }
  return text;
}

function idField(input: JsonObject, key: string, tool: string): string {
  const id = checkedId(own(input, key));
  if (id === undefined) throw invalid(tool, `${key} must be a numeric id of 1 to ${MAX_ID_CHARS} digits without a leading zero`);
  return id;
}

function optionalId(input: JsonObject, key: string, tool: string): string | undefined {
  return own(input, key) === undefined ? undefined : idField(input, key, tool);
}

function textField(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function emailField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  const problem = `${key} must be one email address of at most ${MAX_EMAIL_CHARS} characters`;
  if (typeof value !== "string" || value.length < 3 || value.length > MAX_EMAIL_CHARS) throw invalid(tool, problem);
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@") || at === value.length - 1) throw invalid(tool, problem);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x2c || c === 0x22) throw invalid(tool, problem);
  }
  return value;
}

function optionalName(input: JsonObject, key: string, tool: string): string | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_NAME_CHARS || hasControl(value) || value.includes(",")) {
    throw invalid(tool, `${key} must be 1 to ${MAX_NAME_CHARS} characters without control characters or commas`);
  }
  return value;
}

function isTag(value: string): boolean {
  if (value.length < 1 || value.length > MAX_TAG_CHARS) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x20 || c === 0x2d || c === 0x5f;
    if (!ok) return false;
  }
  return true;
}

function digitsAt(value: string, from: number, count: number): number | undefined {
  let n = 0;
  for (let i = from; i < from + count; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return undefined;
    n = n * 10 + (c - 0x30);
  }
  return n;
}

/** `YYYY-MM-DDTHH:MM:SSZ`, checked by hand. */
function isTimestamp(value: string): boolean {
  if (value.length !== 20) return false;
  if (value[4] !== "-" || value[7] !== "-" || value[10] !== "T" || value[13] !== ":" || value[16] !== ":" || value[19] !== "Z") return false;
  const year = digitsAt(value, 0, 4);
  const month = digitsAt(value, 5, 2);
  const day = digitsAt(value, 8, 2);
  const hour = digitsAt(value, 11, 2);
  const minute = digitsAt(value, 14, 2);
  const second = digitsAt(value, 17, 2);
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined || second === undefined) return false;
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 59;
}

function optionalTimestamp(input: JsonObject, key: string, tool: string): string | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isTimestamp(value)) throw invalid(tool, `${key} must be a UTC time as YYYY-MM-DDTHH:MM:SSZ`);
  return value;
}

function optionalWriteStatus(input: JsonObject, tool: string): string | undefined {
  const value = own(input, "status");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(WRITE_STATUSES as readonly string[]).includes(value)) throw invalid(tool, `status must be one of ${WRITE_STATUSES.join(", ")}`);
  return value;
}

function resultLimit(input: JsonObject, tool: string, fallback: number, max: number): number {
  const value = own(input, "maxResults");
  if (value === undefined) return Math.min(fallback, max);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw invalid(tool, `maxResults must be an integer from 1 to ${max}`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.accessToken;
  const getAccessToken = settings.getAccessToken;
  if (getAccessToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getAccessToken()));
    } catch (error) {
      if (error instanceof HelpScoutToolError) throw error;
      throw new HelpScoutToolError(`Help Scout ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isPrintableAscii(token)) {
    throw new HelpScoutToolError(`Help Scout ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): HelpScoutToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function isFragment(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x2d)) return false;
  }
  return true;
}

/**
 * Help Scout's machine code: the `#fragment` of the first error's documentation link, taken only when the link is
 * an http(s) link to the two documentation hosts' errors page. The link is parsed, never fetched.
 */
function errorCode(body: unknown): string | undefined {
  const errors = field(field(body, "_embedded"), "errors");
  if (!Array.isArray(errors)) return undefined;
  const href = field(field(field(errors[0], "_links"), "about"), "href");
  if (typeof href !== "string" || href.length > MAX_HREF_CHARS) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.hostname !== "developer.helpscout.net" && url.hostname !== "developer.helpscout.com") return undefined;
  if (url.pathname !== ERRORS_PATH && url.pathname !== `${ERRORS_PATH}/`) return undefined;
  if (url.search !== "" || url.username !== "" || url.password !== "") return undefined;
  const fragment = url.hash.slice(1);
  return isFragment(fragment) ? fragment : undefined;
}

async function helpScoutRequest(settings: Settings, tool: string, target: Target, context: ToolExecutionContext): Promise<Answer> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: HelpScoutToolErrorCode, status?: number, vendorCode?: string): HelpScoutToolError =>
    new HelpScoutToolError(`Help Scout ${tool} failed: ${problem}`, code, status, vendorCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): HelpScoutToolError => cancelled()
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
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const hasBody = target.body !== undefined;
  if (hasBody) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as HelpScoutFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let resourceId: string | undefined;
  let raw: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(target.url, {
      method: target.method,
      headers,
      ...(hasBody ? { body: JSON.stringify(target.body) } : {}),
      redirect: "manual",
      signal
    })));
    status = response.status;
    ok = response.ok;
    const header = response.headers?.get("Resource-Id");
    resourceId = typeof header === "string" ? header : undefined;
    raw = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof HelpScoutToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  let body: unknown;
  try {
    body = raw === "" ? undefined : JSON.parse(raw);
  } catch {
    body = undefined;
    if (ok && raw !== "") throw fail("the response is not JSON.", "invalid_response", status);
  }
  if (!ok) {
    const vendorCode = errorCode(body);
    throw fail(`HTTP ${status}${vendorCode === undefined ? "" : ` (${vendorCode})`}.`, statusCode(status), status, vendorCode);
  }
  if (body !== undefined && (typeof body !== "object" || body === null)) throw fail("the response is not a JSON object.", "invalid_response", status);
  return { body, resourceId };
}

/** The next page URL of a HAL answer, `undefined` on the last page; a link off the pinned origin or the tool's path is refused. */
function nextHref(body: unknown, path: string, tool: string): string | undefined {
  const href = field(field(field(body, "_links"), "next"), "href");
  if (href === undefined) return undefined;
  const refuse = (problem: string): HelpScoutToolError => new HelpScoutToolError(`Help Scout ${tool} failed: ${problem}`, "invalid_response");
  if (typeof href !== "string" || href.length > MAX_HREF_CHARS) throw refuse("the next page link is not a usable URL.");
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    throw refuse("the next page link is not a URL.");
  }
  if (url.origin !== ORIGIN || url.username !== "" || url.password !== "" || url.pathname !== path) {
    throw refuse("the next page link leaves the Help Scout endpoint.");
  }
  return url.href;
}

async function collect(
  settings: Settings,
  send: (name: string, target: Target, context: ToolExecutionContext) => Promise<Answer>,
  tool: string,
  path: string,
  query: Array<readonly [string, string]>,
  embedded: string,
  project: (value: unknown) => JsonObject,
  limit: number,
  context: ToolExecutionContext
): Promise<JsonObject> {
  const text = query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
  let url: string | undefined = `${ORIGIN}${path}${text === "" ? "" : `?${text}`}`;
  const records: JsonObject[] = [];
  let truncated = false;
  for (let page = 1; url !== undefined; page++) {
    const answer: Answer = await send(tool, { method: "GET", url }, context);
    if (typeof answer.body !== "object" || answer.body === null || Array.isArray(answer.body)) {
      throw new HelpScoutToolError(`Help Scout ${tool} failed: the response is not a JSON object.`, "invalid_response");
    }
    // An empty page has no `_embedded` at all.
    const items = field(field(answer.body, "_embedded"), embedded);
    if (items !== undefined && !Array.isArray(items)) throw new HelpScoutToolError(`Help Scout ${tool} failed: the response has no ${embedded} list.`, "invalid_response");
    for (const item of items ?? []) {
      if (records.length >= limit) {
        truncated = true;
        break;
      }
      records.push(project(item));
    }
    // The next link is checked only when it will be followed; on the last page used it only marks the result truncated.
    const more = records.length < limit && page < settings.maxPages;
    const next = more ? nextHref(answer.body, path, tool) : undefined;
    if (!more && field(field(field(answer.body, "_links"), "next"), "href") !== undefined) truncated = true;
    url = truncated ? undefined : next;
  }
  return listResult(embedded, records, truncated);
}

function created(answer: Answer): JsonObject {
  const id = answer.resourceId === undefined ? undefined : checkedId(answer.resourceId);
  return id === undefined ? { created: true } : { threadId: id };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function cut(value: string, max: number): string {
  return value.length > max ? textStart(value, max) : value;
}

function pick(value: unknown, keys: readonly string[], max = MAX_TEXT_CHARS): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (v === null || typeof v === "number" || typeof v === "boolean") out[key] = v;
    else if (typeof v === "string") out[key] = cut(v, max);
  }
  return out;
}

function nested(value: unknown, key: string, keys: readonly string[]): JsonObject | undefined {
  const inner = field(value, key);
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return undefined;
  return pick(inner, keys);
}

function objectBody(body: unknown, tool: string, project: (value: unknown) => JsonObject): JsonObject {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HelpScoutToolError(`Help Scout ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return project(body);
}

function stringList(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string").slice(0, max).map((entry) => cut(entry, MAX_EMAIL_CHARS));
}

function projectMailbox(value: unknown): JsonObject {
  return pick(value, ["id", "name", "email", "createdAt", "updatedAt"]);
}

function projectConversation(value: unknown, detail: boolean): JsonObject {
  const out: Record<string, JsonValue> = {
    ...pick(value, ["id", "number", "subject", "status", "state", "type", "mailboxId", "threads", "createdAt", "closedAt", "userUpdatedAt"]),
    ...pick(value, ["preview"], MAX_PREVIEW_CHARS)
  };
  const assignee = nested(value, "assignee", ["id", "type", "first", "last"]);
  if (assignee !== undefined) out.assignee = assignee;
  const customer = nested(value, "primaryCustomer", ["id", "first", "last", "email"]);
  if (customer !== undefined) out.primaryCustomer = customer;
  const tags = field(value, "tags");
  if (Array.isArray(tags)) {
    out.tags = tags.slice(0, 50).map((tag) => field(tag, "tag")).filter((tag): tag is string => typeof tag === "string").map((tag) => cut(tag, MAX_TAG_CHARS));
  }
  const waiting = field(field(value, "customerWaitingSince"), "time");
  if (typeof waiting === "string") out.customerWaitingSince = cut(waiting, 64);
  if (!detail) return out;
  const cc = stringList(field(value, "cc"), 50);
  if (cc !== undefined) out.cc = cc;
  const bcc = stringList(field(value, "bcc"), 50);
  if (bcc !== undefined) out.bcc = bcc;
  const source = nested(value, "source", ["type", "via"]);
  if (source !== undefined) out.source = source;
  const fields = field(value, "customFields");
  if (Array.isArray(fields)) out.customFields = fields.slice(0, 50).map((entry) => pick(entry, ["id", "name", "text"], 500));
  return out;
}

function projectThread(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {
    ...pick(value, ["id", "type", "status", "state", "createdAt"]),
    ...pick(value, ["body"], MAX_THREAD_BODY_CHARS)
  };
  const createdBy = nested(value, "createdBy", ["id", "type", "first", "last", "email"]);
  if (createdBy !== undefined) out.createdBy = createdBy;
  const customer = nested(value, "customer", ["id", "email"]);
  if (customer !== undefined) out.customer = customer;
  const assignedTo = nested(value, "assignedTo", ["id", "type"]);
  if (assignedTo !== undefined) out.assignedTo = assignedTo;
  const attachments = field(field(value, "_embedded"), "attachments");
  if (Array.isArray(attachments)) {
    out.attachments = attachments.slice(0, 50).map((entry) => {
      const attachment = pick(entry, ["filename", "size"], 255);
      const filename = attachment.filename;
      return { ...(filename === undefined ? {} : { name: filename }), ...(attachment.size === undefined ? {} : { size: attachment.size }) };
    });
  }
  return out;
}

function projectCustomer(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {
    ...pick(value, ["id", "firstName", "lastName", "organizationId", "jobTitle", "conversationCount", "createdAt", "updatedAt"])
  };
  const emails = field(field(value, "_embedded"), "emails");
  if (Array.isArray(emails)) {
    out.emails = emails.slice(0, 20).map((entry) => field(entry, "value")).filter((email): email is string => typeof email === "string").map((email) => cut(email, MAX_EMAIL_CHARS));
  }
  return out;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function listResult(key: string, records: JsonObject[], truncatedByPaging: boolean): JsonObject {
  let kept = records;
  let truncated = truncatedByPaging;
  while (kept.length > 0 && byteLength({ [key]: kept, truncated }) > MAX_RESULT_BYTES) {
    kept = kept.slice(0, -1);
    truncated = true;
  }
  return { [key]: kept, truncated };
}
import { textStart } from "../society-text-cut.js";
