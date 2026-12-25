/**
 * Native Todoist connector: tools an agent uses to read projects, tasks, filtered task lists and comments and,
 * behind approval, to add, update, complete and delete tasks and to add comments.
 *
 * Every request goes to the unified Todoist API v1 (`https://api.todoist.com/api/v1`; the older REST v2 is
 * deprecated, so the base is pinned in {@link TODOIST_API_BASE_URL}) with the token in the `Authorization`
 * header only. The token never appears in a URL, a tool result, an error or a trace. Errors carry the HTTP
 * status and Todoist's machine error code, never its message, the query or the request body. Results are
 * compact projections of Todoist objects.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"` and the delete
 * tool `"critical"`, so the runtime asks the `approveTool` handler before each call and refuses the call
 * when there is none. The delete tool is present unless `allowDelete` is `false` or `readOnly` is `true`.
 *
 * Caps: a task's content is cut at 500 characters on input and output, a description at 16,384 characters
 * on input and 1,000 on output, a comment at 15,000 characters on input and 2,000 on output, a filter at 1,024
 * characters, a due string at 256, a task has at most 50 labels of at most 60 characters. A list result
 * holds whole records only, at most `maxResults` of them and at most {@link TODOIST_MAX_RESULT_BYTES} bytes of
 * JSON; when the cap or the page limit stops it with more records available, `truncated` is `true`.
 */

import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The Todoist API v1 root every request goes to. The base is fixed; no option changes it. */
export const TODOIST_API_BASE_URL = "https://api.todoist.com/api/v1";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const TODOIST_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it. */
export const TODOIST_MAX_RESULTS = 100;

/** The most bytes of JSON one list result holds. A list stops at whole records below it and marks `truncated`. */
export const TODOIST_MAX_RESULT_BYTES = 65_536;

const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES = 50;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_ID_LENGTH = 64;
const MAX_TOKEN_LENGTH = 4_096;
const MAX_CURSOR_LENGTH = 1_024;
const MAX_FILTER_LENGTH = 1_024;
const MAX_CONTENT_LENGTH = 500;
const MAX_DESCRIPTION_LENGTH = 16_384;
const MAX_COMMENT_LENGTH = 15_000;
const MAX_DUE_STRING_LENGTH = 256;
const MAX_LABELS = 50;
const MAX_LABEL_LENGTH = 60;
const OUT_DESCRIPTION_LENGTH = 1_000;
const OUT_COMMENT_LENGTH = 2_000;
// Room kept in a list result for the wrapper around its records.
const RESULT_WRAPPER_BYTES = 256;

/** The names of the tools {@link createTodoistTools} returns. */
export type TodoistToolName =
  | "todoist_list_projects"
  | "todoist_list_tasks"
  | "todoist_get_task"
  | "todoist_list_comments"
  | "todoist_add_task"
  | "todoist_update_task"
  | "todoist_complete_task"
  | "todoist_add_comment"
  | "todoist_delete_task";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Redirects are never followed: `redirect` is always `"manual"`.
 */
export type TodoistFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createTodoistTools}. Pass exactly one of `token` and `getToken`. */
export interface TodoistToolsOptions {
  /** A Todoist API token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: TodoistFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link TODOIST_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one list call returns, an integer from 1 to {@link TODOIST_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages one list call follows, an integer from 1 to 50. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Todoist. Default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete tool. Default `true`; `false` leaves it out. `readOnly` leaves it out too. */
  readonly allowDelete?: boolean;
}

/** Why a Todoist tool call failed. */
export type TodoistToolErrorCode =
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
 * A failed Todoist call. The message names the tool, the HTTP status and Todoist's machine error code; it
 * never holds the token, the query, the request body or Todoist's message.
 */
export class TodoistToolError extends Error {
  /** What failed. */
  readonly code: TodoistToolErrorCode;
  /** The HTTP status Todoist answered with, when it answered. */
  readonly status: number | undefined;
  /** Todoist's machine error code, such as `"32"`, when it sent one. */
  readonly todoistCode: string | undefined;

  constructor(message: string, code: TodoistToolErrorCode, status?: number, todoistCode?: string) {
    super(message);
    this.name = "TodoistToolError";
    this.code = code;
    this.status = status;
    this.todoistCode = todoistCode;
  }
}

const TODOIST_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "todoist",
  description: "A Todoist API token."
};

