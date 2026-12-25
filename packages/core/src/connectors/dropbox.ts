/**
 * Native Dropbox connector: tools an agent uses to search files, list a folder, read a file's metadata and download a
 * text file, and, behind approval, to upload text, create folders, move and copy files and (unless `allowDelete` is false)
 * delete them.
 *
 * Requests go to the Dropbox HTTP API v2 (https://www.dropbox.com/developers/documentation/http/documentation): RPC calls
 * to `https://api.dropboxapi.com/2` with a JSON body, and the download and upload calls to
 * `https://content.dropboxapi.com/2` with their arguments in the `Dropbox-API-Arg` header, as JSON with every character
 * above 0x7E escaped as `\uXXXX`, the form the docs require for a header. The OAuth access token goes only in the
 * `Authorization` header, as `Bearer <token>`. The module does no OAuth; the caller supplies the token, or a `getToken`
 * function that returns a fresh one for each request. The token does not appear in a tool result, an error or a trace, and an
 * error carries the HTTP status and the tags of Dropbox's `error_summary`, not its message or the response body.
 *
 * A list follows only the `cursor` Dropbox returns, sent to the matching `continue` endpoint, up to `maxPages` and
 * `maxResults`. A path starts with `/` and has no empty, `.` or `..` segment, or is an `id:` (or, for reads, `rev:`) form.
 * Read tools are `readOnly` and low risk. Write tools are `destructive` with risk `"high"` (a delete `"critical"`), so the
 * runtime asks the `approveTool` handler before each call and refuses the call when there is none. A write is not
 * retried; a read that gets a 429 waits for `Retry-After`, at most 30 s, and retries once.
 */

import { ownField, regExpTest, setOwn } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The origin of Dropbox's RPC endpoints, unless `baseUrl` overrides it. */
export const DROPBOX_API_BASE_URL = "https://api.dropboxapi.com";

/** The origin of Dropbox's content (download and upload) endpoints, unless `baseUrl` overrides it. */
export const DROPBOX_CONTENT_BASE_URL = "https://content.dropboxapi.com";

/** Milliseconds one request may take before it is aborted, unless `timeoutMs` overrides it. */
export const DROPBOX_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns: `maxResults` can only lower it from this. */
export const DROPBOX_MAX_RESULTS = 1000;

/** Records a list call returns when `maxResults` is not set. */
export const DROPBOX_DEFAULT_MAX_RESULTS = 100;

/** The most bytes of a file `dropbox_download_text` reads; a longer file is cut there and marked truncated. */
export const DROPBOX_MAX_DOWNLOAD_BYTES = 200_000;

/** The most bytes of UTF-8 text `dropbox_upload_text` sends. Dropbox's own upload limit is 150 MB. */
export const DROPBOX_MAX_UPLOAD_BYTES = 1_000_000;

/** The names of the tools {@link createDropboxTools} returns. */
export type DropboxToolName =
  | "dropbox_search"
  | "dropbox_list_folder"
  | "dropbox_get_metadata"
  | "dropbox_download_text"
  | "dropbox_upload_text"
  | "dropbox_create_folder"
  | "dropbox_move"
  | "dropbox_copy"
  | "dropbox_delete";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that records each
 * request. `headers` is read for `Retry-After` and `Dropbox-API-Result`; `arrayBuffer` reads a downloaded file's bytes, and
 * without it the file is read with `text()`.
 */
export type DropboxFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

/** Options for {@link createDropboxTools}. Pass exactly one of `token` and `getToken`. */
export interface DropboxToolsOptions {
  /** A Dropbox OAuth access token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /** Returns the token for each request. A rejection fails the call with code `credential_unavailable`, without its message. */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: DropboxFetch;
  /**
   * One origin for both the RPC and the content endpoints: https, or http on a loopback host; no path, query or
   * credentials. For tests only. Default: {@link DROPBOX_API_BASE_URL} and {@link DROPBOX_CONTENT_BASE_URL}.
   */
  readonly baseUrl?: string;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link DROPBOX_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one list call returns, 1 to {@link DROPBOX_MAX_RESULTS}. Default {@link DROPBOX_DEFAULT_MAX_RESULTS}. */
  readonly maxResults?: number;
  /** The most pages one list call follows, 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Default `false`. Anything but `true`, `false` or undefined throws a `TypeError`. */
  readonly readOnly?: boolean;
  /** Return `dropbox_delete`. Default `true`; set `false` to leave it out. Ignored with `readOnly`. Anything but `true`, `false` or undefined throws a `TypeError`. */
  readonly allowDelete?: boolean;
}

