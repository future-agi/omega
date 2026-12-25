/**
 * Native Bitbucket Cloud connector: tools an agent uses to read repositories, pull requests, issues and file
 * contents, and, behind approval, to comment on and approve pull requests, create issues and decline pull
 * requests.
 *
 * Every request goes to the pinned Bitbucket Cloud REST API root (`https://api.bitbucket.org/2.0`) with the
 * access token in the `Authorization: Bearer` header only. The token never appears in a URL, a tool result, an
 * error or a trace. Errors carry the tool name, the HTTP status and Bitbucket's machine error code; they never
 * carry the response body, the vendor's message, the query or the credential. Redirects are not followed.
 * Nothing is retried.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"`, and the delete
 * class tool (declining a pull request) is risk `"critical"` and is present unless `allowDelete` is `false`.
 * The runtime asks the `approveTool` handler before each of them and refuses the call when there is none.
 *
 * Caps: a free-text query is at most {@link BITBUCKET_MAX_QUERY_CHARS} characters, a comment or issue body at
 * most {@link BITBUCKET_MAX_BODY_CHARS}, an issue title at most 255. A list result keeps at most `maxResults`
 * whole records and at most {@link BITBUCKET_MAX_RESULT_BYTES} bytes of JSON, and a file at most
 * {@link BITBUCKET_MAX_FILE_BYTES} bytes of text; either cut sets `truncated` on the result. A list call asks
 * Bitbucket for pages of at least 10 and at most 50 records (100 for repositories) and keeps `maxResults`.
 *
 * Field caps: a pull request description and an issue's `content` keep at most 2000 characters and a
 * repository description 500; a cut one sets `descriptionTruncated` or `contentTruncated` on its record.
 * A title or state keeps at most 2000 characters, a display name 200 and a branch name 255, without a marker.
 *
 * Projected fields: a repository keeps `slug`, `name`, `fullName`, `description`, `isPrivate`, `language`,
 * `updatedOn` and `mainBranch`. A pull request keeps `id`, `title`, `state`, `author`, `sourceBranch`,
 * `destinationBranch`, `createdOn`, `updatedOn` and `commentCount`; the single-pull-request tool adds
 * `description`, `reviewers` and `participants` (`displayName`, `role`, `approved`) and never a diff. An issue
 * keeps `id`, `title`, `state`, `kind`, `priority`, `reporter`, `createdOn`, `updatedOn` and `content`.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const BITBUCKET_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it; the default is 25. */
export const BITBUCKET_MAX_RESULTS = 100;

/** The longest free-text query (`q`) a list call accepts, in characters. */
export const BITBUCKET_MAX_QUERY_CHARS = 500;

/** The longest comment or issue body a write call accepts, in characters. */
export const BITBUCKET_MAX_BODY_CHARS = 10_000;

/** The most bytes of JSON one list result holds; whole records beyond it are dropped and `truncated` is set. */
export const BITBUCKET_MAX_RESULT_BYTES = 100_000;

/** The most bytes of file text `bitbucket_get_file` returns; the rest is dropped and `truncated` is set. */
export const BITBUCKET_MAX_FILE_BYTES = 100_000;

const API_ORIGIN = "https://api.bitbucket.org";
const API_PREFIX = "/2.0/";
const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_NAME_CHARS = 100;
const MAX_PATH_CHARS = 1024;
const MAX_TOKEN_CHARS = 4096;
const MAX_TITLE_CHARS = 255;
const MAX_TEXT_FIELD_CHARS = 2000;
const MAX_LIST_FIELD = 50;
const MAX_REPOSITORY_DESCRIPTION_CHARS = 500;
/** Bitbucket refuses a `pagelen` below 10, and above 50 on the pull request and issue lists. */
const MIN_PAGE_LEN = 10;
const MAX_PAGE_LEN = 50;
const MAX_REPOSITORY_PAGE_LEN = 100;
const PULL_REQUEST_STATES = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"] as const;

