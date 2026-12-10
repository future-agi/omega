/**
 * Native X (Twitter) connector: tools an agent uses to search recent posts, read posts and users, and read a
 * user's posts and mentions, and, behind approval, to create posts and replies and delete posts (`allowDelete: false` drops delete).
 *
 * Every request goes to the X API v2 (https://docs.x.com/x-api/introduction) with a bearer token in the
 * `Authorization` header only. The module does no OAuth: reads work with an app-only bearer token on a paid API tier
 * (search needs at least the Basic tier; the free tier allows little more than posting and reading yourself), while
 * creating or deleting posts and reading mentions need a user-context OAuth 2.0 token with the matching scopes
 * (`tweet.read`, `tweet.write`, `users.read`). The module sends the token it is given and nothing else. The token
 * never appears in a tool result, an error or a trace; an error carries the HTTP status and X's short error title,
 * never the message or the response body. Requests ask only for a fixed allowlist of fields, and results are compact
 * projections of them.
 *
 * Read tools are `readOnly` and low risk. Write tools are `destructive` with risk `"high"` (deleting a post
 * `"critical"`), so the runtime asks the `approveTool` handler before each call and refuses the call when there is
 * none. A write is never retried. A read that gets a 429 waits until `x-rate-limit-reset` (at most 60 s) and retries once.
 */

import { ownField, regExpReplace, regExpTest, setOwn } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The X API origin every request goes to unless `baseUrl` overrides it (for tests only). */
export const X_API_BASE_URL = "https://api.x.com";

/** Milliseconds one request may take before it is aborted, unless `timeoutMs` overrides it. */
export const X_DEFAULT_TIMEOUT_MS = 30_000;

/** The most posts one list call returns: `maxResults` can only lower it from this. */
export const X_MAX_RESULTS = 100;

/** Posts a list call returns when `maxResults` is not set. */
export const X_DEFAULT_MAX_RESULTS = 20;

/** The names of the tools {@link createXTools} returns. */
export type XToolName =
  | "x_search_recent"
  | "x_get_posts"
  | "x_get_user"
  | "x_user_posts"
  | "x_user_mentions"
  | "x_create_post"
  | "x_delete_post";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that records each
 * request. `headers` is read only for `x-rate-limit-reset`.
 */
export type XFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createXTools}. Pass exactly one of `token` and `getToken`. */
export interface XToolsOptions {
  /** An app-only bearer token (reads) or a user-context OAuth 2.0 access token (writes and mentions). Sent only in the `Authorization` header. */
  readonly token?: string;
  /** Returns the token for each request. A rejection fails the call with code `credential_unavailable`, without its message. */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: XFetch;
  /** The API origin: https, or http on a loopback host; no path, query or credentials. For tests only. */
  readonly baseUrl?: string;
  /** Milliseconds before a request is aborted with code `timeout`. Default {@link X_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most posts one list call returns, 1 to {@link X_MAX_RESULTS}. Default {@link X_DEFAULT_MAX_RESULTS}. */
  readonly maxResults?: number;
  /** The most pages one list call follows, 1 to 20. Default 5. */
  readonly maxPages?: number;
  /** The longest post `x_create_post` sends, 1 to 25000 characters. Default 280; raise it only for an account that may post longer. */
  readonly maxPostLength?: number;
  /** Return only the read tools. Default `false`; `true` is an opt-in protection. Must be `true` or `false` when given. */
  readonly readOnly?: boolean;
  /** Return `x_delete_post`, which asks approval on every call. Default `true`; `false` drops it. Ignored with `readOnly`. Must be `true` or `false` when given. */
  readonly allowDelete?: boolean;
}

/** Why an X call failed. */
export type XToolErrorCode =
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
 * A failed X call. The message names the tool, the HTTP status and X's short error title; it never holds the token, the
 * request body or the response body. A write is never retried, and one whose outcome is unknown (a timeout or a dropped
 * connection) may have been applied: read the account's posts before repeating it.
 */
export class XToolError extends Error {
  /** What failed. */
  readonly code: XToolErrorCode;
  /** The HTTP status X answered with. */
  readonly status: number | undefined;
  /** X's short error title, such as `Unauthorized`, when it sent one of at most 40 letters, digits, spaces, hyphens and underscores. */
  readonly xCode: string | undefined;
  /** For `rate_limited`: when the limit resets, in seconds since the epoch (a number from the `x-rate-limit-reset` header). */
  readonly rateLimitReset: number | undefined;

  constructor(message: string, code: XToolErrorCode, status?: number, xCode?: string, rateLimitReset?: number) {
    super(message);
    this.name = "XToolError";
    this.code = code;
    this.status = status;
    this.xCode = xCode;
    this.rateLimitReset = rateLimitReset;
  }
}