/** Why a Dropbox call failed. */
export type DropboxToolErrorCode =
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
 * A failed Dropbox call. The message names the tool, the HTTP status and the tags of Dropbox's `error_summary`; it does
 * not hold the token, a path, the request body or the response body. A 409 whose tags include `not_found` has code
 * `not_found`; any other 409 has code `conflict`. A write is not retried, and one whose outcome is unknown (a timeout or a
 * dropped connection) may have been applied: read the metadata before repeating it.
 */
export class DropboxToolError extends Error {
  /** What failed. */
  readonly code: DropboxToolErrorCode;
  /** The HTTP status Dropbox answered with. */
  readonly status: number | undefined;
  /** The leading tags of Dropbox's `error_summary`, such as `path/not_found`, when it sent any. */
  readonly dropboxCode: string | undefined;

  constructor(message: string, code: DropboxToolErrorCode, status?: number, dropboxCode?: string) {
    super(message);
    this.name = "DropboxToolError";
    this.code = code;
    this.status = status;
    this.dropboxCode = dropboxCode;
  }
}

const AUTH: ToolAuthRequirement = { type: "http", scheme: "bearer", name: "dropbox", description: "A Dropbox OAuth access token." };

const MAX_PAGES_LIMIT = 100;
const DEFAULT_MAX_PAGES = 10;
const MAX_SEARCH_PAGE = 1000;
const MAX_LIST_PAGE = 2000;
const MAX_QUERY = 1000;
const MAX_PATH = 1024;
const MAX_CURSOR = 4096;
const MAX_RESULT_CHARS = 200_000;
const MAX_RETRY_WAIT_MS = 30_000;
// The largest delay a timer takes; AbortSignal.timeout throws a RangeError above it.
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_RESULT_HEADER = 65_536;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const CURSOR_PATTERN = /^[\x21-\x7e]+$/;
const ID_PATH_PATTERN = /^id:[A-Za-z0-9_-]{1,64}$/;
const REV_PATH_PATTERN = /^rev:[0-9a-f]{9,64}$/;
const TAG_PATTERN = /^[a-z0-9_]{1,64}$/;
const SECONDS_PATTERN = /^\d{1,6}$/;
const UPLOAD_MODES = ["add", "overwrite"] as const;

/** Which path forms a field takes: a `/` path only, also `id:`, or also `id:` and `rev:`. */
type PathForms = "path" | "path-or-id" | "any";

interface Request {
  readonly host: "api" | "content";
  readonly endpoint: string;
  /** A read: a 429 is retried once. */
  readonly read: boolean;
  readonly json?: JsonObject;
  readonly arg?: JsonObject;
  readonly upload?: string;
  readonly range?: string;
}

interface Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly bytes: Uint8Array;
  readonly retryAfter: string | null;
  readonly result: string | null;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: DropboxFetch | undefined;
  readonly apiOrigin: string;
  readonly contentOrigin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

/**
 * Create the Dropbox tools: four read tools and, unless `readOnly` is set, four write tools that need approval
 * (`dropbox_upload_text`, `dropbox_create_folder`, `dropbox_move`, `dropbox_copy`) and, unless `allowDelete` is false,
 * `dropbox_delete`. Throws a `TypeError` when neither or both of `token` and `getToken` are given, or an option is out of
 * range, or `readOnly` or `allowDelete` is not a boolean. Options are read as own properties only.
 */