interface Request {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: TodoistFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

type Call = (name: string, request: Request, context: ToolExecutionContext) => Promise<unknown>;
type Projector = (value: unknown) => JsonObject;

/**
 * Create the Todoist tools: four read tools and, unless `readOnly` is set, four write tools and, unless
 * `allowDelete` is `false`, the delete tool, all of which need approval. Throws a `TypeError` when neither or
 * both of `token` and `getToken` are given, or an option is out of range. Options are read as own data
 * properties only.
 */
export function createTodoistTools(options: TodoistToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call: Call = (name, request, context) => todoistRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "todoist_list_projects",
      description: "List the Todoist projects the token can see.",
      inputSchema: objectSchema({}, []),
      annotations: readAnnotations("List Todoist projects"),
      execute: (_input, context) => listPages("todoist_list_projects", "/projects", [], projectProject, call, settings, context)
    },
    {
      name: "todoist_list_tasks",
      description: `List active Todoist tasks, in a project or matching a Todoist filter query such as "today | overdue". Give projectId or filter, not both. Returns at most ${settings.maxResults} tasks per call.`,
      inputSchema: objectSchema({
        projectId: { type: "string", description: "Only tasks of this project id." },
        filter: { type: "string", description: `A Todoist filter query, at most ${MAX_FILTER_LENGTH} characters.` }
      }, []),
      annotations: readAnnotations("List Todoist tasks"),
      async execute(input, context) {
        const projectId = own(input, "projectId");
        const filter = own(input, "filter");
        if (projectId !== undefined && filter !== undefined) throw invalid("todoist_list_tasks", "give projectId or filter, not both");
        if (filter !== undefined) {
          return listPages("todoist_list_tasks", "/tasks/filter", [["query", text(filter, "filter", MAX_FILTER_LENGTH, "todoist_list_tasks")]], projectTask, call, settings, context);
        }
        const query: Array<readonly [string, string]> = projectId === undefined ? [] : [["project_id", id(projectId, "projectId", "todoist_list_tasks")]];
        return listPages("todoist_list_tasks", "/tasks", query, projectTask, call, settings, context);
      }
    },
    {
      name: "todoist_get_task",
      description: "Retrieve one Todoist task by id.",
      inputSchema: objectSchema({ taskId: { type: "string", description: "The task id." } }, ["taskId"]),
      annotations: readAnnotations("Get Todoist task"),
      async execute(input, context) {
        const taskId = id(own(input, "taskId"), "taskId", "todoist_get_task");
        return projectTask(await call("todoist_get_task", { method: "GET", path: `/tasks/${encodeURIComponent(taskId)}`, query: [] }, context));
      }
    },
    {
      name: "todoist_list_comments",
      description: `List the comments of one Todoist task. Returns at most ${settings.maxResults} comments per call.`,
      inputSchema: objectSchema({ taskId: { type: "string", description: "The task id." } }, ["taskId"]),
      annotations: readAnnotations("List Todoist comments"),
      async execute(input, context) {
        const taskId = id(own(input, "taskId"), "taskId", "todoist_list_comments");
        return listPages("todoist_list_comments", "/comments", [["task_id", taskId]], projectComment, call, settings, context);
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "todoist_add_task",
      description: "Add a Todoist task. Needs approval.",
      inputSchema: objectSchema({
        content: { type: "string", description: `The task title, 1 to ${MAX_CONTENT_LENGTH} characters.` },
        description: { type: "string", description: "Longer notes for the task." },
        projectId: { type: "string", description: "The project id; omitted puts the task in the inbox." },
        dueString: { type: "string", description: 'A natural-language due date, such as "tomorrow at 9am".' },
        priority: { type: "integer", minimum: 1, maximum: 4, description: "1 is normal, 4 is urgent." },
        labels: { type: "array", items: { type: "string" }, description: "Label names." }
      }, ["content"]),
      annotations: writeAnnotations("Add Todoist task", "high"),
      async execute(input, context) {
        const body: Record<string, JsonValue> = { content: text(own(input, "content"), "content", MAX_CONTENT_LENGTH, "todoist_add_task") };
        taskFields(input, body, "todoist_add_task", false);
        const projectId = own(input, "projectId");
        if (projectId !== undefined) body.project_id = id(projectId, "projectId", "todoist_add_task");
        return projectTask(await call("todoist_add_task", { method: "POST", path: "/tasks", query: [], body }, context));
      }
    },
    {
      name: "todoist_update_task",
      description: "Change fields of a Todoist task: content, description, dueString, priority or labels. Needs approval.",
      inputSchema: objectSchema({
        taskId: { type: "string", description: "The task id." },
        fields: {
          type: "object",
          properties: {
            content: { type: "string" },
            description: { type: "string" },
            dueString: { type: "string" },
            priority: { type: "integer", minimum: 1, maximum: 4 },
            labels: { type: "array", items: { type: "string" } }
          },
          additionalProperties: false,
          description: "The fields to change; at least one."
        }
      }, ["taskId", "fields"]),
      annotations: writeAnnotations("Update Todoist task", "high"),
      async execute(input, context) {
        const taskId = id(own(input, "taskId"), "taskId", "todoist_update_task");
        const fields = own(input, "fields");
        if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw invalid("todoist_update_task", "fields must be an object");
        for (const key of Object.keys(fields)) {
          if (!UPDATE_FIELDS.includes(key)) throw invalid("todoist_update_task", `fields holds an unsupported key; allowed: ${UPDATE_FIELDS.join(", ")}`);
        }
        const body: Record<string, JsonValue> = {};
        const content = own(fields, "content");
        if (content !== undefined) body.content = text(content, "content", MAX_CONTENT_LENGTH, "todoist_update_task");
        taskFields(fields as JsonObject, body, "todoist_update_task", true);
        if (Object.keys(body).length === 0) throw invalid("todoist_update_task", "fields must change at least one field");
        return projectTask(await call("todoist_update_task", { method: "POST", path: `/tasks/${encodeURIComponent(taskId)}`, query: [], body }, context));
      }
    },
    {
      name: "todoist_complete_task",
      description: "Mark a Todoist task complete. Needs approval.",
      inputSchema: objectSchema({ taskId: { type: "string", description: "The task id." } }, ["taskId"]),
      annotations: writeAnnotations("Complete Todoist task", "high"),
      async execute(input, context) {
        const taskId = id(own(input, "taskId"), "taskId", "todoist_complete_task");
        await call("todoist_complete_task", { method: "POST", path: `/tasks/${encodeURIComponent(taskId)}/close`, query: [] }, context);
        return { taskId, completed: true };
      }
    },
    {
      name: "todoist_add_comment",
      description: "Add a comment to a Todoist task. Needs approval.",
      inputSchema: objectSchema({
        taskId: { type: "string", description: "The task id." },
        content: { type: "string", description: `The comment, 1 to ${MAX_COMMENT_LENGTH} characters.` }
      }, ["taskId", "content"]),
      annotations: writeAnnotations("Add Todoist comment", "high"),
      async execute(input, context) {
        const taskId = id(own(input, "taskId"), "taskId", "todoist_add_comment");
        const content = text(own(input, "content"), "content", MAX_COMMENT_LENGTH, "todoist_add_comment");
        return projectComment(await call("todoist_add_comment", { method: "POST", path: "/comments", query: [], body: { task_id: taskId, content } }, context));
      }
    }
  );
  if (own(options, "allowDelete") === false) return tools;
  tools.push({
    name: "todoist_delete_task",
    description: "Delete a Todoist task permanently. Needs approval.",
    inputSchema: objectSchema({ taskId: { type: "string", description: "The task id." } }, ["taskId"]),
    annotations: writeAnnotations("Delete Todoist task", "critical"),
    async execute(input, context) {
      const taskId = id(own(input, "taskId"), "taskId", "todoist_delete_task");
      await call("todoist_delete_task", { method: "DELETE", path: `/tasks/${encodeURIComponent(taskId)}`, query: [] }, context);
      return { taskId, deleted: true };
    }
  });
  return tools;
}