/** The names of the tools {@link createBitbucketTools} returns. */
export type BitbucketToolName =
  | "bitbucket_list_repositories"
  | "bitbucket_list_pull_requests"
  | "bitbucket_get_pull_request"
  | "bitbucket_get_file"
  | "bitbucket_list_issues"
  | "bitbucket_comment_pull_request"
  | "bitbucket_approve_pull_request"
  | "bitbucket_create_issue"
  | "bitbucket_decline_pull_request";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request.
 */
export type BitbucketFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createBitbucketTools}. Pass exactly one of `token` and `getToken`. */
export interface BitbucketToolsOptions {
  /** A Bitbucket access token or OAuth token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: BitbucketFetch;
  /** Milliseconds before a request is aborted with code `timeout`, an integer from 1 to 2147483647. Default {@link BITBUCKET_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list call returns, from 1 to {@link BITBUCKET_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages a list call follows, from 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Bitbucket. Default `false`. */
  readonly readOnly?: boolean;
  /** Include the delete-class tool (declining a pull request). Default `true`; it still needs approval. */
  readonly allowDelete?: boolean;
}

/** Why a Bitbucket tool call failed. */
export type BitbucketToolErrorCode =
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
 * A failed Bitbucket call. The message names the tool, the HTTP status and Bitbucket's machine error code;
 * it never holds the token, the request body, the query or the response body.
 */
export class BitbucketToolError extends Error {
  /** What failed. */
  readonly code: BitbucketToolErrorCode;
  /** The HTTP status Bitbucket answered with, when it answered. */
  readonly status: number | undefined;
  /** Bitbucket's machine error code, when it sent a short one. */
  readonly vendorCode: string | undefined;

  constructor(message: string, code: BitbucketToolErrorCode, status?: number, vendorCode?: string) {
    super(message);
    this.name = "BitbucketToolError";
    this.code = code;
    this.status = status;
    this.vendorCode = vendorCode;
  }
}

const BITBUCKET_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "bitbucket",
  description: "A Bitbucket Cloud access token."
};

const DATA_CLASSES = ["source-code", "project-management"];

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: BitbucketFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
}

interface Request {
  readonly method: "GET" | "POST";
  /** A path under the API root, or the API's own `next` URL when `absolute`. */
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
  readonly text?: boolean;
}

type Call = (tool: string, request: Request, context: ToolExecutionContext) => Promise<string>;

/**
 * Create the Bitbucket tools: five read tools and, unless `readOnly` is set, three write tools and, unless
 * `allowDelete` is `false`, one delete-class tool, all of which need approval. Throws a `TypeError` when
 * neither or both of `token` and `getToken` are given, or an option is out of range. Options are read as own
 * properties only.
 */