const X_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "x",
  description: "An X API bearer token: app-only for reads, a user-context OAuth 2.0 token for writes and mentions."
};

const MAX_PAGES_LIMIT = 20;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_POST_LENGTH = 280;
const MAX_POST_LENGTH = 25_000;
const MAX_QUERY = 512;
const MAX_IDS = 100;
const MAX_RESULT_CHARS = 200_000;
const MAX_RETRY_WAIT_MS = 60_000;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const CODE_PATTERN = /^[A-Za-z0-9_ -]{1,40}$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_=+/.-]{1,512}$/;
const ID_PATTERN = /^\d{1,19}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{1,15}$/;
const TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SECONDS_PATTERN = /^\d{1,12}$/;
const EXCLUDES = ["retweets", "replies"] as const;
const POST_FIELDS = "id,text,author_id,created_at,public_metrics,conversation_id,referenced_tweets";
const USER_FIELDS = "id,name,username,created_at,description,public_metrics,verified";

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
  readonly fetch: XFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly maxPostLength: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

/**
 * Create the X tools: five read tools and, unless `readOnly` is set, `x_create_post` and `x_delete_post` (each call
 * needs approval; `allowDelete: false` drops `x_delete_post`). Throws a `TypeError` when neither or both of `token` and
 * `getToken` are given, a boolean option is not `true` or `false`, or an option is out of range. Options are read as own
 * properties only.
 */