const UPDATE_FIELDS = ["content", "description", "dueString", "priority", "labels"];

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
  if (typeof value !== "boolean") throw new TypeError(`createTodoistTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createTodoistTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function readSettings(options: TodoistToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createTodoistTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isTokenText(token))) {
    throw new TypeError("createTodoistTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createTodoistTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createTodoistTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createTodoistTools: fetch must be a function.");
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as TodoistFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", TODOIST_DEFAULT_TIMEOUT_MS, MAX_TIMER_MS),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, TODOIST_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, MAX_PAGES)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["tasks"], auth: [TODOIST_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["tasks"], auth: [TODOIST_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own data properties only, every check bounded)

function invalid(tool: string, problem: string): TodoistToolError {
  return new TodoistToolError(`Todoist ${tool} failed: ${problem}.`, "invalid_input");
}

function isIdChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x2d;
}

/** An id that goes into a path or a query: 1 to 64 letters, digits, underscores or hyphens. The length is checked first. */
function id(value: unknown, key: string, tool: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw invalid(tool, `${key} must be a Todoist id of 1 to ${MAX_ID_LENGTH} letters, digits, underscores or hyphens`);
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isIdChar(value.charCodeAt(i))) throw invalid(tool, `${key} must be a Todoist id of 1 to ${MAX_ID_LENGTH} letters, digits, underscores or hyphens`);
  }
  return value;
}

function text(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

/** Add the optional description, dueString, priority and labels of `input` to `body`; content and projectId are the caller's. */
function taskFields(input: JsonObject, body: Record<string, JsonValue>, tool: string, allowEmptyText: boolean): void {
  const description = own(input, "description");
  if (description !== undefined) {
    if (typeof description !== "string" || description.length > MAX_DESCRIPTION_LENGTH || (!allowEmptyText && description.length === 0)) {
      throw invalid(tool, `description must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`);
    }
    body.description = description;
  }
  const dueString = own(input, "dueString");
  if (dueString !== undefined) body.due_string = text(dueString, "dueString", MAX_DUE_STRING_LENGTH, tool);
  const priority = own(input, "priority");
  if (priority !== undefined) {
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1 || priority > 4) throw invalid(tool, "priority must be an integer from 1 to 4");
    body.priority = priority;
  }
  const labels = own(input, "labels");
  if (labels !== undefined) {
    if (!Array.isArray(labels) || labels.length > MAX_LABELS) throw invalid(tool, `labels must be an array of at most ${MAX_LABELS} names`);
    const names: string[] = [];
    for (const label of labels as unknown[]) {
      if (typeof label !== "string" || label.length === 0 || label.length > MAX_LABEL_LENGTH) throw invalid(tool, `each label must be a string of 1 to ${MAX_LABEL_LENGTH} characters`);
      names.push(label);
    }
    body.labels = names;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Paging

function isLinkLike(value: string): boolean {
  return value.startsWith("//") || value.startsWith("\\") || value.includes("://");
}

/** The cursor to send for Todoist's `next_cursor`, or a failure when it is unusable or points off the API's origin. */
function nextCursor(raw: string, tool: string): string {
  let cursor = raw;
  if (raw.length > MAX_CURSOR_LENGTH) throw new TodoistToolError(`Todoist ${tool} failed: the next page cursor is too long.`, "invalid_response");
  if (isLinkLike(raw)) {
    let link: URL;
    try {
      link = new URL(raw, TODOIST_API_BASE_URL);
    } catch {
      throw new TodoistToolError(`Todoist ${tool} failed: the next page link is not valid.`, "invalid_response");
    }
    if (link.origin !== new URL(TODOIST_API_BASE_URL).origin) {
      throw new TodoistToolError(`Todoist ${tool} failed: the next page link is on another origin.`, "invalid_response");
    }
    const inner = link.searchParams.get("cursor");
    if (inner === null || inner.length > MAX_CURSOR_LENGTH || isLinkLike(inner)) {
      throw new TodoistToolError(`Todoist ${tool} failed: the next page link has no cursor.`, "invalid_response");
    }
    cursor = inner;
  }
  if (cursor.length === 0 || !isTokenText(cursor)) throw new TodoistToolError(`Todoist ${tool} failed: the next page cursor is not valid.`, "invalid_response");
  return cursor;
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
  let cursor: string | undefined;
  for (let page = 1; ; page += 1) {
    const params: Array<readonly [string, string]> = [...query, ["limit", String(settings.maxResults)]];
    if (cursor !== undefined) params.push(["cursor", cursor]);
    const response = await call(tool, { method: "GET", path, query: params }, context);
    const records = field(response, "results");
    if (!Array.isArray(records)) throw new TodoistToolError(`Todoist ${tool} failed: the response is not a list.`, "invalid_response");
    for (const record of records as unknown[]) {
      const projected = project(record);
      const size = byteLength(projected) + 1;
      if (results.length >= settings.maxResults || used + size > TODOIST_MAX_RESULT_BYTES) {
        truncated = true;
        break;
      }
      results.push(projected);
      used += size;
    }
    if (truncated) break;
    const next = field(response, "next_cursor");
    if (typeof next !== "string" || next === "") break;
    const following = nextCursor(next, tool);
    if (page >= settings.maxPages || results.length >= settings.maxResults) {
      truncated = true;
      break;
    }
    cursor = following;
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
      if (error instanceof TodoistToolError) throw error;
      throw new TodoistToolError(`Todoist ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isTokenText(token)) {
    throw new TodoistToolError(`Todoist ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): TodoistToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

/** Todoist's machine error code: its numeric `error_code`, or a short lowercase code, else nothing. */
function vendorCode(body: unknown): string | undefined {
  const raw = field(body, "error_code");
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 999_999) return String(raw);
  if (typeof raw === "string" && raw.length >= 1 && raw.length <= 64) {
    for (let i = 0; i < raw.length; i += 1) {
      const code = raw.charCodeAt(i);
      if (!((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x5f)) return undefined;
    }
    return raw;
  }
  return undefined;
}

async function todoistRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = context === undefined || context === null ? undefined : (own(context, "signal") as AbortSignal | undefined);
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: TodoistToolErrorCode, status?: number, todoistCode?: string): TodoistToolError =>
    new TodoistToolError(`Todoist ${tool} failed: ${problem}`, code, status, todoistCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): TodoistToolError => cancelled()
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
  const url = `${TODOIST_API_BASE_URL}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as TodoistFetch | undefined);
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
    if (error instanceof TodoistToolError) throw error;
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
    const todoistCode = vendorCode(parsed);
    throw fail(`HTTP ${status}${todoistCode === undefined ? "" : ` (${todoistCode})`}.`, statusCode(status), status, todoistCode);
  }
  // A close or delete answers 204 with no body; every other call answers a JSON object.
  if (raw === "" && (request.method === "DELETE" || request.path.endsWith("/close"))) return {};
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