export function createBitbucketTools(options: BitbucketToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const readOnly = own(options, "readOnly") === true;
  const allowDelete = own(options, "allowDelete") !== false;
  const call: Call = (tool, request, context) => bitbucketRequest(settings, tool, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "bitbucket_list_repositories",
      description: `List the repositories of a Bitbucket workspace. Returns at most ${settings.maxResults} whole records.`,
      inputSchema: objectSchema({
        workspace: WORKSPACE_SCHEMA,
        query: { type: "string", description: `A Bitbucket query filter such as name ~ "widget"; at most ${BITBUCKET_MAX_QUERY_CHARS} characters.` }
      }, ["workspace"]),
      annotations: readAnnotations("List Bitbucket repositories"),
      async execute(input, context) {
        const name = "bitbucket_list_repositories";
        const workspace = nameField(input, "workspace", name);
        const query = optionalText(input, "query", name, BITBUCKET_MAX_QUERY_CHARS);
        return listAll(settings, call, name, context, `/repositories/${workspace}`, query === undefined ? [] : [["q", query]], projectRepository, MAX_REPOSITORY_PAGE_LEN);
      }
    },
    {
      name: "bitbucket_list_pull_requests",
      description: `List the pull requests of a Bitbucket repository (open ones by default). Returns at most ${settings.maxResults} whole records.`,
      inputSchema: objectSchema({
        workspace: WORKSPACE_SCHEMA,
        repoSlug: REPO_SCHEMA,
        state: { type: "string", enum: [...PULL_REQUEST_STATES], description: "Only pull requests in this state." }
      }, ["workspace", "repoSlug"]),
      annotations: readAnnotations("List Bitbucket pull requests"),
      async execute(input, context) {
        const name = "bitbucket_list_pull_requests";
        const { workspace, repoSlug } = repoPath(input, name);
        const state = own(input, "state");
        if (state !== undefined && (typeof state !== "string" || !(PULL_REQUEST_STATES as readonly string[]).includes(state))) {
          throw invalid(name, `state must be one of ${PULL_REQUEST_STATES.join(", ")}`);
        }
        return listAll(settings, call, name, context, `/repositories/${workspace}/${repoSlug}/pullrequests`,
          state === undefined ? [] : [["state", state as string]], projectPullRequestSummary, MAX_PAGE_LEN);
      }
    },
    {
      name: "bitbucket_get_pull_request",
      description: "Retrieve one Bitbucket pull request: title, description, state, branches, author, reviewers and who approved. No diff.",
      inputSchema: objectSchema({ workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA, id: ID_SCHEMA }, ["workspace", "repoSlug", "id"]),
      annotations: readAnnotations("Get Bitbucket pull request"),
      async execute(input, context) {
        const name = "bitbucket_get_pull_request";
        const { workspace, repoSlug } = repoPath(input, name);
        const id = idField(input, name);
        return projectPullRequest(await json(name, call, { method: "GET", path: `/repositories/${workspace}/${repoSlug}/pullrequests/${id}` }, context));
      }
    },
    {
      name: "bitbucket_get_file",
      description: `Read one text file of a Bitbucket repository at a branch, tag or commit. At most ${BITBUCKET_MAX_FILE_BYTES} bytes; longer files are cut and marked truncated.`,
      inputSchema: objectSchema({
        workspace: WORKSPACE_SCHEMA,
        repoSlug: REPO_SCHEMA,
        ref: { type: "string", description: "A branch, tag or commit name of letters, digits, dots, dashes and underscores (no slash)." },
        path: { type: "string", description: "The file path from the repository root, without a leading slash or dot segments." }
      }, ["workspace", "repoSlug", "ref", "path"]),
      annotations: readAnnotations("Get Bitbucket file"),
      async execute(input, context) {
        const name = "bitbucket_get_file";
        const { workspace, repoSlug } = repoPath(input, name);
        const ref = nameField(input, "ref", name);
        const path = filePath(input, name);
        const text = await call(name, { method: "GET", path: `/repositories/${workspace}/${repoSlug}/src/${ref}/${path.encoded}`, text: true }, context);
        if (text.includes("\u0000")) throw new BitbucketToolError(`Bitbucket ${name} failed: the file is not text.`, "invalid_response");
        const { content, truncated } = capBytes(text, BITBUCKET_MAX_FILE_BYTES);
        return { path: path.raw, ref: own(input, "ref") as string, content, truncated };
      }
    },
    {
      name: "bitbucket_list_issues",
      description: `List the issues of a Bitbucket repository that has the issue tracker on. Returns at most ${settings.maxResults} whole records.`,
      inputSchema: objectSchema({ workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA }, ["workspace", "repoSlug"]),
      annotations: readAnnotations("List Bitbucket issues"),
      async execute(input, context) {
        const name = "bitbucket_list_issues";
        const { workspace, repoSlug } = repoPath(input, name);
        return listAll(settings, call, name, context, `/repositories/${workspace}/${repoSlug}/issues`, [], projectIssue, MAX_PAGE_LEN);
      }
    }
  ];
  if (readOnly) return tools;
  tools.push(
    {
      name: "bitbucket_comment_pull_request",
      description: "Add a comment to a Bitbucket pull request. Needs approval.",
      inputSchema: objectSchema({
        workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA, id: ID_SCHEMA,
        body: { type: "string", description: `The comment text, 1 to ${BITBUCKET_MAX_BODY_CHARS} characters.` }
      }, ["workspace", "repoSlug", "id", "body"]),
      annotations: writeAnnotations("Comment on Bitbucket pull request", "high"),
      async execute(input, context) {
        const name = "bitbucket_comment_pull_request";
        const { workspace, repoSlug } = repoPath(input, name);
        const id = idField(input, name);
        const raw = requiredText(input, "body", name, BITBUCKET_MAX_BODY_CHARS);
        const comment = await json(name, call, {
          method: "POST", path: `/repositories/${workspace}/${repoSlug}/pullrequests/${id}/comments`, body: { content: { raw } }
        }, context);
        return pick(comment, [["id", "id"], ["created_on", "createdOn"]]);
      }
    },
    {
      name: "bitbucket_approve_pull_request",
      description: "Approve a Bitbucket pull request as the token's user. Needs approval.",
      inputSchema: objectSchema({ workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA, id: ID_SCHEMA }, ["workspace", "repoSlug", "id"]),
      annotations: writeAnnotations("Approve Bitbucket pull request", "high"),
      async execute(input, context) {
        const name = "bitbucket_approve_pull_request";
        const { workspace, repoSlug } = repoPath(input, name);
        const id = idField(input, name);
        const result = await json(name, call, { method: "POST", path: `/repositories/${workspace}/${repoSlug}/pullrequests/${id}/approve` }, context);
        return pick(result, [["approved", "approved"], ["role", "role"]]);
      }
    },
    {
      name: "bitbucket_create_issue",
      description: "Create an issue in a Bitbucket repository that has the issue tracker on. Needs approval.",
      inputSchema: objectSchema({
        workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA,
        title: { type: "string", description: `The issue title, 1 to ${MAX_TITLE_CHARS} characters.` },
        content: { type: "string", description: `The issue description, at most ${BITBUCKET_MAX_BODY_CHARS} characters.` }
      }, ["workspace", "repoSlug", "title"]),
      annotations: writeAnnotations("Create Bitbucket issue", "high"),
      async execute(input, context) {
        const name = "bitbucket_create_issue";
        const { workspace, repoSlug } = repoPath(input, name);
        const title = requiredText(input, "title", name, MAX_TITLE_CHARS);
        const content = optionalText(input, "content", name, BITBUCKET_MAX_BODY_CHARS);
        const body: JsonObject = content === undefined ? { title } : { title, content: { raw: content } };
        const issue = await json(name, call, { method: "POST", path: `/repositories/${workspace}/${repoSlug}/issues`, body }, context);
        return pick(issue, [["id", "id"], ["title", "title"], ["state", "state"]]);
      }
    }
  );
  if (!allowDelete) return tools;
  tools.push({
    name: "bitbucket_decline_pull_request",
    description: "Decline (close without merging) a Bitbucket pull request. Needs approval.",
    inputSchema: objectSchema({ workspace: WORKSPACE_SCHEMA, repoSlug: REPO_SCHEMA, id: ID_SCHEMA }, ["workspace", "repoSlug", "id"]),
    annotations: writeAnnotations("Decline Bitbucket pull request", "critical"),
    async execute(input, context) {
      const name = "bitbucket_decline_pull_request";
      const { workspace, repoSlug } = repoPath(input, name);
      const id = idField(input, name);
      return projectPullRequestSummary(await json(name, call, { method: "POST", path: `/repositories/${workspace}/${repoSlug}/pullrequests/${id}/decline` }, context));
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

function isTokenText(value: string): boolean {
  if (value.length === 0 || value.length > MAX_TOKEN_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createBitbucketTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, min: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`createBitbucketTools: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readSettings(options: BitbucketToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createBitbucketTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isTokenText(token))) {
    throw new TypeError("createBitbucketTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createBitbucketTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createBitbucketTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createBitbucketTools: fetch must be a function.");
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as BitbucketFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", BITBUCKET_DEFAULT_TIMEOUT_MS, 1, 2147483647),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, 1, BITBUCKET_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, 1, 100)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

const WORKSPACE_SCHEMA: JsonObject = { type: "string", description: "The workspace id or slug: 1 to 100 letters, digits, dashes, underscores or dots." };
const REPO_SCHEMA: JsonObject = { type: "string", description: "The repository slug: 1 to 100 letters, digits, dashes, underscores or dots." };
const ID_SCHEMA: JsonObject = { type: "string", description: "The pull request id: digits only." };

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: [...DATA_CLASSES], auth: [BITBUCKET_AUTH] };
}

function writeAnnotations(title: string, risk: "high" | "critical"): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: [...DATA_CLASSES], auth: [BITBUCKET_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every check is length-capped first and hand-written)

function invalid(tool: string, problem: string): BitbucketToolError {
  return new BitbucketToolError(`Bitbucket ${tool} failed: ${problem}.`, "invalid_input");
}

function isNameChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x2d || code === 0x5f || code === 0x2e;
}

function nameField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  const problem = `${key} must be 1 to ${MAX_NAME_CHARS} letters, digits, dashes, underscores or dots, and not only dots`;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_NAME_CHARS) throw invalid(tool, problem);
  let onlyDots = true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isNameChar(code)) throw invalid(tool, problem);
    if (code !== 0x2e) onlyDots = false;
  }
  if (onlyDots) throw invalid(tool, problem);
  return encodeURIComponent(value);
}

function repoPath(input: JsonObject, tool: string): { workspace: string; repoSlug: string } {
  return { workspace: nameField(input, "workspace", tool), repoSlug: nameField(input, "repoSlug", tool) };
}

function idField(input: JsonObject, tool: string): string {
  const value = own(input, "id");
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 9_999_999_999) return String(value);
  if (typeof value === "string" && value.length >= 1 && value.length <= 10) {
    let digits = true;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code < 0x30 || code > 0x39) digits = false;
    }
    if (digits && Number(value) > 0) return String(Number(value));
  }
  throw invalid(tool, "id must be a pull request number of 1 to 10 digits");
}

function filePath(input: JsonObject, tool: string): { raw: string; encoded: string } {
  const value = own(input, "path");
  const problem = `path must be a file path of at most ${MAX_PATH_CHARS} characters with no leading slash, empty segment, dot segment, backslash or control character`;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_CHARS) throw invalid(tool, problem);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x5c) throw invalid(tool, problem);
  }
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") throw invalid(tool, problem);
  }
  return { raw: value, encoded: segments.map(encodeURIComponent).join("/") };
}

function optionalText(input: JsonObject, key: string, tool: string, max: number): string | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw invalid(tool, `${key} must be a string of at most ${max} characters`);
  return value;
}

function requiredText(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function statusCode(status: number): BitbucketToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function isVendorCode(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ok = (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x2d;
    if (!ok) return false;
  }
  return true;
}

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof BitbucketToolError) throw error;
      throw new BitbucketToolError(`Bitbucket ${tool} failed: the credential could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isTokenText(token)) {
    throw new BitbucketToolError(`Bitbucket ${tool} failed: the credential could not be read.`, "credential_unavailable");
  }
  return token;
}

function queryString(query: ReadonlyArray<readonly [string, string]> | undefined): string {
  if (query === undefined || query.length === 0) return "";
  return `?${query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`;
}

async function bitbucketRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<string> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: BitbucketToolErrorCode, status?: number, vendorCode?: string): BitbucketToolError =>
    new BitbucketToolError(`Bitbucket ${tool} failed: ${problem}`, code, status, vendorCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the credential lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): BitbucketToolError => cancelled()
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
  const url = request.path.startsWith("https://") ? request.path : `${API_ORIGIN}${API_PREFIX.slice(0, -1)}${request.path}${queryString(request.query)}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: request.text === true ? "text/plain, */*" : "application/json"
  };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as BitbucketFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
      signal
    })));
    status = response.status;
    ok = response.ok;
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof BitbucketToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  if (!ok) {
    let vendorCode: string | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      const candidate = field(field(parsed, "error"), "code");
      vendorCode = isVendorCode(candidate) ? candidate : undefined;
    } catch {
      vendorCode = undefined;
    }
    throw fail(`HTTP ${status}${vendorCode === undefined ? "" : ` (${vendorCode})`}.`, statusCode(status), status, vendorCode);
  }
  return text;
}

async function json(tool: string, call: Call, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const text = await call(tool, request, context);
  let parsed: unknown;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new BitbucketToolError(`Bitbucket ${tool} failed: the response is not JSON.`, "invalid_response");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BitbucketToolError(`Bitbucket ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return parsed;
}

/** A `next` link is followed only when it is an https URL on the API origin under /2.0/, with no credentials or dot segments. */
function checkNext(tool: string, next: string): string {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw new BitbucketToolError(`Bitbucket ${tool} failed: the next page link is not a URL.`, "invalid_response");
  }
  const sameOrigin = url.origin === API_ORIGIN && url.username === "" && url.password === "" && url.hash === "";
  const rawPath = next.slice(API_ORIGIN.length);
  if (!sameOrigin || !next.startsWith(`${API_ORIGIN}/`) || !url.pathname.startsWith(API_PREFIX) || !rawPath.startsWith(API_PREFIX)) {
    throw new BitbucketToolError(`Bitbucket ${tool} failed: the next page link is not on the Bitbucket API.`, "invalid_response");
  }
  const pathOnly = rawPath.split("?")[0] ?? "";
  for (const segment of pathOnly.split("/")) {
    const decoded = segment.toLowerCase().replaceAll("%2e", ".");
    if (decoded === ".." || decoded === ".") {
      throw new BitbucketToolError(`Bitbucket ${tool} failed: the next page link is not on the Bitbucket API.`, "invalid_response");
    }
  }
  return url.href;
}

