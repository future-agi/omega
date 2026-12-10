/**
 * Native ClickUp connector: tools an agent uses to list workspaces, spaces and lists, search and read tasks and
 * their comments, and, behind approval, to create and update tasks, add comments and delete tasks.
 *
 * Every request goes to the ClickUp API v2 (https://developer.clickup.com/reference) with the token in the
 * `Authorization` header only. A personal API token (`pk_...`) is sent as it is, with no `Bearer` prefix, which
 * is what ClickUp documents (https://developer.clickup.com/docs/authentication); an OAuth access token is sent as
 * `Bearer <token>` when `tokenType` is `"oauth"`. This module does no OAuth: pass a personal token, or a token
 * from your own OAuth app or a hosted connector, as `token` or `getToken`.
 *
 * Lists follow only the vendor's own paging fields: the `page` number and `last_page` flag of the team task
 * search, and the `start` date and `start_id` of the last comment for comments. They never follow a URL from a
 * response. The token never appears in a tool result, an error or a trace: errors carry the HTTP status and,
 * when ClickUp sends one, its short `ECODE`, never the message or the response body. Results are compact
 * projections of ClickUp objects with a fixed set of fields, bounded in bytes, and made of whole items only.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"` (a delete is
 * `"critical"`), so the runtime asks the `approveTool` handler before each call and refuses the call when there
 * is none. The delete tool is present unless `allowDelete` is `false`; `readOnly` drops every write.
 */

import { ownField, setOwn } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const CLICKUP_DEFAULT_TIMEOUT_MS = 30_000;

/** The largest `maxResults` the options accept: the most items one list call can return. The default is 100. */
export const CLICKUP_MAX_RESULTS = 500;

const API_PATH = "/api/v2";
const DEFAULT_ORIGIN = "https://api.clickup.com";
const DEFAULT_MAX_RESULTS = 100;
const DEFAULT_LIMIT = 25;
const DEFAULT_MAX_PAGES = 5;
const MAX_MAX_PAGES = 20;
const COMMENT_PAGE_SIZE = 25;
const MAX_START_PAGE = 1_000;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_RESPONSE_CHARS = 2_000_000;
const MAX_RESULT_BYTES = 60_000;
const MAX_BODY_BYTES = 64_000;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_TEXT_CHARS = 10_000;
const MAX_NAME_CHARS = 1_024;
const MAX_STATUS_CHARS = 200;
const MAX_TOKEN_CHARS = 2_048;
const MAX_NUMERIC_ID_DIGITS = 20;
const MAX_TASK_ID_CHARS = 32;
const MAX_CUSTOM_TASK_ID_CHARS = 64;
const MAX_LIST_ITEMS = 20;
const MAX_CODE_CHARS = 64;

/** The names of the tools {@link createClickUpTools} returns. `clickup_delete_task` is present unless `allowDelete` is `false`. */
export type ClickUpToolName =
  | "clickup_list_workspaces"
  | "clickup_list_spaces"
  | "clickup_list_lists"
  | "clickup_search_tasks"
  | "clickup_get_task"
  | "clickup_list_comments"
  | "clickup_create_task"
  | "clickup_update_task"
  | "clickup_add_comment"
  | "clickup_delete_task";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. `headers` is read only for `Retry-After`.
 */
export type ClickUpFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createClickUpTools}. Pass exactly one of `token` and `getToken`. */
export interface ClickUpToolsOptions {
  /** A ClickUp personal API token or OAuth access token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /**
   * What the token is: `"personal"` (default) sends it as `Authorization: <token>`; `"oauth"` sends
   * `Authorization: Bearer <token>`.
   */
  readonly tokenType?: "personal" | "oauth";
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: ClickUpFetch;
  /** Milliseconds before a request is aborted with code `timeout`. Default {@link CLICKUP_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most items one list call returns, from 1 to {@link CLICKUP_MAX_RESULTS}. Default 100. A larger `limit` from the model is lowered to it. */
  readonly maxResults?: number;
  /** The most pages one list call fetches, from 1 to 20. Default 5. */
  readonly maxPages?: number;
  /**
   * Return only the read tools, so the agent cannot change anything in ClickUp. Default `false`: an opt-in protection,
   * since every write tool is on by default and asks approval on every call. Any value other than `true`, `false` or
   * `undefined` throws a `TypeError` ("readOnly must be true or false.").
   */
  readonly readOnly?: boolean;
  /**
   * Return `clickup_delete_task` (with approval on every call). Default `true`; `false` leaves it out. Ignored with
   * `readOnly`. Any value other than `true`, `false` or `undefined` throws a `TypeError` ("allowDelete must be true or false.").
   */
  readonly allowDelete?: boolean;
  /**
   * The API origin, for a test server only: an `https` origin, or `http` on a loopback host, with no path, query or
   * credentials. Default `https://api.clickup.com`; requests go to its `/api/v2` path.
   */
  readonly baseUrl?: string;
}