function projectTask(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_ID_LENGTH);
  put(out, "content", field(value, "content"), MAX_CONTENT_LENGTH);
  put(out, "description", field(value, "description"), OUT_DESCRIPTION_LENGTH);
  put(out, "projectId", field(value, "project_id"), MAX_ID_LENGTH);
  put(out, "priority", field(value, "priority"));
  put(out, "checked", field(value, "checked"));
  // Todoist API v1 task objects carry no url, so the link is built from the id when the id is path-safe.
  const taskId = field(value, "id");
  if (typeof taskId === "string" && taskId.length > 0 && taskId.length <= MAX_ID_LENGTH && [...taskId].every((char) => isIdChar(char.charCodeAt(0)))) put(out, "url", `https://app.todoist.com/app/task/${encodeURIComponent(taskId)}`);
  const labels = field(value, "labels");
  if (Array.isArray(labels)) {
    out.labels = (labels as unknown[]).filter((label): label is string => typeof label === "string").slice(0, MAX_LABELS).map((label) => clip(label, MAX_LABEL_LENGTH));
  }
  const due = field(value, "due");
  if (typeof due === "object" && due !== null) {
    const projected: Record<string, JsonValue> = {};
    put(projected, "date", field(due, "date"), 64);
    put(projected, "string", field(due, "string"), MAX_DUE_STRING_LENGTH);
    out.due = projected;
  }
  return out;
}

function projectProject(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_ID_LENGTH);
  put(out, "name", field(value, "name"), MAX_CONTENT_LENGTH);
  put(out, "color", field(value, "color"), 64);
  put(out, "isFavorite", field(value, "is_favorite"));
  return out;
}

function projectComment(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  put(out, "id", field(value, "id"), MAX_ID_LENGTH);
  // API v1 names the task of a comment `item_id`; `task_id` is read only when `item_id` is absent.
  put(out, "taskId", field(value, "item_id") ?? field(value, "task_id"), MAX_ID_LENGTH);
  put(out, "content", field(value, "content"), OUT_COMMENT_LENGTH);
  put(out, "postedAt", field(value, "posted_at"), 64);
  return out;
}
import { textStart } from "../society-text-cut.js";