async function listAll(
  settings: Settings,
  call: Call,
  tool: string,
  context: ToolExecutionContext,
  path: string,
  query: ReadonlyArray<readonly [string, string]>,
  project: (value: unknown) => JsonObject,
  maxPageLen: number
): Promise<JsonObject> {
  const values: JsonObject[] = [];
  let truncated = false;
  const pageLen = Math.max(MIN_PAGE_LEN, Math.min(settings.maxResults, maxPageLen));
  let request: Request = { method: "GET", path, query: [...query, ["pagelen", String(pageLen)]] };
  for (let page = 1; ; page += 1) {
    const body = await json(tool, call, request, context);
    const records = field(body, "values");
    if (!Array.isArray(records)) throw new BitbucketToolError(`Bitbucket ${tool} failed: the response is not a list.`, "invalid_response");
    const room = settings.maxResults - values.length;
    for (const record of records.slice(0, room)) values.push(project(record));
    if (records.length > room) truncated = true;
    const next = field(body, "next");
    if (next === undefined || next === null) break;
    if (typeof next !== "string") throw new BitbucketToolError(`Bitbucket ${tool} failed: the next page link is not a URL.`, "invalid_response");
    const checked = checkNext(tool, next);
    if (truncated || values.length >= settings.maxResults || page >= settings.maxPages) {
      truncated = true;
      break;
    }
    request = { method: "GET", path: checked };
  }
  while (values.length > 0 && Buffer.byteLength(JSON.stringify(values), "utf8") > BITBUCKET_MAX_RESULT_BYTES) {
    values.pop();
    truncated = true;
  }
  return { values, truncated };
}