export function createXTools(options: XToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call = (name: string, request: Request, context: ToolExecutionContext) => xRequest(settings, name, request, context);
  const listOutput = (page: { items: JsonObject[]; truncated: boolean; nextToken?: string }): JsonObject =>
    ({ posts: page.items, truncated: page.truncated, ...(page.nextToken === undefined ? {} : { nextToken: page.nextToken }) });
  const pagingProperties: JsonObject = {
    maxResults: { type: "integer", minimum: 1, description: `Posts to return; more than ${settings.maxResults} is lowered to it.` },
    nextToken: { type: "string", description: "The nextToken of the previous page." }
  };
  const tools: ToolDefinition[] = [
    {
      name: "x_search_recent",
      description: `Search posts of the last seven days with an X search query (at most ${MAX_QUERY} characters). Returns at most ${settings.maxResults} posts; pass nextToken for more.`,
      inputSchema: objectSchema({
        query: { type: "string", description: `The search query, 1 to ${MAX_QUERY} characters.` },
        startTime: { type: "string", description: "Only posts from this UTC time, ISO 8601 such as 2024-05-01T00:00:00Z." },
        endTime: { type: "string", description: "Only posts before this UTC time, ISO 8601." },
        ...pagingProperties
      }, ["query"]),
      annotations: readAnnotations("Search X posts"),
      async execute(input, context) {
        const tool = "x_search_recent";
        const query: Query = [["query", text(own(input, "query"), "query", MAX_QUERY, tool)]];
        for (const [key, param] of [["startTime", "start_time"], ["endTime", "end_time"]] as const) {
          const value = own(input, key);
          if (value === undefined) continue;
          if (typeof value !== "string" || value.length > 30 || !regExpTest(TIME_PATTERN, value)) throw invalid(tool, `${key} must be an ISO 8601 UTC time such as 2024-05-01T00:00:00Z`);
          query.push([param, value]);
        }
        return listOutput(await listPosts(settings, tool, "/2/tweets/search/recent", query, input, context, 10));
      }
    },
    {
      name: "x_get_posts",
      description: `Read up to ${MAX_IDS} posts by id.`,
      inputSchema: objectSchema({ ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_IDS, description: "Post ids, digits only." } }, ["ids"]),
      annotations: readAnnotations("Get X posts"),
      async execute(input, context) {
        const tool = "x_get_posts";
        const ids = own(input, "ids");
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS) throw invalid(tool, `ids holds 1 to ${MAX_IDS} post ids`);
        const checked = ids.map((id) => idValue(id, "ids", tool));
        const body = await call(tool, { method: "GET", path: "/2/tweets", query: [["ids", checked.join(",")], ["tweet.fields", POST_FIELDS]] }, context);
        const data = field(body, "data");
        return { posts: (Array.isArray(data) ? data : []).slice(0, MAX_IDS).map(projectPost) };
      }
    },
    {
      name: "x_get_user",
      description: "Read one user by username or by id (exactly one of the two).",
      inputSchema: objectSchema({
        username: { type: "string", description: "The handle without @, 1 to 15 letters, digits or underscores." },
        id: { type: "string", description: "The user id, digits only." }
      }, []),
      annotations: readAnnotations("Get X user"),
      async execute(input, context) {
        const tool = "x_get_user";
        const username = own(input, "username"), id = own(input, "id");
        if ((username === undefined) === (id === undefined)) throw invalid(tool, "give exactly one of username and id");
        let path: string;
        if (username !== undefined) {
          if (typeof username !== "string" || username.length > 15 || !regExpTest(USERNAME_PATTERN, username)) throw invalid(tool, "username must be 1 to 15 letters, digits or underscores");
          path = `/2/users/by/username/${username}`;
        } else path = `/2/users/${idValue(id, "id", tool)}`;
        return projectUser(field(await call(tool, { method: "GET", path, query: [["user.fields", USER_FIELDS]] }, context), "data"));
      }
    },
    {
      name: "x_user_posts",
      description: `Read a user's recent posts, newest first. Returns at most ${settings.maxResults} posts; pass nextToken for more.`,
      inputSchema: objectSchema({
        userId: { type: "string", description: "The user id, digits only." },
        exclude: { type: "array", items: { type: "string", enum: [...EXCLUDES] }, description: "Leave out retweets and/or replies." },
        ...pagingProperties
      }, ["userId"]),
      annotations: readAnnotations("List X user posts"),
      async execute(input, context) {
        const tool = "x_user_posts";
        const path = `/2/users/${idValue(own(input, "userId"), "userId", tool)}/tweets`;
        const query: Query = [];
        const exclude = own(input, "exclude");
        if (exclude !== undefined) {
          if (!Array.isArray(exclude) || exclude.length < 1 || exclude.length > EXCLUDES.length || !exclude.every((item) => EXCLUDES.includes(item as typeof EXCLUDES[number]))) {
            throw invalid(tool, "exclude holds retweets or replies");
          }
          query.push(["exclude", exclude.join(",")]);
        }
        return listOutput(await listPosts(settings, tool, path, query, input, context, 5));
      }
    },
    {
      name: "x_user_mentions",
      description: `Read the recent posts that mention a user. Needs a user-context token. Returns at most ${settings.maxResults} posts; pass nextToken for more.`,
      inputSchema: objectSchema({ userId: { type: "string", description: "The user id, digits only." }, ...pagingProperties }, ["userId"]),
      annotations: readAnnotations("List X mentions"),
      async execute(input, context) {
        const tool = "x_user_mentions";
        const path = `/2/users/${idValue(own(input, "userId"), "userId", tool)}/mentions`;
        return listOutput(await listPosts(settings, tool, path, [], input, context, 5));
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push({
    name: "x_create_post",
    description: `Publish a post of at most ${settings.maxPostLength} characters, optionally as a reply or a quote. Needs approval and a user-context token.`,
    inputSchema: objectSchema({
      text: { type: "string", description: `The post, 1 to ${settings.maxPostLength} characters.` },
      replyToId: { type: "string", description: "Reply to this post (digits only)." },
      quotePostId: { type: "string", description: "Quote this post (digits only)." }
    }, ["text"]),
    annotations: writeAnnotations("Create X post", "high"),
    async execute(input, context) {
      const tool = "x_create_post";
      const body: Record<string, JsonValue> = { text: text(own(input, "text"), "text", settings.maxPostLength, tool) };
      if (own(input, "replyToId") !== undefined) body.reply = { in_reply_to_tweet_id: idValue(own(input, "replyToId"), "replyToId", tool) };
      if (own(input, "quotePostId") !== undefined) body.quote_tweet_id = idValue(own(input, "quotePostId"), "quotePostId", tool);
      const created = field(await call(tool, { method: "POST", path: "/2/tweets", query: [], body }, context), "data");
      return pickStrings(created, ["id", "text"]);
    }
  });
  if (settings.allowDelete) {
    tools.push({
      name: "x_delete_post",
      description: "Delete one of the account's own posts. Needs approval and a user-context token.",
      inputSchema: objectSchema({ id: { type: "string", description: "The post id, digits only." } }, ["id"]),
      annotations: writeAnnotations("Delete X post", "critical"),
      async execute(input, context) {
        const tool = "x_delete_post";
        const id = idValue(own(input, "id"), "id", tool);
        const result = await call(tool, { method: "DELETE", path: `/2/tweets/${id}`, query: [] }, context);
        return { id, deleted: field(field(result, "data"), "deleted") === true };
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

function readSettings(options: XToolsOptions): Settings {
  const who = "createXTools";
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
  const timeoutMs = own(options, "timeoutMs") ?? X_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError(`${who}: timeoutMs must be a positive number.`);
  const maxResults = own(options, "maxResults") ?? X_DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > X_MAX_RESULTS) {
    throw new TypeError(`${who}: maxResults must be an integer from 1 to ${X_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    throw new TypeError(`${who}: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}.`);
  }
  const maxPostLength = own(options, "maxPostLength") ?? DEFAULT_POST_LENGTH;
  if (typeof maxPostLength !== "number" || !Number.isInteger(maxPostLength) || maxPostLength < 1 || maxPostLength > MAX_POST_LENGTH) {
    throw new TypeError(`${who}: maxPostLength must be an integer from 1 to ${MAX_POST_LENGTH}.`);
  }
  const readOnly = readBoolean(options, "readOnly", false, who);
  const allowDelete = readBoolean(options, "allowDelete", true, who);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as XFetch | undefined,
    origin: readOrigin(own(options, "baseUrl")),
    timeoutMs,
    maxResults,
    maxPages,
    maxPostLength,
    readOnly,
    allowDelete
  };
}

/** A boolean option: absent means `fallback`; anything other than `true` or `false` throws without echoing the value. */
function readBoolean(options: XToolsOptions, key: "readOnly" | "allowDelete", fallback: boolean, who: string): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`${who}: ${key} must be true or false.`);
  return value;
}

function readOrigin(value: unknown): string {
  if (value === undefined) return X_API_BASE_URL;
  const problem = new TypeError("createXTools: baseUrl must be an https origin, or http on a loopback host, with no path, query or credentials.");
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

// ---------------------------------------------------------------------------------------------------------
// Tool helpers

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["social-content"], auth: [X_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["social-content"], auth: [X_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only; every value is length-checked before any pattern runs)

function invalid(tool: string, problem: string): XToolError {
  return new XToolError(`X ${tool} failed: ${problem}.`, "invalid_input");
}

function idValue(value: unknown, key: string, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 19 || !regExpTest(ID_PATTERN, value)) throw invalid(tool, `${key} must be an id of 1 to 19 digits`);
  return value;
}

function text(value: unknown, key: string, max: number, tool: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// Paging

async function listPosts(
  settings: Settings, tool: string, path: string, params: Query, input: JsonObject, context: ToolExecutionContext, minPage: number
): Promise<{ items: JsonObject[]; truncated: boolean; nextToken?: string }> {
  const requested = own(input, "maxResults");
  if (requested !== undefined && (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1)) throw invalid(tool, "maxResults must be a positive integer");
  const startToken = own(input, "nextToken");
  if (startToken !== undefined && (typeof startToken !== "string" || startToken.length > 512 || !regExpTest(CURSOR_PATTERN, startToken))) throw invalid(tool, "nextToken must be the nextToken of a previous page");
  const limit = Math.min((requested as number | undefined) ?? settings.maxResults, settings.maxResults);
  const items: JsonObject[] = [];
  let token = startToken as string | undefined;
  let chars = 0;
  for (let pages = 0; ; pages++) {
    if (pages >= settings.maxPages) return { items, truncated: true, ...(token === undefined ? {} : { nextToken: token }) };
    // X takes 10 to 100 per search page and 5 to 100 per timeline page; the page is cut to what is still wanted.
    const size = Math.min(X_MAX_RESULTS, Math.max(minPage, limit - items.length));
    const query: Query = [...params, ["max_results", String(size)], ["tweet.fields", POST_FIELDS]];
    if (token !== undefined) query.push([path.endsWith("/search/recent") ? "next_token" : "pagination_token", token]);
    const body = await xRequest(settings, tool, { method: "GET", path, query }, context);
    // X leaves `data` out of an empty page.
    const list = field(body, "data") ?? [];
    if (!Array.isArray(list)) throw new XToolError(`X ${tool} failed: the response is not a list.`, "invalid_response");
    const next = field(field(body, "meta"), "next_token");
    if (next !== undefined && (typeof next !== "string" || next.length > 512 || !regExpTest(CURSOR_PATTERN, next))) {
      throw new XToolError(`X ${tool} failed: the response holds an unusable page cursor.`, "invalid_response");
    }
    for (const raw of list) {
      const item = projectPost(raw);
      const length = JSON.stringify(item).length;
      // Cut inside a page: X's cursor points past the rest of this page, so handing it out would skip posts.
      if (items.length >= limit || chars + length > MAX_RESULT_CHARS) return { items, truncated: true };
      chars += length;
      items.push(item);
    }
    token = typeof next === "string" ? next : undefined;
    if (token === undefined) return { items, truncated: false };
    if (items.length >= limit) return { items, truncated: true, nextToken: token };
  }
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

interface Answer {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly reset: number | undefined;
}

async function resolveToken(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let token: unknown = settings.token;
  const getToken = settings.getToken;
  if (getToken !== undefined) {
    try {
      token = await settle(Promise.resolve().then(() => getToken()));
    } catch (error) {
      if (error instanceof XToolError) throw error;
      throw new XToolError(`X ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || token.length > 4096 || !regExpTest(TOKEN_PATTERN, token)) {
    throw new XToolError(`X ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function encodeQuery(query: Query): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

/** One request and its answer. Its own deadline covers the token lookup, the request and reading the answer. */
async function exchange(settings: Settings, tool: string, request: Request, outer: AbortSignal | undefined): Promise<Answer> {
  const fail = (problem: string, code: XToolErrorCode): XToolError => new XToolError(`X ${tool} failed: ${problem}`, code);
  const cancelled = (): boolean => outer?.aborted === true;
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): XToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as XFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, { method: request.method, headers, ...(body === undefined ? {} : { body }), signal })));
    const header = response.headers !== undefined && typeof response.headers.get === "function" ? response.headers.get("x-rate-limit-reset") : null;
    const reset = typeof header === "string" && header.length <= 12 && regExpTest(SECONDS_PATTERN, header) ? Number(header) : undefined;
    const answer = await settle(Promise.resolve().then(() => response.text()));
    return { status: response.status, ok: response.ok, text: answer, reset };
  } catch (error) {
    if (error instanceof XToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
}

function sleep(ms: number, outer: AbortSignal | undefined, tool: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const aborted = (): XToolError => new XToolError(`X ${tool} failed: the call was cancelled.`, "aborted");
    if (outer?.aborted === true) {
      reject(aborted());
      return;
    }
    const onAbort = (): void => { clearTimeout(timer); reject(aborted()); };
    const timer = setTimeout(() => { outer?.removeEventListener("abort", onAbort); resolve(); }, ms);
    outer?.addEventListener("abort", onAbort, { once: true });
  });
}

function codeFor(status: number): XToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function xRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  let answer = await exchange(settings, tool, request, outer);
  // A read that is rate limited waits until X says the limit resets, for at most 60 s, once; a write is never retried.
  if (answer.status === 429 && request.method === "GET" && answer.reset !== undefined) {
    await sleep(Math.min(Math.max(answer.reset * 1000 - Date.now(), 0), MAX_RETRY_WAIT_MS), outer, tool);
    answer = await exchange(settings, tool, request, outer);
  }
  let body: unknown;
  try {
    body = answer.text === "" ? undefined : JSON.parse(answer.text);
  } catch {
    body = undefined;
  }
  if (!answer.ok) {
    const raw = field(body, "title");
    const xCode = typeof raw === "string" && raw.length <= 40 && regExpTest(CODE_PATTERN, raw) ? raw : undefined;
    throw new XToolError(
      `X ${tool} failed: HTTP ${answer.status}${xCode === undefined ? "" : ` (${xCode})`}${answer.status === 429 && answer.reset !== undefined ? `, limit resets at ${answer.reset}` : ""}.`,
      codeFor(answer.status), answer.status, xCode, answer.status === 429 ? answer.reset : undefined
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new XToolError(`X ${tool} failed: the response is not a JSON object.`, "invalid_response", answer.status);
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function pickStrings(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (typeof v === "string") setOwn(out, key, v);
  }
  return out;
}

const METRIC_KEYS = ["like_count", "retweet_count", "reply_count", "quote_count", "bookmark_count", "impression_count", "followers_count", "following_count", "tweet_count", "listed_count"] as const;

function metrics(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, JsonValue> = {};
  for (const key of METRIC_KEYS) {
    const v = field(value, key);
    if (typeof v === "number" && Number.isFinite(v)) setOwn(out, key, v);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function projectPost(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pickStrings(value, ["id", "text", "author_id", "created_at", "conversation_id"]) };
  const counts = metrics(field(value, "public_metrics"));
  if (counts !== undefined) out.public_metrics = counts;
  const refs = field(value, "referenced_tweets");
  if (Array.isArray(refs)) out.referenced_posts = refs.slice(0, 10).map((ref) => pickStrings(ref, ["type", "id"]));
  return out;
}

function projectUser(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pickStrings(value, ["id", "name", "username", "created_at", "description"]) };
  if (field(value, "verified") === true || field(value, "verified") === false) out.verified = field(value, "verified") as boolean;
  const counts = metrics(field(value, "public_metrics"));
  if (counts !== undefined) out.public_metrics = counts;
  return out;
}