export function createDropboxTools(options: DropboxToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const rpc = (tool: string, endpoint: string, json: JsonObject, read: boolean, context: ToolExecutionContext) =>
    dropboxJson(settings, tool, { host: "api", endpoint, read, json }, context);
  const pathSchema = (description: string): JsonObject => ({ type: "string", description });
  const tools: ToolDefinition[] = [
    {
      name: "dropbox_search",
      description: `Search file and folder names and contents (query at most ${MAX_QUERY} characters), optionally under one folder. Returns at most ${settings.maxResults} matches.`,
      inputSchema: objectSchema({
        query: { type: "string", description: `What to search for, 1 to ${MAX_QUERY} characters.` },
        path: pathSchema("Search only under this folder: a path such as /Notes, / for the root, or an id:."),
        maxResults: { type: "integer", minimum: 1, description: `Matches to return; more than ${settings.maxResults} is lowered to it.` }
      }, ["query"]),
      annotations: readAnnotations("Search Dropbox"),
      async execute(input, context) {
        const tool = "dropbox_search";
        const query = text(own(input, "query"), "query", MAX_QUERY, tool);
        const limit = resultLimit(own(input, "maxResults"), "maxResults", settings, tool);
        const folder = own(input, "path");
        const page = await collect(settings, tool, limit, context,
          (remaining) => ({
            endpoint: "/2/files/search_v2",
            json: { query, options: { ...(folder === undefined || folder === "/" ? {} : { path: dropboxPath(folder, "path", "path-or-id", tool) }), max_results: Math.min(MAX_SEARCH_PAGE, remaining), file_status: "active" } }
          }),
          "/2/files/search/continue_v2", "matches", (match) => {
            const metadata = field(match, "metadata");
            return field(metadata, ".tag") === "metadata" ? projectMetadata(field(metadata, "metadata")) : undefined;
          });
        return { matches: page.items, truncated: page.truncated };
      }
    },
    {
      name: "dropbox_list_folder",
      description: `List a folder's files and folders; / is the root. Returns at most ${settings.maxResults} entries.`,
      inputSchema: objectSchema({
        path: pathSchema("The folder, such as /Notes, or / for the root."),
        recursive: { type: "boolean", description: "Also list everything under its subfolders. Default false." }
      }, ["path"]),
      annotations: readAnnotations("List Dropbox folder"),
      async execute(input, context) {
        const tool = "dropbox_list_folder";
        const raw = own(input, "path");
        const path = raw === "/" ? "" : dropboxPath(raw, "path", "path-or-id", tool);
        const recursive = own(input, "recursive");
        if (recursive !== undefined && typeof recursive !== "boolean") throw invalid(tool, "recursive must be true or false");
        const page = await collect(settings, tool, settings.maxResults, context,
          (remaining) => ({ endpoint: "/2/files/list_folder", json: { path, recursive: recursive === true, include_deleted: false, limit: Math.min(MAX_LIST_PAGE, remaining) } }),
          "/2/files/list_folder/continue", "entries", (entry) => projectMetadata(entry));
        return { entries: page.items, truncated: page.truncated };
      }
    },
    {
      name: "dropbox_get_metadata",
      description: "Read one file's or folder's metadata: name, path, id, size, modification times and revision.",
      inputSchema: objectSchema({ path: pathSchema("The file or folder: a path such as /Notes/Plan.md, an id: or a rev:.") }, ["path"]),
      annotations: readAnnotations("Get Dropbox metadata"),
      async execute(input, context) {
        const tool = "dropbox_get_metadata";
        const path = dropboxPath(own(input, "path"), "path", "any", tool);
        return projectMetadata(await rpc(tool, "/2/files/get_metadata", { path }, true, context));
      }
    },
    {
      name: "dropbox_download_text",
      description: `Download a text file as UTF-8 text, cut at ${DROPBOX_MAX_DOWNLOAD_BYTES} bytes. A binary file returns its metadata only.`,
      inputSchema: objectSchema({ path: pathSchema("The file: a path such as /Notes/Plan.md, an id: or a rev:.") }, ["path"]),
      annotations: readAnnotations("Download Dropbox text file"),
      async execute(input, context) {
        const tool = "dropbox_download_text";
        const path = dropboxPath(own(input, "path"), "path", "any", tool);
        const answer = await dropboxRequest(settings, tool, {
          host: "content", endpoint: "/2/files/download", read: true, arg: { path }, range: `bytes=0-${DROPBOX_MAX_DOWNLOAD_BYTES}`
        }, context);
        const metadata = resultMetadata(answer.result);
        // An empty file has no byte the range can start at.
        if (answer.status === 416) return { text: "", truncated: false, ...(metadata === undefined ? {} : { metadata }) };
        const truncated = answer.bytes.length > DROPBOX_MAX_DOWNLOAD_BYTES;
        const decoded = decodeText(truncated ? answer.bytes.subarray(0, DROPBOX_MAX_DOWNLOAD_BYTES) : answer.bytes, truncated);
        if (decoded === undefined) return { binary: true, ...(metadata === undefined ? {} : { metadata }) };
        return { text: decoded, truncated, ...(metadata === undefined ? {} : { metadata }) };
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "dropbox_upload_text",
      description: `Upload UTF-8 text (at most ${DROPBOX_MAX_UPLOAD_BYTES} bytes) as a file. mode add keeps an existing file and fails; overwrite replaces it. Needs approval.`,
      inputSchema: objectSchema({
        path: pathSchema("The file to write, such as /Notes/Plan.md."),
        text: { type: "string", description: `The file's content, at most ${DROPBOX_MAX_UPLOAD_BYTES} bytes as UTF-8.` },
        mode: { type: "string", enum: [...UPLOAD_MODES], description: "add: fail when the file exists. overwrite: replace it. No default." }
      }, ["path", "text", "mode"]),
      annotations: writeAnnotations("Upload Dropbox text file", "high"),
      async execute(input, context) {
        const tool = "dropbox_upload_text";
        const path = dropboxPath(own(input, "path"), "path", "path", tool);
        const content = own(input, "text");
        if (typeof content !== "string" || new TextEncoder().encode(content).length > DROPBOX_MAX_UPLOAD_BYTES) {
          throw invalid(tool, `text must be a string of at most ${DROPBOX_MAX_UPLOAD_BYTES} bytes`);
        }
        const mode = own(input, "mode");
        if (typeof mode !== "string" || !UPLOAD_MODES.includes(mode as typeof UPLOAD_MODES[number])) throw invalid(tool, "mode must be add or overwrite");
        const answer = await dropboxRequest(settings, tool, {
          host: "content", endpoint: "/2/files/upload", read: false, arg: { path, mode, autorename: false, mute: false }, upload: content
        }, context);
        return projectMetadata(parseObject(answer, tool));
      }
    },
    {
      name: "dropbox_create_folder",
      description: "Create a folder. Fails when something already exists at the path. Needs approval.",
      inputSchema: objectSchema({ path: pathSchema("The folder to create, such as /Notes/Archive.") }, ["path"]),
      annotations: writeAnnotations("Create Dropbox folder", "high"),
      async execute(input, context) {
        const tool = "dropbox_create_folder";
        const path = dropboxPath(own(input, "path"), "path", "path", tool);
        return projectMetadata(field(await rpc(tool, "/2/files/create_folder_v2", { path, autorename: false }, false, context), "metadata"));
      }
    },
    relocateTool("dropbox_move", "Move or rename a file or folder. Fails when the destination exists. Needs approval.", "/2/files/move_v2", rpc),
    relocateTool("dropbox_copy", "Copy a file or folder. Fails when the destination exists. Needs approval.", "/2/files/copy_v2", rpc)
  );
  if (settings.allowDelete) {
    tools.push({
      name: "dropbox_delete",
      description: "Delete a file or a folder with everything in it. Dropbox keeps deleted files restorable for a period that depends on the plan. Needs approval.",
      inputSchema: objectSchema({ path: pathSchema("The file or folder: a path such as /Notes/Plan.md, or an id:.") }, ["path"]),
      annotations: writeAnnotations("Delete Dropbox file or folder", "critical"),
      async execute(input, context) {
        const tool = "dropbox_delete";
        const path = dropboxPath(own(input, "path"), "path", "path-or-id", tool);
        return { deleted: true, metadata: projectMetadata(field(await rpc(tool, "/2/files/delete_v2", { path }, false, context), "metadata")) };
      }
    });
  }
  return tools;
}

type Rpc = (tool: string, endpoint: string, json: JsonObject, read: boolean, context: ToolExecutionContext) => Promise<unknown>;

function relocateTool(name: DropboxToolName, description: string, endpoint: string, rpc: Rpc): ToolDefinition {
  return {
    name,
    description,
    inputSchema: objectSchema({
      fromPath: { type: "string", description: "The file or folder: a path such as /Notes/Plan.md, or an id:." },
      toPath: { type: "string", description: "The new path, such as /Notes/Archive/Plan.md." }
    }, ["fromPath", "toPath"]),
    annotations: writeAnnotations(name === "dropbox_move" ? "Move Dropbox file or folder" : "Copy Dropbox file or folder", "high"),
    async execute(input, context) {
      const from = dropboxPath(own(input, "fromPath"), "fromPath", "path-or-id", name);
      const to = dropboxPath(own(input, "toPath"), "toPath", "path", name);
      return projectMetadata(field(await rpc(name, endpoint, { from_path: from, to_path: to, autorename: false }, false, context), "metadata"));
    }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A field the caller's object holds itself; inherited fields, even from an `Object.create` base, read as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function readSettings(options: DropboxToolsOptions): Settings {
  const who = "createDropboxTools";
  if (typeof options !== "object" || options === null) throw new TypeError(`${who}: options are required.`);
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token))) {
    throw new TypeError(`${who}: token must be a non-empty string of printable ASCII without spaces.`);
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError(`${who}: getToken must be a function.`);
  if ((token === undefined) === (getToken === undefined)) throw new TypeError(`${who}: pass exactly one of token and getToken.`);
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError(`${who}: fetch must be a function.`);
  const timeoutMs = own(options, "timeoutMs") ?? DROPBOX_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`${who}: timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  const maxResults = own(options, "maxResults") ?? DROPBOX_DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > DROPBOX_MAX_RESULTS) {
    throw new TypeError(`${who}: maxResults must be an integer from 1 to ${DROPBOX_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    throw new TypeError(`${who}: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}.`);
  }
  const readOnlyOption = own(options, "readOnly");
  const readOnly = readOnlyOption === undefined ? false : readOnlyOption;
  if (typeof readOnly !== "boolean") throw new TypeError(`${who}: readOnly must be true or false.`);
  const allowDeleteOption = own(options, "allowDelete");
  const allowDelete = allowDeleteOption === undefined ? true : allowDeleteOption;
  if (typeof allowDelete !== "boolean") throw new TypeError(`${who}: allowDelete must be true or false.`);
  const baseUrl = own(options, "baseUrl");
  const origin = baseUrl === undefined ? undefined : readOrigin(baseUrl);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as DropboxFetch | undefined,
    apiOrigin: origin ?? DROPBOX_API_BASE_URL,
    contentOrigin: origin ?? DROPBOX_CONTENT_BASE_URL,
    timeoutMs,
    maxResults,
    maxPages,
    readOnly,
    allowDelete
  };
}