function capBytes(text: string, max: number): { content: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return { content: text, truncated: false };
  let content = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, max));
  while (content.endsWith("\uFFFD")) content = content.slice(0, -1);
  return { content, truncated: true };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only, no links, uuids or avatars.

function scalar(value: unknown, max = MAX_TEXT_FIELD_CHARS): JsonValue | undefined {
  if (typeof value === "string") return value.length > max ? textStart(value, max) : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return undefined;
}

function pick(value: unknown, keys: ReadonlyArray<readonly [string, string]>): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [from, to] of keys) {
    const v = scalar(field(value, from));
    if (v !== undefined) out[to] = v;
  }
  return out;
}

/** Copy a free-text field into `out` under `key`, cut at `max` characters; a cut sets `out[flag]` to `true`. */
function textField(out: Record<string, JsonValue>, key: string, flag: string, value: unknown, max: number): void {
  const kept = scalar(value, max);
  if (kept === undefined) return;
  out[key] = kept;
  if (typeof value === "string" && value.length > max) out[flag] = true;
}

function nameOf(value: unknown): JsonValue | undefined {
  return scalar(field(value, "display_name"), 200);
}

function branchOf(value: unknown): JsonValue | undefined {
  return scalar(field(field(value, "branch"), "name"), 255);
}