/** Why a ClickUp tool call failed. */
export type ClickUpToolErrorCode =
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
 * A failed ClickUp call. The message names the tool, the HTTP status and ClickUp's short error code when it sent
 * one; it never holds the token, the request, ClickUp's message or the response body.
 */
export class ClickUpToolError extends Error {
  /** What failed. */
  readonly code: ClickUpToolErrorCode;
  /** The HTTP status ClickUp answered with, when it answered. */
  readonly status: number | undefined;
  /** ClickUp's short error code (`ECODE`), such as `OAUTH_025`, when it sent one. */
  readonly clickupCode: string | undefined;

  constructor(message: string, code: ClickUpToolErrorCode, status?: number, clickupCode?: string) {
    super(message);
    this.name = "ClickUpToolError";
    this.code = code;
    this.status = status;
    this.clickupCode = clickupCode;
  }
}

const PERSONAL_AUTH: ToolAuthRequirement = {
  type: "apiKey",
  location: "header",
  name: "Authorization",
  description: "A ClickUp personal API token, sent as the Authorization header without a Bearer prefix."
};

const OAUTH_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "clickup",
  description: "A ClickUp OAuth access token."
};

type Form = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly params: Form;
  readonly data?: JsonObject;
  /** A successful answer may have no body (a delete). */
  readonly emptyOk?: boolean;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly oauth: boolean;
  readonly fetch: ClickUpFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

type Call = (name: string, request: Request, context: ToolExecutionContext) => Promise<unknown>;
type Projector = (value: unknown) => JsonObject | undefined;

/** One page of raw items, and where the next page starts when there is one. */
interface Page<C> {
  readonly raw: unknown[];
  readonly next: C | undefined;
}

/**
 * Create the ClickUp tools: six read tools and, unless `readOnly` is set, three write tools and (unless
 * `allowDelete` is `false`) a delete tool, every one of which needs approval. Throws a `TypeError` when neither
 * or both of `token` and `getToken` are given, or an option is out of range. Options are read as own
 * properties only.
 */