function readOrigin(value: unknown): string {
  const problem = new TypeError("createDropboxTools: baseUrl must be an https origin, or http on a loopback host, with no path, query or credentials.");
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

// ---------------------------------------------------------------------------------------------------------
// Tool helpers

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["file-content"], auth: [AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["file-content"], auth: [AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every value is checked before any request)

function invalid(tool: string, problem: string): DropboxToolError {
  return new DropboxToolError(`Dropbox ${tool} failed: ${problem}.`, "invalid_input");
}

function text(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

function resultLimit(value: unknown, key: string, settings: Settings, tool: string): number {
  if (value === undefined) return settings.maxResults;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw invalid(tool, `${key} must be a positive integer`);
  return Math.min(value, settings.maxResults);
}

/**
 * A Dropbox path: `/` followed by segments that are not empty, `.` or `..` and hold no control character, at most 1024
 * characters; or, where `forms` allows it, an `id:` or a `rev:`.
 */
function dropboxPath(value: unknown, key: string, forms: PathForms, tool: string): string {
  const problem = invalid(tool, forms === "path"
    ? `${key} must be a path that starts with / and has no empty, . or .. segment`
    : `${key} must be a path that starts with / and has no empty, . or .. segment, or an id:${forms === "any" ? " or rev:" : ""} form`);
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_PATH) throw problem;
  if (forms !== "path" && value.startsWith("id:")) {
    if (!regExpTest(ID_PATH_PATTERN, value)) throw problem;
    return value;
  }
  if (forms === "any" && value.startsWith("rev:")) {
    if (!regExpTest(REV_PATH_PATTERN, value)) throw problem;
    return value;
  }
  if (!value.startsWith("/") || value.length < 2) throw problem;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) throw problem;
  }
  for (const segment of value.slice(1).split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw problem;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// Paging

async function collect(
  settings: Settings, tool: string, limit: number, context: ToolExecutionContext,
  first: (remaining: number) => { endpoint: string; json: JsonObject }, continueEndpoint: string, key: string,
  project: (raw: unknown) => JsonObject | undefined
): Promise<{ items: JsonObject[]; truncated: boolean }> {
  const items: JsonObject[] = [];
  let request = first(limit);
  let chars = 0;
  for (let pages = 0; ; pages++) {
    if (pages >= settings.maxPages) return { items, truncated: true };
    const body = await dropboxJson(settings, tool, { host: "api", endpoint: request.endpoint, read: true, json: request.json }, context);
    const list = field(body, key);
    if (!Array.isArray(list)) throw new DropboxToolError(`Dropbox ${tool} failed: the response is not a list.`, "invalid_response");
    const cursor = field(body, "has_more") === true ? nextCursor(field(body, "cursor"), tool) : undefined;
    for (const raw of list) {
      const item = project(raw);
      if (item === undefined) continue;
      const size = JSON.stringify(item).length;
      if (items.length >= limit || chars + size > MAX_RESULT_CHARS) return { items, truncated: true };
      chars += size;
      items.push(item);
    }
    if (cursor === undefined) return { items, truncated: false };
    if (items.length >= limit) return { items, truncated: true };
    request = { endpoint: continueEndpoint, json: { cursor } };
  }
}

/** The cursor of a page with more after it: an opaque string of printable ASCII, sent back only to the `continue` endpoint. */
function nextCursor(value: unknown, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_CURSOR || !regExpTest(CURSOR_PATTERN, value)) {
    throw new DropboxToolError(`Dropbox ${tool} failed: the response holds an unusable cursor.`, "invalid_response");
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// Text

/**
 * The bytes as UTF-8 text, or `undefined` for a binary file: one with a NUL byte or a byte sequence that is not UTF-8.
 * When the bytes were cut, up to three trailing bytes of a character the cut split are dropped.
 */
function decodeText(bytes: Uint8Array, cut: boolean): string | undefined {
  if (bytes.includes(0)) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  for (let drop = 0; drop <= (cut ? 3 : 0) && drop <= bytes.length; drop++) {
    try {
      return decoder.decode(bytes.subarray(0, bytes.length - drop));
    } catch {
      // Try again without one more trailing byte.
    }
  }
  return undefined;
}

/** The `Dropbox-API-Arg` header: JSON with every character above 0x7E escaped as `\uXXXX`, so the header is plain ASCII. */
function apiArg(value: JsonObject): string {
  const json = JSON.stringify(value);
  let out = "";
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    out += code > 0x7e ? `\\u${code.toString(16).padStart(4, "0")}` : json[i];
  }
  return out;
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
      if (error instanceof DropboxToolError) throw error;
      throw new DropboxToolError(`Dropbox ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token)) {
    throw new DropboxToolError(`Dropbox ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

/** One request and its answer. Its own deadline covers the token lookup, the request and reading the answer. */
async function exchange(settings: Settings, tool: string, request: Request, outer: AbortSignal | undefined): Promise<Answer> {
  const fail = (problem: string, code: DropboxToolErrorCode): DropboxToolError => new DropboxToolError(`Dropbox ${tool} failed: ${problem}`, code);
  const cancelled = (): boolean => outer?.aborted === true;
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): DropboxToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const origin = request.host === "api" ? settings.apiOrigin : settings.contentOrigin;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (request.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(request.json);
  }
  if (request.arg !== undefined) headers["Dropbox-API-Arg"] = apiArg(request.arg);
  if (request.upload !== undefined) {
    headers["Content-Type"] = "application/octet-stream";
    body = request.upload;
  }
  if (request.range !== undefined) headers.Range = request.range;
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as DropboxFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(`${origin}${request.endpoint}`, {
      method: "POST", headers, ...(body === undefined ? {} : { body }), signal
    })));
    const header = (name: string): string | null => {
      const value = response.headers !== undefined && typeof response.headers.get === "function" ? response.headers.get(name) : null;
      return typeof value === "string" ? value : null;
    };
    const retryAfter = header("retry-after");
    const result = header("dropbox-api-result");
    const bytes = typeof response.arrayBuffer === "function"
      ? new Uint8Array(await settle<ArrayBuffer>(Promise.resolve().then(() => response.arrayBuffer!())))
      : new TextEncoder().encode(await settle(Promise.resolve().then(() => response.text())));
    return { status: response.status, ok: response.ok, bytes, retryAfter, result };
  } catch (error) {
    if (error instanceof DropboxToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
}

function sleep(ms: number, outer: AbortSignal | undefined, tool: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const aborted = (): DropboxToolError => new DropboxToolError(`Dropbox ${tool} failed: the call was cancelled.`, "aborted");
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

/** The leading tags of an `error_summary` such as `path/not_found/..`, up to four; Dropbox ends it with dots, never a path. */
function summaryTags(body: unknown): string | undefined {
  const summary = field(body, "error_summary");
  if (typeof summary !== "string" || summary.length > 512) return undefined;
  const tags: string[] = [];
  for (const segment of summary.split("/")) {
    if (tags.length >= 4 || segment.length > 64 || !regExpTest(TAG_PATTERN, segment)) break;
    tags.push(segment);
  }
  return tags.length === 0 ? undefined : tags.join("/");
}

function codeFor(status: number, tags: string | undefined): DropboxToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return tags !== undefined && tags.split("/").includes("not_found") ? "not_found" : "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return bytes.length === 0 ? undefined : JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

async function dropboxRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<Answer> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  let answer = await exchange(settings, tool, request, outer);
  // A read that is rate limited waits once, for at most 30 s; a write is never retried.
  if (answer.status === 429 && request.read) {
    await sleep(retryWaitMs(answer.retryAfter), outer, tool);
    answer = await exchange(settings, tool, request, outer);
  }
  if (!answer.ok && !(answer.status === 416 && request.range !== undefined)) {
    const tags = summaryTags(parseJson(answer.bytes));
    throw new DropboxToolError(
      `Dropbox ${tool} failed: HTTP ${answer.status}${tags === undefined ? "" : ` (${tags})`}.`,
      codeFor(answer.status, tags), answer.status, tags
    );
  }
  return answer;
}

function parseObject(answer: Answer, tool: string): unknown {
  const body = parseJson(answer.bytes);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new DropboxToolError(`Dropbox ${tool} failed: the response is not a JSON object.`, "invalid_response", answer.status);
  }
  return body;
}

async function dropboxJson(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  return parseObject(await dropboxRequest(settings, tool, request, context), tool);
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only. Sharing, property groups and media info are dropped.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function projectMetadata(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  const tag = field(value, ".tag");
  if (typeof tag === "string" && tag.length <= 16) setOwn(out, "type", tag);
  for (const key of ["name", "path_display", "id", "size", "server_modified", "client_modified", "rev", "content_hash"]) {
    const v = field(value, key);
    if (typeof v === "string") setOwn(out, key, v.length > MAX_PATH ? textStart(v, MAX_PATH) : v);
    else if (typeof v === "number" && Number.isFinite(v)) setOwn(out, key, v);
  }
  return out;
}

/** The metadata of a downloaded file, from the `Dropbox-API-Result` header, when it holds a JSON object. */
function resultMetadata(header: string | null): JsonObject | undefined {
  if (header === null || header.length > MAX_RESULT_HEADER) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(header);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? projectMetadata(value) : undefined;
}
import { textStart } from "../society-text-cut.js";