function projectRepository(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(value, [
    ["slug", "slug"], ["name", "name"], ["full_name", "fullName"], ["is_private", "isPrivate"], ["language", "language"], ["updated_on", "updatedOn"]
  ]) };
  textField(out, "description", "descriptionTruncated", field(value, "description"), MAX_REPOSITORY_DESCRIPTION_CHARS);
  const main = scalar(field(field(value, "mainbranch"), "name"), 255);
  if (main !== undefined) out.mainBranch = main;
  return out;
}

function projectPullRequestSummary(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(value, [
    ["id", "id"], ["title", "title"], ["state", "state"], ["created_on", "createdOn"], ["updated_on", "updatedOn"], ["comment_count", "commentCount"]
  ]) };
  const author = nameOf(field(value, "author"));
  if (author !== undefined) out.author = author;
  const source = branchOf(field(value, "source"));
  if (source !== undefined) out.sourceBranch = source;
  const destination = branchOf(field(value, "destination"));
  if (destination !== undefined) out.destinationBranch = destination;
  return out;
}

function projectPullRequest(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...projectPullRequestSummary(value) };
  textField(out, "description", "descriptionTruncated", field(value, "description"), MAX_TEXT_FIELD_CHARS);
  const reviewers = field(value, "reviewers");
  if (Array.isArray(reviewers)) {
    out.reviewers = reviewers.slice(0, MAX_LIST_FIELD).map(nameOf).filter((name): name is JsonValue => name !== undefined);
  }
  const participants = field(value, "participants");
  if (Array.isArray(participants)) {
    out.participants = participants.slice(0, MAX_LIST_FIELD).map((participant) => {
      const entry: Record<string, JsonValue> = {};
      const displayName = nameOf(field(participant, "user"));
      if (displayName !== undefined) entry.displayName = displayName;
      Object.assign(entry, pick(participant, [["role", "role"], ["approved", "approved"]]));
      return entry;
    });
  }
  return out;
}

function projectIssue(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(value, [
    ["id", "id"], ["title", "title"], ["state", "state"], ["kind", "kind"], ["priority", "priority"], ["created_on", "createdOn"], ["updated_on", "updatedOn"]
  ]) };
  const reporter = nameOf(field(value, "reporter"));
  if (reporter !== undefined) out.reporter = reporter;
  textField(out, "content", "contentTruncated", field(field(value, "content"), "raw"), MAX_TEXT_FIELD_CHARS);
  return out;
}
import { textStart } from "../society-text-cut.js";