export function createClickUpTools(options: ClickUpToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const auth = settings.oauth ? OAUTH_AUTH : PERSONAL_AUTH;
  const read = (title: string): ToolAnnotations => ({ title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["project-management"], auth: [auth] });
  const write = (title: string, risk: ToolRiskLevel): ToolAnnotations => ({
    title, destructive: true, openWorld: true, risk, dataClasses: ["project-management"], auth: [auth], approval: { mode: "always" }
  });
  const call: Call = (name, request, context) => clickupRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "clickup_list_workspaces",
      description: "List the ClickUp workspaces (teams) the token can access.",
      inputSchema: objectSchema({}, []),
      annotations: read("List ClickUp workspaces"),
      async execute(_input, context) {
        const tool = "clickup_list_workspaces";
        return collect(settings, tool, settings.maxResults, projectNamed, async () => listPage(tool, await call(tool, { method: "GET", path: "/team", params: [] }, context), "teams"));
      }
    },
    {
      name: "clickup_list_spaces",
      description: `List the spaces of a ClickUp workspace. Returns at most ${settings.maxResults} spaces per call.`,
      inputSchema: objectSchema({ teamId: ID_SCHEMA("The workspace (team) id.") }, ["teamId"]),
      annotations: read("List ClickUp spaces"),
      async execute(input, context) {
        const tool = "clickup_list_spaces";
        const team = numericField(input, "teamId", tool);
        return collect(settings, tool, settings.maxResults, projectSpace,
          async () => listPage(tool, await call(tool, { method: "GET", path: `/team/${enc(team)}/space`, params: [["archived", "false"]] }, context), "spaces"));
      }
    },
    {
      name: "clickup_list_lists",
      description: `List the lists of a ClickUp space (those outside any folder) or of a folder. Give exactly one of spaceId and folderId. Returns at most ${settings.maxResults} lists per call.`,
      inputSchema: objectSchema({ spaceId: ID_SCHEMA("The space id."), folderId: ID_SCHEMA("The folder id.") }, []),
      annotations: read("List ClickUp lists"),
      async execute(input, context) {
        const tool = "clickup_list_lists";
        const hasSpace = own(input, "spaceId") !== undefined;
        const hasFolder = own(input, "folderId") !== undefined;
        if (hasSpace === hasFolder) throw invalid(tool, "give exactly one of spaceId and folderId");
        const path = hasSpace ? `/space/${enc(numericField(input, "spaceId", tool))}/list` : `/folder/${enc(numericField(input, "folderId", tool))}/list`;
        return collect(settings, tool, settings.maxResults, projectList,
          async () => listPage(tool, await call(tool, { method: "GET", path, params: [["archived", "false"]] }, context), "lists"));
      }
    },
    {
      name: "clickup_search_tasks",
      description: `Search the tasks of a ClickUp workspace by status, assignee and due date. Returns at most ${settings.maxResults} tasks per call.`,
      inputSchema: objectSchema({
        teamId: ID_SCHEMA("The workspace (team) id."),
        statuses: { type: "array", items: { type: "string" }, description: "Only tasks in these statuses, by name." },
        assignees: { type: "array", items: { type: "integer" }, description: "Only tasks assigned to these user ids." },
        dueDateGt: { type: "integer", minimum: 0, description: "Only tasks due after this Unix time in milliseconds." },
        page: { type: "integer", minimum: 0, description: "The first page to read, counting from 0. Default 0." },
        limit: limitSchema(settings)
      }, ["teamId"]),
      annotations: read("Search ClickUp tasks"),
      async execute(input, context) {
        const tool = "clickup_search_tasks";
        const team = numericField(input, "teamId", tool);
        const form: Form = [];
        for (const status of optionalList(input, "statuses", tool, (v) => (typeof v === "string" && v.length > 0 && v.length <= MAX_STATUS_CHARS ? v : undefined), "non-empty status names")) form.push(["statuses[]", status]);
        for (const id of optionalList(input, "assignees", tool, safeId, "user ids")) form.push(["assignees[]", String(id)]);
        const due = optionalMillis(input, "dueDateGt", tool);
        if (due !== undefined) form.push(["due_date_gt", String(due)]);
        const first = own(input, "page");
        if (first !== undefined && (typeof first !== "number" || !Number.isInteger(first) || first < 0 || first > MAX_START_PAGE)) {
          throw invalid(tool, `page must be an integer from 0 to ${MAX_START_PAGE}`);
        }
        const want = limitField(input, tool, settings);
        return collect<number>(settings, tool, want, projectTask, async (page = (first as number | undefined) ?? 0) => {
          const answer = await call(tool, { method: "GET", path: `/team/${enc(team)}/task`, params: [...form, ["page", String(page)]] }, context);
          const tasks = field(answer, "tasks");
          if (!Array.isArray(tasks)) throw new ClickUpToolError(`ClickUp ${tool} failed: the response is not a list.`, "invalid_response");
          const last = field(answer, "last_page");
          return { raw: tasks, next: last === true || tasks.length === 0 ? undefined : page + 1 };
        });
      }
    },
    {
      name: "clickup_get_task",
      description: "Retrieve one ClickUp task: name, description (shortened), status, priority, due date, assignees, list and link.",
      inputSchema: objectSchema(taskIdProperties(), ["taskId"]),
      annotations: read("Get ClickUp task"),
      async execute(input, context) {
        const tool = "clickup_get_task";
        const target = taskTarget(input, tool);
        return projectTaskDetail(await call(tool, { method: "GET", path: `/task/${enc(target.id)}`, params: target.params }, context));
      }
    },
    {
      name: "clickup_list_comments",
      description: `List the comments of a ClickUp task, newest first. Returns at most ${settings.maxResults} comments per call.`,
      inputSchema: objectSchema({ ...taskIdProperties(), limit: limitSchema(settings) }, ["taskId"]),
      annotations: read("List ClickUp task comments"),
      async execute(input, context) {
        const tool = "clickup_list_comments";
        const target = taskTarget(input, tool);
        const want = limitField(input, tool, settings);
        return collect<Cursor>(settings, tool, want, projectComment, async (cursor) => {
          const params: Form = [...target.params];
          if (cursor !== undefined) params.push(["start", cursor.start], ["start_id", cursor.startId]);
          const answer = await call(tool, { method: "GET", path: `/task/${enc(target.id)}/comment`, params }, context);
          const comments = field(answer, "comments");
          if (!Array.isArray(comments)) throw new ClickUpToolError(`ClickUp ${tool} failed: the response is not a list.`, "invalid_response");
          // A page shorter than ClickUp's page size is the last. A full page continues from its last comment.
          if (comments.length < COMMENT_PAGE_SIZE) return { raw: comments, next: undefined };
          const last: unknown = comments[comments.length - 1];
          const start = digitsField(last, "date", 20);
          const startId = idField(last, "id", MAX_NUMERIC_ID_DIGITS);
          if (start === undefined || startId === undefined) throw new ClickUpToolError(`ClickUp ${tool} failed: the next page is not usable.`, "invalid_response");
          return { raw: comments, next: { start, startId } };
        });
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "clickup_create_task",
      description: "Create a ClickUp task in a list. Needs approval.",
      inputSchema: objectSchema({
        listId: ID_SCHEMA("The list id."),
        name: { type: "string", description: "The task name." },
        description: { type: "string", description: "The task description." },
        assignees: { type: "array", items: { type: "integer" }, description: "User ids to assign." },
        due_date: { type: "integer", minimum: 0, description: "The due date as Unix time in milliseconds." },
        priority: { type: "integer", minimum: 1, maximum: 4, description: "1 urgent, 2 high, 3 normal, 4 low." }
      }, ["listId", "name"]),
      annotations: write("Create ClickUp task", "high"),
      async execute(input, context) {
        const tool = "clickup_create_task";
        const list = numericField(input, "listId", tool);
        const data: Record<string, JsonValue> = { name: requiredString(input, "name", tool, MAX_NAME_CHARS) };
        const description = optionalString(input, "description", tool, MAX_TEXT_CHARS);
        if (description !== undefined) data.description = description;
        const assignees = optionalList(input, "assignees", tool, safeId, "user ids");
        if (assignees.length > 0) data.assignees = assignees;
        const due = optionalMillis(input, "due_date", tool);
        if (due !== undefined) data.due_date = due;
        const priority = optionalPriority(input, tool);
        if (priority !== undefined) data.priority = priority;
        return projectTaskDetail(await call(tool, { method: "POST", path: `/list/${enc(list)}/task`, params: [], data }, context));
      }
    },
    {
      name: "clickup_update_task",
      description: "Change a ClickUp task's name, description, status, priority, due date or assignees. Needs approval.",
      inputSchema: objectSchema({
        ...taskIdProperties(),
        name: { type: "string", description: "The new name." },
        description: { type: "string", description: "The new description." },
        status: { type: "string", description: "The new status, by name." },
        priority: { type: "integer", minimum: 1, maximum: 4, description: "1 urgent, 2 high, 3 normal, 4 low." },
        due_date: { type: "integer", minimum: 0, description: "The new due date as Unix time in milliseconds." },
        addAssignees: { type: "array", items: { type: "integer" }, description: "User ids to add." },
        removeAssignees: { type: "array", items: { type: "integer" }, description: "User ids to remove." }
      }, ["taskId"]),
      annotations: write("Update ClickUp task", "high"),
      async execute(input, context) {
        const tool = "clickup_update_task";
        const target = taskTarget(input, tool);
        const data: Record<string, JsonValue> = {};
        if (own(input, "name") !== undefined) data.name = requiredString(input, "name", tool, MAX_NAME_CHARS);
        const description = optionalString(input, "description", tool, MAX_TEXT_CHARS);
        if (description !== undefined) data.description = description;
        if (own(input, "status") !== undefined) setOwn(data, "status", requiredString(input, "status", tool, MAX_STATUS_CHARS));
        const priority = optionalPriority(input, tool);
        if (priority !== undefined) data.priority = priority;
        const due = optionalMillis(input, "due_date", tool);
        if (due !== undefined) data.due_date = due;
        const add = optionalList(input, "addAssignees", tool, safeId, "user ids");
        const remove = optionalList(input, "removeAssignees", tool, safeId, "user ids");
        if (add.length > 0 || remove.length > 0) data.assignees = { add, rem: remove };
        if (Object.keys(data).length === 0) throw invalid(tool, "give at least one field to change");
        return projectTaskDetail(await call(tool, { method: "PUT", path: `/task/${enc(target.id)}`, params: target.params, data }, context));
      }
    },
    {
      name: "clickup_add_comment",
      description: "Add a comment to a ClickUp task, without notifying everyone. Needs approval.",
      inputSchema: objectSchema({ ...taskIdProperties(), commentText: { type: "string", description: "The comment." } }, ["taskId", "commentText"]),
      annotations: write("Add ClickUp comment", "high"),
      async execute(input, context) {
        const tool = "clickup_add_comment";
        const target = taskTarget(input, tool);
        const text = requiredString(input, "commentText", tool, MAX_TEXT_CHARS);
        const answer = await call(tool, { method: "POST", path: `/task/${enc(target.id)}/comment`, params: target.params, data: { comment_text: text, notify_all: false } }, context);
        const id = idField(answer, "id", MAX_NUMERIC_ID_DIGITS);
        if (id === undefined) throw new ClickUpToolError("ClickUp call failed: the response holds no comment.", "invalid_response");
        const date = digitsField(answer, "date", 20);
        return date === undefined ? { id } : { id, date };
      }
    }
  );
  if (own(options, "allowDelete") !== false) {
    tools.push({
      name: "clickup_delete_task",
      description: "Delete a ClickUp task permanently. Needs approval on every call.",
      inputSchema: objectSchema(taskIdProperties(), ["taskId"]),
      annotations: write("Delete ClickUp task", "critical"),
      async execute(input, context) {
        const tool = "clickup_delete_task";
        const target = taskTarget(input, tool);
        await call(tool, { method: "DELETE", path: `/task/${enc(target.id)}`, params: target.params, emptyOk: true }, context);
        return { deleted: true, id: target.id };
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

function printableAscii(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function boundedInteger(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key) ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createClickUpTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function optionalFlag(options: object, key: string): void {
  const value = own(options, key);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`createClickUpTools: ${key} must be true or false.`);
}

function parseOrigin(value: unknown): string {
  const fail = (): never => { throw new TypeError("createClickUpTools: baseUrl must be an https origin, or http on a loopback host, with no path, query or credentials."); };
  if (typeof value !== "string" || value.length > 200 || value.includes("?") || value.includes("#")) return fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail();
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return fail();
  if (url.username !== "" || url.password !== "" || url.pathname !== "/") return fail();
  return url.origin;
}

function readSettings(options: ClickUpToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createClickUpTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !printableAscii(token, MAX_TOKEN_CHARS))) {
    throw new TypeError("createClickUpTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createClickUpTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createClickUpTools: pass exactly one of token and getToken.");
  const tokenType = own(options, "tokenType") ?? "personal";
  if (tokenType !== "personal" && tokenType !== "oauth") throw new TypeError('createClickUpTools: tokenType must be "personal" or "oauth".');
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createClickUpTools: fetch must be a function.");
  const timeoutMs = own(options, "timeoutMs") ?? CLICKUP_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("createClickUpTools: timeoutMs must be a positive number.");
  optionalFlag(options, "readOnly");
  optionalFlag(options, "allowDelete");
  const baseUrl = own(options, "baseUrl");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    oauth: tokenType === "oauth",
    fetch: fetchOption as ClickUpFetch | undefined,
    origin: baseUrl === undefined ? DEFAULT_ORIGIN : parseOrigin(baseUrl),
    timeoutMs,
    maxResults: boundedInteger(options, "maxResults", DEFAULT_MAX_RESULTS, CLICKUP_MAX_RESULTS),
    maxPages: boundedInteger(options, "maxPages", DEFAULT_MAX_PAGES, MAX_MAX_PAGES)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas

const ID_SCHEMA = (description: string): JsonObject => ({ type: "string", description: `${description} Digits only, up to ${MAX_NUMERIC_ID_DIGITS}.` });

function taskIdProperties(): JsonObject {
  return {
    taskId: { type: "string", description: `The task id: letters and digits, up to ${MAX_TASK_ID_CHARS}. With customTaskIds, the custom id (letters, digits, - and _).` },
    customTaskIds: { type: "boolean", description: "True when taskId is a custom task id. Needs teamId." },
    teamId: ID_SCHEMA("The workspace (team) id; required with customTaskIds, otherwise ignored.")
  };
}

function limitSchema(settings: Settings): JsonObject {
  return {
    type: "integer",
    minimum: 1,
    description: `Items to return; more than ${settings.maxResults} is lowered to ${settings.maxResults}. Default ${Math.min(DEFAULT_LIMIT, settings.maxResults)}.`
  };
}

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only)

function invalid(tool: string, problem: string): ClickUpToolError {
  return new ClickUpToolError(`ClickUp ${tool} failed: ${problem}.`, "invalid_input");
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

function isDigits(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

/** Letters and digits, plus the characters in `extra`, 1 to `max` long. The length is checked first. */
function isToken(value: unknown, max: number, extra: string): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const alnum = (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    if (!alnum && !extra.includes(value.charAt(i))) return false;
  }
  return true;
}

function numericField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (!isDigits(value, MAX_NUMERIC_ID_DIGITS)) throw invalid(tool, `${key} must be a ClickUp id (1 to ${MAX_NUMERIC_ID_DIGITS} digits)`);
  return value;
}

interface TaskTarget {
  readonly id: string;
  readonly params: Form;
}

/** The task id and the query that makes ClickUp read it as a custom id, which needs the team id. */
function taskTarget(input: JsonObject, tool: string): TaskTarget {
  const custom = own(input, "customTaskIds");
  if (custom !== undefined && typeof custom !== "boolean") throw invalid(tool, "customTaskIds must be a boolean");
  const id = own(input, "taskId");
  if (custom !== true) {
    if (!isToken(id, MAX_TASK_ID_CHARS, "")) throw invalid(tool, `taskId must be letters and digits, 1 to ${MAX_TASK_ID_CHARS} long`);
    return { id, params: [] };
  }
  if (!isToken(id, MAX_CUSTOM_TASK_ID_CHARS, "-_")) throw invalid(tool, `taskId must be a custom task id of letters, digits, - and _, 1 to ${MAX_CUSTOM_TASK_ID_CHARS} long`);
  if (own(input, "teamId") === undefined) throw invalid(tool, "customTaskIds needs teamId");
  return { id, params: [["custom_task_ids", "true"], ["team_id", numericField(input, "teamId", tool)]] };
}

function requiredString(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a non-empty string of at most ${max} characters`);
  return value;
}

function optionalString(input: JsonObject, key: string, tool: string, max: number): string | undefined {
  return own(input, key) === undefined ? undefined : requiredString(input, key, tool, max);
}

function safeId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function optionalList<T>(input: JsonObject, key: string, tool: string, accept: (value: unknown) => T | undefined, what: string): T[] {
  const value = own(input, key);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) throw invalid(tool, `${key} must be a list of at most ${MAX_LIST_ITEMS} ${what}`);
  return value.map((item: unknown) => {
    const kept = accept(item);
    if (kept === undefined) throw invalid(tool, `${key} must hold only ${what}`);
    return kept;
  });
}

function optionalMillis(input: JsonObject, key: string, tool: string): number | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  const millis = safeId(value);
  if (millis === undefined) throw invalid(tool, `${key} must be a non-negative integer of Unix milliseconds`);
  return millis;
}

function optionalPriority(input: JsonObject, tool: string): number | undefined {
  const value = own(input, "priority");
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4) throw invalid(tool, "priority must be an integer from 1 to 4");
  return value;
}

function limitField(input: JsonObject, tool: string, settings: Settings): number {
  const limit = own(input, "limit");
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) throw invalid(tool, "limit must be a positive integer");
  return Math.min(limit ?? DEFAULT_LIMIT, settings.maxResults);
}

// ---------------------------------------------------------------------------------------------------------
// Paging

interface Cursor {
  readonly start: string;
  readonly startId: string;
}

/** A single-request list: ClickUp returns these whole, under `key`. */
function listPage(tool: string, answer: unknown, key: string): Page<never> {
  const items = field(answer, key);
  if (!Array.isArray(items)) throw new ClickUpToolError(`ClickUp ${tool} failed: the response is not a list.`, "invalid_response");
  return { raw: items, next: undefined };
}

/**
 * Fetch up to `want` projected items. `fetchPage` gets the vendor's cursor for the page (none for the first) and
 * returns the page with the next cursor. At most `maxPages` requests and {@link MAX_RESULT_BYTES} of result;
 * `truncated` is true when more items existed than were returned.
 */
async function collect<C>(
  settings: Settings,
  tool: string,
  want: number,
  project: Projector,
  fetchPage: (cursor?: C) => Promise<Page<C>>
): Promise<JsonObject> {
  const items: JsonObject[] = [];
  let truncated = false;
  let bytes = 0;
  let cursor: C | undefined;
  for (let pages = 1; ; pages += 1) {
    const page = await fetchPage(cursor);
    for (const raw of page.raw) {
      const item = project(raw);
      if (item === undefined) continue;
      const size = JSON.stringify(item).length;
      if (items.length >= want || bytes + size > MAX_RESULT_BYTES) {
        truncated = true;
        break;
      }
      items.push(item);
      bytes += size;
    }
    if (truncated) break;
    if (page.next === undefined) break;
    if (items.length >= want || pages >= settings.maxPages) {
      truncated = true;
      break;
    }
    cursor = page.next;
  }
  return { data: items, truncated };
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
      if (error instanceof ClickUpToolError) throw error;
      throw new ClickUpToolError(`ClickUp ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !printableAscii(token, MAX_TOKEN_CHARS)) {
    throw new ClickUpToolError(`ClickUp ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function encodeQuery(form: Form): string {
  return form.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

function retryDelayMs(header: string | null | undefined): number | undefined {
  if (!isDigits(header, 10)) return undefined;
  return Math.min(Number(header) * 1000, MAX_RETRY_AFTER_MS);
}

function statusCode(status: number): ClickUpToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

interface Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly retryAfter: string | null;
}

async function clickupRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const aborted = (): ClickUpToolError => new ClickUpToolError(`ClickUp ${tool} failed: the call was cancelled.`, "aborted");
  if (cancelled()) throw aborted();
  let payload: string | undefined;
  if (request.data !== undefined) {
    payload = JSON.stringify(request.data);
    if (Buffer.byteLength(payload) > MAX_BODY_BYTES) throw invalid(tool, "the request body is too large");
  }
  const query = encodeQuery(request.params);
  const url = `${settings.origin}${API_PATH}${request.path}${query === "" ? "" : `?${query}`}`;

  const attempt = async (): Promise<Answer> => {
    // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
    // even when the injected fetch ignores `signal`.
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
    const stopped = (): ClickUpToolError => cancelled()
      ? aborted()
      : new ClickUpToolError(`ClickUp ${tool} failed: no answer within ${settings.timeoutMs} ms.`, "timeout");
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
    // ClickUp documents a personal token as the bare Authorization value; an OAuth token takes Bearer.
    const headers: Record<string, string> = { Authorization: settings.oauth ? `Bearer ${token}` : token, Accept: "application/json" };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as ClickUpFetch | undefined);
    if (typeof fetchImpl !== "function") throw new ClickUpToolError(`ClickUp ${tool} failed: no fetch is available.`, "http_error");
    try {
      const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
        method: request.method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        signal
      })));
      const retryAfter = response.status === 429 ? safeHeader(response.headers, "retry-after") : null;
      const text = await settle(Promise.resolve().then(() => response.text()));
      return { status: response.status, ok: response.ok, text, retryAfter };
    } catch (error) {
      if (error instanceof ClickUpToolError) throw error;
      if (signal.aborted) throw stopped();
      throw new ClickUpToolError(`ClickUp ${tool} failed: the request did not complete.`, "http_error");
    }
  };

  let answer = await attempt();
  if (answer.status === 429 && request.method === "GET") {
    const delay = retryDelayMs(answer.retryAfter);
    if (delay !== undefined) {
      await sleep(delay, outer, aborted);
      answer = await attempt();
    }
  }
  return interpret(tool, answer, request.emptyOk === true);
}

function safeHeader(headers: { get(name: string): string | null } | undefined, name: string): string | null {
  try {
    return headers?.get(name) ?? null;
  } catch {
    return null;
  }
}

function sleep(ms: number, signal: AbortSignal | undefined, aborted: () => ClickUpToolError): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(aborted());
      return;
    }
    const onAbort = (): void => { clearTimeout(timer); reject(aborted()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** ClickUp's `ECODE`: letters, digits, `_` and `-`, at most 64. Anything else is dropped. */
function vendorCode(value: unknown): string | undefined {
  return isToken(value, MAX_CODE_CHARS, "_-") ? value : undefined;
}

function interpret(tool: string, answer: Answer, emptyOk: boolean): unknown {
  let body: unknown;
  if (answer.text.length <= MAX_RESPONSE_CHARS && answer.text !== "") {
    try {
      body = JSON.parse(answer.text);
    } catch {
      body = undefined;
    }
  }
  if (!answer.ok) {
    const clickupCode = vendorCode(field(body, "ECODE"));
    throw new ClickUpToolError(`ClickUp ${tool} failed: HTTP ${answer.status}${clickupCode === undefined ? "" : ` (${clickupCode})`}.`, statusCode(answer.status), answer.status, clickupCode);
  }
  if (emptyOk && answer.text.trim() === "") return {};
  if (answer.text.length > MAX_RESPONSE_CHARS || typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ClickUpToolError(`ClickUp ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only, bounded text.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function stringField(value: unknown, key: string, max = 1_000): string | undefined {
  const text = field(value, key);
  return typeof text === "string" && text.length <= max ? text : undefined;
}

/** An id ClickUp sends as a string or a number, as a string of at most `max` characters. */
function idField(value: unknown, key: string, max: number): string | undefined {
  const raw = field(value, key);
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 && String(raw).length <= max ? String(raw) : undefined;
  return typeof raw === "string" && isToken(raw, max, "-_") ? raw : undefined;
}

/** A timestamp or count ClickUp sends as digits in a string or as a number. */
function digitsField(value: unknown, key: string, max: number): string | undefined {
  const raw = field(value, key);
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : undefined;
  return isDigits(raw, max) ? raw : undefined;
}

function shorten(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

function nameOf(value: unknown): Record<string, JsonValue> | undefined {
  const id = idField(value, "id", MAX_CUSTOM_TASK_ID_CHARS);
  if (id === undefined) return undefined;
  const name = stringField(value, "name", MAX_NAME_CHARS);
  return name === undefined ? { id } : { id, name };
}

function projectNamed(value: unknown): JsonObject | undefined {
  return nameOf(value);
}

function projectSpace(value: unknown): JsonObject | undefined {
  const out = nameOf(value);
  if (out === undefined) return undefined;
  const isPrivate = field(value, "private");
  if (typeof isPrivate === "boolean") out.private = isPrivate;
  const archived = field(value, "archived");
  if (typeof archived === "boolean") out.archived = archived;
  return out;
}

function projectList(value: unknown): JsonObject | undefined {
  const out = nameOf(value);
  if (out === undefined) return undefined;
  const archived = field(value, "archived");
  if (typeof archived === "boolean") out.archived = archived;
  const count = digitsField(value, "task_count", 12);
  if (count !== undefined) out.taskCount = Number(count);
  return out;
}

function projectTaskBase(value: unknown): Record<string, JsonValue> | undefined {
  const out = nameOf(value);
  if (out === undefined) return undefined;
  const status = stringField(field(value, "status"), "status", MAX_STATUS_CHARS);
  if (status !== undefined) setOwn(out, "status", status);
  const due = digitsField(value, "due_date", 20);
  if (due !== undefined) out.dueDate = due;
  const priority = stringField(field(value, "priority"), "priority", 50);
  if (priority !== undefined) out.priority = priority;
  const assignees = field(value, "assignees");
  if (Array.isArray(assignees)) {
    out.assignees = assignees.slice(0, MAX_LIST_ITEMS).flatMap((person: unknown): JsonObject[] => {
      const id = idField(person, "id", MAX_NUMERIC_ID_DIGITS);
      if (id === undefined) return [];
      const username = stringField(person, "username", MAX_NAME_CHARS);
      return [username === undefined ? { id } : { id, username }];
    });
  }
  const link = stringField(value, "url", 500);
  if (link !== undefined) setOwn(out, "url", link);
  return out;
}

function projectTask(value: unknown): JsonObject | undefined {
  return projectTaskBase(value);
}

function projectTaskDetail(response: unknown): JsonObject {
  const out = projectTaskBase(response);
  if (out === undefined) throw new ClickUpToolError("ClickUp call failed: the response holds no task.", "invalid_response");
  const list = idField(field(response, "list"), "id", MAX_NUMERIC_ID_DIGITS);
  if (list !== undefined) out.listId = list;
  const description = stringField(response, "text_content", 1_000_000) ?? stringField(response, "description", 1_000_000);
  if (description !== undefined) {
    const short = shorten(description, MAX_DESCRIPTION_CHARS);
    out.description = short.text;
    if (short.truncated) out.descriptionTruncated = true;
  }
  return out;
}

function projectComment(value: unknown): JsonObject | undefined {
  const id = idField(value, "id", MAX_NUMERIC_ID_DIGITS);
  const text = stringField(value, "comment_text", 1_000_000);
  if (id === undefined || text === undefined) return undefined;
  const short = shorten(text, MAX_DESCRIPTION_CHARS);
  const out: Record<string, JsonValue> = { id, text: short.text };
  if (short.truncated) out.textTruncated = true;
  const date = digitsField(value, "date", 20);
  if (date !== undefined) out.date = date;
  const author = stringField(field(value, "user"), "username", MAX_NAME_CHARS);
  if (author !== undefined) out.author = author;
  return out;
}
