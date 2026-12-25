/**
 * Native Jira Cloud and Linear tools: search issues, read an issue with its comments, and (behind approval) create
 * issues, comment, and move an issue to another status.
 *
 * - {@link createJiraTools} talks to the Jira Cloud REST API v3 of one site.
 * - {@link createLinearTools} talks to Linear's GraphQL API.
 *
 * Every read tool is `readOnly`, `openWorld` and `risk: "low"`; every write tool is `destructive`, `openWorld` and
 * `risk: "high"`, so the runtime asks the run's `approveTool` handler before it runs one and refuses it when there is
 * none. The credential is read when a request is made and sent only in its `Authorization` header: it is never part of
 * a tool's input, result, annotations or error, so traces and logs do not carry it. Errors are {@link JiraToolError} and
 * {@link LinearToolError}, with the HTTP status and the vendor's error code but none of the response text.
 */

import { ownField, regExpTest } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext } from "../types.js";

const capturedApply = Reflect.apply;
const capturedIsArray = Array.isArray;

/** How long one HTTP request may take, in milliseconds, unless `timeoutMs` says otherwise. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** The longest `timeoutMs`: a Node timer fires at once for a longer delay. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The default and highest page size: one search returns at most this many issues. */
const DEFAULT_MAX_RESULTS = 50;
const MAX_RESULTS_LIMIT = 100;
/** The default number of comments a get-issue tool returns, and the most it may ask for. */
const DEFAULT_COMMENTS = 10;
const MAX_COMMENTS = 50;
/** The default cap on one description or comment body, in characters. */
const DEFAULT_MAX_TEXT_CHARS = 4_000;
const LINEAR_ENDPOINT = "https://api.linear.app/graphql";
const JIRA_GATEWAY = "https://api.atlassian.com/ex/jira";
const CLOUD_ID = /^[A-Za-z0-9-]{1,64}$/u;
const JIRA_ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-[1-9][0-9]*$/u;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DATA_CLASSES = ["work-item", "person-name"];

/** Why a Jira or Linear tool call failed. */
export type IssueTrackerFailure =
  | "http"
  | "graphql"
  | "timeout"
  | "aborted"
  | "network"
  | "credentials"
  | "response"
  | "not_found"
  | "invalid_input";

/** A credential source: a fixed token, or a callback asked for one before each request. */
interface CredentialOptions {
  /** The token. Give this or `getToken`, not both. */
  readonly token?: string;
  /**
   * Called before each request for the token, so a rotating token is read when it is used. Give this or `token`,
   * not both. A callback that throws fails the call with reason `"credentials"`; its error text is not kept.
   */
  readonly getToken?: () => string | Promise<string>;
}

/** Transport and size limits shared by both factories. */
interface TransportOptions {
  /** The `fetch` to send requests with. Defaults to `globalThis.fetch`, read when each request is made. */
  readonly fetch?: typeof fetch;
  /** How long one HTTP request may take, in milliseconds, response body included. Defaults to 30000, at most 2147483647. */
  readonly timeoutMs?: number;
  /** The most issues one search returns, and the cap on a call's own limit. Defaults to 50, at most 100. */
  readonly maxResults?: number;
  /** The longest description or comment body a tool returns, in characters; longer text ends in `…`. Defaults to 4000. */
  readonly maxTextChars?: number;
}

/** Options for {@link createJiraTools}. */
export interface JiraToolsOptions extends CredentialOptions, TransportOptions {
  /**
   * The Jira Cloud site, such as `https://your-team.atlassian.net`. It must be `https`; plain `http` is accepted only
   * for a loopback host, such as a local stand-in.
   */
  readonly siteUrl: string;
  /**
   * The Atlassian account email. With it, the token is an API token and goes in a Basic header; without it, the token
   * is an OAuth 2.0 access token and goes in a Bearer header, which needs `cloudId`.
   */
  readonly email?: string;
  /**
   * The site's cloud id. With it, API requests go through Atlassian's gateway,
   * `https://api.atlassian.com/ex/jira/<cloudId>`, which OAuth 2.0 access tokens and scoped API tokens need; issue links
   * still use `siteUrl`. Required when `email` is not given.
   */
  readonly cloudId?: string;
}

/** Options for {@link createLinearTools}. */
export interface LinearToolsOptions extends CredentialOptions, TransportOptions {
  /**
   * How the token is sent: `"api-key"` (the default) sends a personal API key as the whole `Authorization` header,
   * and `"bearer"` sends an OAuth 2.0 access token as `Bearer <token>`.
   */
  readonly authScheme?: "api-key" | "bearer";
  /** The GraphQL endpoint. Defaults to `https://api.linear.app/graphql`. */
  readonly endpoint?: string;
}

/** Fields both error classes carry. */
interface IssueTrackerErrorDetails {
  readonly operation: string;
  readonly reason: IssueTrackerFailure;
  readonly status?: number;
  readonly available?: readonly string[];
}

/**
 * A failed Jira tool call. The message names the operation and the HTTP status; it never holds the token, the request,
 * the call's input or the response text. On a 400, `fields` lists the issue fields Jira rejected, by name only.
 */
export class JiraToolError extends Error {
  /** The tool's operation, such as `"search_issues"` or `"create_issue"`. */
  readonly operation: string;
  /** Why the call failed. */
  readonly reason: IssueTrackerFailure;
  /** The HTTP status, when Jira answered; `undefined` otherwise. */
  readonly status: number | undefined;
  /** The names of the fields Jira rejected, when it named any; `undefined` otherwise. */
  readonly fields: readonly string[] | undefined;
  /** On a `"not_found"` transition, the transition names the issue offers; `undefined` otherwise. Never in the message. */
  readonly available: readonly string[] | undefined;

  /** Builds the error; `details.fields` is copied. */
  constructor(message: string, details: IssueTrackerErrorDetails & { readonly fields?: readonly string[] }) {
    super(message);
    this.name = "JiraToolError";
    this.operation = details.operation;
    this.reason = details.reason;
    this.status = ownField(details, "status");
    const fields = ownField(details, "fields");
    this.fields = fields === undefined || fields.length === 0 ? undefined : Object.freeze([...fields]);
    const available = ownField(details, "available");
    this.available = available === undefined ? undefined : Object.freeze([...available]);
  }
}

/**
 * A failed Linear tool call. The message names the operation, the HTTP status and the first GraphQL error code; it never
 * holds the token, the request or Linear's error message text.
 */
export class LinearToolError extends Error {
  /** The tool's operation, such as `"search_issues"` or `"create_issue"`. */
  readonly operation: string;
  /** Why the call failed. */
  readonly reason: IssueTrackerFailure;
  /** The HTTP status, when Linear answered; `undefined` otherwise. */
  readonly status: number | undefined;
  /** The first GraphQL error's `extensions.code`, such as `"AUTHENTICATION_ERROR"`, when Linear sent one; `undefined` otherwise. */
  readonly code: string | undefined;
  /** On a `"not_found"` state name, the workflow state names of the issue's team; `undefined` otherwise. Never in the message. */
  readonly available: readonly string[] | undefined;

  /** Builds the error. */
  constructor(message: string, details: IssueTrackerErrorDetails & { readonly code?: string }) {
    super(message);
    this.name = "LinearToolError";
    this.operation = details.operation;
    this.reason = details.reason;
    this.status = ownField(details, "status");
    this.code = ownField(details, "code");
    const available = ownField(details, "available");
    this.available = available === undefined ? undefined : Object.freeze([...available]);
  }
}

type Vendor = "Jira" | "Linear";
type ErrorFactory = (message: string, details: IssueTrackerErrorDetails & { readonly fields?: readonly string[]; readonly code?: string }) => Error;

interface Client {
  readonly vendor: Vendor;
  readonly fail: ErrorFactory;
  readonly authorization: (operation: string) => Promise<string>;
  readonly fetch: typeof fetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxTextChars: number;
}

interface HttpRequest {
  readonly operation: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly body?: JsonValue;
  readonly signal: AbortSignal | undefined;
}

interface HttpAnswer {
  readonly status: number;
  readonly json: unknown;
}

/**
 * The Jira Cloud tools for one site:
 *
 * | Tool | Does | Annotations |
 * | --- | --- | --- |
 * | `jira_search_issues` | JQL search (`POST /rest/api/3/search/jql`), one page, with a `nextPageToken` | read, low |
 * | `jira_get_issue` | One issue with its newest comments | read, low |
 * | `jira_create_issue` | Creates an issue in a project | destructive, high |
 * | `jira_add_comment` | Adds a comment to an issue | destructive, high |
 * | `jira_transition_issue` | Moves an issue through a workflow transition, by name or id | destructive, high |
 *
 * Descriptions and comments are converted between plain text and Atlassian document format. A search returns at most
 * `maxResults` issues (default 50, at most 100) and a get returns at most 50 comments.
 *
 * @throws TypeError when `siteUrl` is not an `https` URL (or `http` on a loopback host), when neither or both of
 * `token` and `getToken` are given, or when neither `email` nor `cloudId` is given.
 */
export function createJiraTools(options: JiraToolsOptions): ToolDefinition[] {
  const site = siteBase(ownField(options, "siteUrl"), "createJiraTools", "siteUrl");
  const token = credentialSource(options, "createJiraTools");
  const email = optionalString(ownField(options, "email"), "createJiraTools", "email");
  const cloudId = optionalString(ownField(options, "cloudId"), "createJiraTools", "cloudId");
  if (cloudId !== undefined && !regExpTest(CLOUD_ID, cloudId)) throw new TypeError("createJiraTools: cloudId must be a site's cloud id (letters, digits and dashes).");
  if (email === undefined && cloudId === undefined) throw new TypeError("createJiraTools: an OAuth 2.0 token (no email) needs cloudId.");
  const apiBase = cloudId === undefined ? site : `${JIRA_GATEWAY}/${cloudId}`;
  const client = buildClient("Jira", options, (message, details) => new JiraToolError(message, details), async () => {
    const value = await token();
    return email === undefined ? `Bearer ${value}` : `Basic ${Buffer.from(`${email}:${value}`, "utf8").toString("base64")}`;
  });
  const auth: ToolAuthRequirement = email === undefined
    ? { type: "http", scheme: "bearer", description: "A Jira Cloud OAuth 2.0 access token." }
    : { type: "http", scheme: "basic", description: "An Atlassian account email and API token." };
  const browse = (key: string): string => `${site}/browse/${encodeURIComponent(key)}`;
  const api = (path: string): string => `${apiBase}/rest/api/3${path}`;

  return [
    {
      name: "jira_search_issues",
      description: "Search Jira issues with a JQL query. Returns one page of issues (key, summary, status, assignee, priority, type, updated, url) and a nextPageToken when there are more.",
      inputSchema: objectSchema({
        jql: { type: "string", minLength: 1, description: "The JQL query, such as `project = OPS AND status != Done ORDER BY updated DESC`." },
        maxResults: { type: "integer", minimum: 1, maximum: client.maxResults, description: `How many issues to return; at most ${client.maxResults}.` },
        nextPageToken: { type: "string", description: "The nextPageToken of the previous page, to read the next one." }
      }, ["jql"]),
      annotations: readAnnotations("Search Jira issues", auth),
      execute: async (input, context) => {
        const operation = "search_issues";
        const jql = requiredString(client, operation, input, "jql");
        const nextPageToken = optionalInputString(client, operation, input, "nextPageToken");
        const body: JsonObject = {
          jql,
          maxResults: pageSize(client, operation, input, "maxResults"),
          fields: ["summary", "status", "assignee", "priority", "issuetype", "updated"]
        };
        if (nextPageToken !== undefined) body.nextPageToken = nextPageToken;
        const answer = await send(client, { operation, method: "POST", url: api("/search/jql"), body, signal: signalOf(context) });
        const issues = list(field(answer.json, "issues")).map((issue): JsonValue => {
          const key = text(field(issue, "key"));
          const fields = field(issue, "fields");
          return {
            key,
            summary: text(field(fields, "summary")),
            status: nameOf(field(fields, "status"), "name"),
            assignee: nameOf(field(fields, "assignee"), "displayName"),
            priority: nameOf(field(fields, "priority"), "name"),
            type: nameOf(field(fields, "issuetype"), "name"),
            updated: text(field(fields, "updated")),
            url: key === null ? null : browse(key)
          };
        });
        const next = text(field(answer.json, "nextPageToken"));
        const result: JsonObject = { issues };
        if (next !== null && field(answer.json, "isLast") !== true) result.nextPageToken = next;
        return result;
      }
    },
    {
      name: "jira_get_issue",
      description: "Read one Jira issue by key: summary, description, status, people, priority, labels, dates and its newest comments as plain text.",
      inputSchema: objectSchema({
        issueKey: { type: "string", pattern: JIRA_ISSUE_KEY.source, description: "The issue key, such as `OPS-7`." },
        maxComments: { type: "integer", minimum: 0, maximum: MAX_COMMENTS, description: `How many of the newest comments to return; default ${DEFAULT_COMMENTS}, at most ${MAX_COMMENTS}.` }
      }, ["issueKey"]),
      annotations: readAnnotations("Read a Jira issue", auth),
      execute: async (input, context) => {
        const operation = "get_issue";
        const key = issueKey(client, operation, input);
        const comments = commentCount(client, operation, input);
        const signal = signalOf(context);
        const fields = "summary,description,status,assignee,reporter,priority,issuetype,labels,created,updated";
        const issue = await send(client, { operation, method: "GET", url: `${api(`/issue/${encodeURIComponent(key)}`)}?fields=${fields}`, signal });
        const found = field(issue.json, "fields");
        const result: JsonObject = {
          key: text(field(issue.json, "key")) ?? key,
          summary: text(field(found, "summary")),
          description: capText(client, adfToText(field(found, "description"))),
          status: nameOf(field(found, "status"), "name"),
          assignee: nameOf(field(found, "assignee"), "displayName"),
          reporter: nameOf(field(found, "reporter"), "displayName"),
          priority: nameOf(field(found, "priority"), "name"),
          type: nameOf(field(found, "issuetype"), "name"),
          labels: list(field(found, "labels")).filter((label): label is string => typeof label === "string"),
          created: text(field(found, "created")),
          updated: text(field(found, "updated")),
          url: browse(key)
        };
        if (comments === 0) return { ...result, comments: [] };
        const query = new URLSearchParams({ maxResults: String(comments), orderBy: "-created" });
        const page = await send(client, { operation, method: "GET", url: `${api(`/issue/${encodeURIComponent(key)}/comment`)}?${query.toString()}`, signal });
        const total = field(page.json, "total");
        return {
          ...result,
          comments: list(field(page.json, "comments")).slice(0, comments).map((comment): JsonValue => ({
            id: text(field(comment, "id")),
            author: nameOf(field(comment, "author"), "displayName"),
            created: text(field(comment, "created")),
            body: capText(client, adfToText(field(comment, "body")))
          })),
          ...(typeof total === "number" ? { commentsTotal: total } : {})
        };
      }
    },
    {
      name: "jira_create_issue",
      description: "Create a Jira issue in a project. Needs approval. Returns the new issue's key and URL.",
      inputSchema: objectSchema({
        projectKey: { type: "string", minLength: 1, description: "The project key, such as `OPS`." },
        summary: { type: "string", minLength: 1, description: "The issue's one-line summary." },
        issueType: { type: "string", minLength: 1, description: "The issue type's name, such as `Task`, `Bug` or `Story`. Defaults to `Task`." },
        description: { type: "string", description: "The description, as plain text; each line becomes a paragraph." },
        labels: { type: "array", items: { type: "string", minLength: 1 }, description: "Labels to set." }
      }, ["projectKey", "summary"]),
      annotations: writeAnnotations("Create a Jira issue", auth),
      execute: async (input, context) => {
        const operation = "create_issue";
        const fields: JsonObject = {
          project: { key: requiredString(client, operation, input, "projectKey") },
          summary: requiredString(client, operation, input, "summary"),
          issuetype: { name: optionalInputString(client, operation, input, "issueType") ?? "Task" }
        };
        const description = optionalInputString(client, operation, input, "description");
        if (description !== undefined) fields.description = textToAdf(description);
        const labels = stringList(client, operation, input, "labels");
        if (labels !== undefined) fields.labels = labels;
        const answer = await send(client, { operation, method: "POST", url: api("/issue"), body: { fields }, signal: signalOf(context) });
        const key = text(field(answer.json, "key"));
        if (key === null) throw unexpected(client, operation, answer.status);
        return { key, id: text(field(answer.json, "id")), url: browse(key) };
      }
    },
    {
      name: "jira_add_comment",
      description: "Add a comment to a Jira issue. Needs approval.",
      inputSchema: objectSchema({
        issueKey: { type: "string", pattern: JIRA_ISSUE_KEY.source, description: "The issue key, such as `OPS-7`." },
        body: { type: "string", minLength: 1, description: "The comment, as plain text; each line becomes a paragraph." }
      }, ["issueKey", "body"]),
      annotations: writeAnnotations("Comment on a Jira issue", auth),
      execute: async (input, context) => {
        const operation = "add_comment";
        const key = issueKey(client, operation, input);
        const body = textToAdf(requiredString(client, operation, input, "body"));
        const answer = await send(client, { operation, method: "POST", url: api(`/issue/${encodeURIComponent(key)}/comment`), body: { body }, signal: signalOf(context) });
        return { issueKey: key, commentId: text(field(answer.json, "id")), created: text(field(answer.json, "created")) };
      }
    },
    {
      name: "jira_transition_issue",
      description: "Move a Jira issue to another status through one of its workflow transitions, named (case-insensitive) or by id. Needs approval.",
      inputSchema: objectSchema({
        issueKey: { type: "string", pattern: JIRA_ISSUE_KEY.source, description: "The issue key, such as `OPS-7`." },
        transition: { type: "string", minLength: 1, description: "The transition's name, such as `Done`, or its id." }
      }, ["issueKey", "transition"]),
      annotations: writeAnnotations("Transition a Jira issue", auth),
      execute: async (input, context) => {
        const operation = "transition_issue";
        const key = issueKey(client, operation, input);
        const wanted = requiredString(client, operation, input, "transition");
        const signal = signalOf(context);
        const url = api(`/issue/${encodeURIComponent(key)}/transitions`);
        const available = list(field((await send(client, { operation, method: "GET", url, signal })).json, "transitions"));
        const lower = wanted.toLowerCase();
        const chosen = available.find((entry) => text(field(entry, "id")) === wanted)
          ?? available.find((entry) => text(field(entry, "name"))?.toLowerCase() === lower);
        const id = chosen === undefined ? null : text(field(chosen, "id"));
        if (chosen === undefined || id === null) {
          const names = available.map((entry) => text(field(entry, "name"))).filter((name): name is string => name !== null);
          throw client.fail(`Jira ${operation} failed: no matching transition.`, { operation, reason: "not_found", available: names });
        }
        await send(client, { operation, method: "POST", url, body: { transition: { id } }, signal });
        return { issueKey: key, transition: { id, name: text(field(chosen, "name")) }, status: nameOf(field(chosen, "to"), "name") };
      }
    }
  ];
}

/**
 * The Linear tools:
 *
 * | Tool | Does | Annotations |
 * | --- | --- | --- |
 * | `linear_search_issues` | Full-text issue search (`searchIssues`), one page, with an `endCursor` | read, low |
 * | `linear_get_issue` | One issue, by id or identifier such as `ENG-12`, with its comments | read, low |
 * | `linear_create_issue` | Creates an issue in a team (`issueCreate`) | destructive, high |
 * | `linear_add_comment` | Adds a comment to an issue (`commentCreate`) | destructive, high |
 * | `linear_update_issue_state` | Moves an issue to a workflow state, by state id or name (`issueUpdate`) | destructive, high |
 *
 * A search returns at most `maxResults` issues (default 50, at most 100) and a get returns at most 50 comments.
 *
 * @throws TypeError when neither or both of `token` and `getToken` are given, or `endpoint` is not an `https` URL
 * (or `http` on a loopback host).
 */
export function createLinearTools(options: LinearToolsOptions = {}): ToolDefinition[] {
  const endpointOption = ownField(options, "endpoint");
  const endpoint = endpointOption === undefined ? LINEAR_ENDPOINT : siteBase(endpointOption, "createLinearTools", "endpoint");
  const schemeOption = ownField(options, "authScheme");
  if (schemeOption !== undefined && schemeOption !== "api-key" && schemeOption !== "bearer") {
    throw new TypeError("createLinearTools: authScheme must be \"api-key\" or \"bearer\".");
  }
  const bearer = schemeOption === "bearer";
  const token = credentialSource(options, "createLinearTools");
  const client = buildClient("Linear", options, (message, details) => new LinearToolError(message, details), async () => {
    const value = await token();
    return bearer ? `Bearer ${value}` : value;
  });
  const auth: ToolAuthRequirement = bearer
    ? { type: "oauth2", description: "A Linear OAuth 2.0 access token." }
    : { type: "apiKey", location: "header", name: "Authorization", description: "A Linear personal API key." };
  const graphql = async (operation: string, query: string, variables: JsonObject, context: ToolExecutionContext, root: string): Promise<unknown> => {
    const answer = await send(client, { operation, method: "POST", url: endpoint, body: { query, variables }, signal: signalOf(context) });
    const errors = list(field(answer.json, "errors"));
    if (errors.length > 0) {
      const code = text(field(field(errors[0], "extensions"), "code"));
      throw client.fail(`Linear ${operation} failed: GraphQL error${code === null ? "" : ` ${code}`}.`, {
        operation, reason: "graphql", status: answer.status, ...(code === null ? {} : { code })
      });
    }
    const data = field(field(answer.json, "data"), root);
    if (data === undefined || data === null) throw unexpected(client, operation, answer.status);
    return data;
  };
  const mutated = (operation: string, payload: unknown, key: string, status = 200): unknown => {
    const node = field(payload, key);
    if (field(payload, "success") !== true || node === undefined || node === null) {
      throw client.fail(`Linear ${operation} failed: Linear reported no success.`, { operation, reason: "response", status });
    }
    return node;
  };

  return [
    {
      name: "linear_search_issues",
      description: "Search Linear issues by text. Returns one page of issues (id, identifier, title, state, assignee, priority, url, updatedAt) and an endCursor when there are more.",
      inputSchema: objectSchema({
        query: { type: "string", minLength: 1, description: "The search text." },
        first: { type: "integer", minimum: 1, maximum: client.maxResults, description: `How many issues to return; at most ${client.maxResults}.` },
        after: { type: "string", description: "The endCursor of the previous page, to read the next one." }
      }, ["query"]),
      annotations: readAnnotations("Search Linear issues", auth),
      execute: async (input, context) => {
        const operation = "search_issues";
        const variables: JsonObject = { term: requiredString(client, operation, input, "query"), first: pageSize(client, operation, input, "first") };
        const after = optionalInputString(client, operation, input, "after");
        if (after !== undefined) variables.after = after;
        const page = await graphql(operation, `query SearchIssues($term: String!, $first: Int, $after: String) {
  searchIssues(term: $term, first: $first, after: $after) {
    nodes { id identifier title state { name } assignee { name } priorityLabel url updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`, variables, context, "searchIssues");
        const issues = list(field(page, "nodes")).map((issue): JsonValue => ({
          id: text(field(issue, "id")),
          identifier: text(field(issue, "identifier")),
          title: text(field(issue, "title")),
          state: nameOf(field(issue, "state"), "name"),
          assignee: nameOf(field(issue, "assignee"), "name"),
          priority: text(field(issue, "priorityLabel")),
          url: text(field(issue, "url")),
          updatedAt: text(field(issue, "updatedAt"))
        }));
        const info = field(page, "pageInfo");
        const cursor = text(field(info, "endCursor"));
        const result: JsonObject = { issues };
        if (field(info, "hasNextPage") === true && cursor !== null) result.endCursor = cursor;
        return result;
      }
    },
    {
      name: "linear_get_issue",
      description: "Read one Linear issue by id or identifier (such as `ENG-12`): title, description, state, assignee, priority, team, dates and its comments.",
      inputSchema: objectSchema({
        issueId: { type: "string", minLength: 1, description: "The issue's id, or its identifier such as `ENG-12`." },
        maxComments: { type: "integer", minimum: 0, maximum: MAX_COMMENTS, description: `How many comments to return; default ${DEFAULT_COMMENTS}, at most ${MAX_COMMENTS}.` }
      }, ["issueId"]),
      annotations: readAnnotations("Read a Linear issue", auth),
      execute: async (input, context) => {
        const operation = "get_issue";
        const id = requiredString(client, operation, input, "issueId");
        const issue = await graphql(operation, `query GetIssue($id: String!, $commentsFirst: Int) {
  issue(id: $id) {
    id identifier title description state { name } assignee { name } priorityLabel team { key }
    url createdAt updatedAt
    comments(first: $commentsFirst) { nodes { id body createdAt user { name } } }
  }
}`, { id, commentsFirst: commentCount(client, operation, input) }, context, "issue");
        return {
          id: text(field(issue, "id")),
          identifier: text(field(issue, "identifier")),
          title: text(field(issue, "title")),
          description: capText(client, text(field(issue, "description"))),
          state: nameOf(field(issue, "state"), "name"),
          assignee: nameOf(field(issue, "assignee"), "name"),
          priority: text(field(issue, "priorityLabel")),
          team: nameOf(field(issue, "team"), "key"),
          url: text(field(issue, "url")),
          createdAt: text(field(issue, "createdAt")),
          updatedAt: text(field(issue, "updatedAt")),
          comments: list(field(field(issue, "comments"), "nodes")).map((comment): JsonValue => ({
            id: text(field(comment, "id")),
            author: nameOf(field(comment, "user"), "name"),
            createdAt: text(field(comment, "createdAt")),
            body: capText(client, text(field(comment, "body")))
          }))
        };
      }
    },
    {
      name: "linear_create_issue",
      description: "Create a Linear issue in a team. Needs approval. Returns the new issue's id, identifier and URL.",
      inputSchema: objectSchema({
        teamId: { type: "string", minLength: 1, description: "The team's id." },
        title: { type: "string", minLength: 1, description: "The issue's title." },
        description: { type: "string", description: "The description, in Markdown." },
        priority: { type: "integer", minimum: 0, maximum: 4, description: "0 no priority, 1 urgent, 2 high, 3 medium, 4 low." }
      }, ["teamId", "title"]),
      annotations: writeAnnotations("Create a Linear issue", auth),
      execute: async (input, context) => {
        const operation = "create_issue";
        const issueInput: JsonObject = {
          teamId: requiredString(client, operation, input, "teamId"),
          title: requiredString(client, operation, input, "title")
        };
        const description = optionalInputString(client, operation, input, "description");
        if (description !== undefined) issueInput.description = description;
        const priority = ownField(input, "priority");
        if (priority !== undefined) {
          if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 4) throw invalid(client, operation, "priority must be an integer from 0 to 4");
          issueInput.priority = priority;
        }
        const payload = await graphql(operation, `mutation CreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`, { input: issueInput }, context, "issueCreate");
        const issue = mutated(operation, payload, "issue");
        return { id: text(field(issue, "id")), identifier: text(field(issue, "identifier")), url: text(field(issue, "url")) };
      }
    },
    {
      name: "linear_add_comment",
      description: "Add a comment to a Linear issue. Needs approval.",
      inputSchema: objectSchema({
        issueId: { type: "string", minLength: 1, description: "The issue's id, as linear_search_issues or linear_get_issue returns it." },
        body: { type: "string", minLength: 1, description: "The comment, in Markdown." }
      }, ["issueId", "body"]),
      annotations: writeAnnotations("Comment on a Linear issue", auth),
      execute: async (input, context) => {
        const operation = "add_comment";
        const issueId = requiredString(client, operation, input, "issueId");
        const payload = await graphql(operation, `mutation AddComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id createdAt } }
}`, { input: { issueId, body: requiredString(client, operation, input, "body") } }, context, "commentCreate");
        const comment = mutated(operation, payload, "comment");
        return { issueId, commentId: text(field(comment, "id")), createdAt: text(field(comment, "createdAt")) };
      }
    },
    {
      name: "linear_update_issue_state",
      description: "Move a Linear issue to another workflow state, by the state's id or its name in the issue's team (case-insensitive). Needs approval.",
      inputSchema: objectSchema({
        issueId: { type: "string", minLength: 1, description: "The issue's id, or its identifier such as `ENG-12`." },
        stateId: { type: "string", minLength: 1, description: "The workflow state's id. Give this or stateName." },
        stateName: { type: "string", minLength: 1, description: "The workflow state's name, such as `Done`. Give this or stateId." }
      }, ["issueId"]),
      annotations: writeAnnotations("Change a Linear issue's state", auth),
      execute: async (input, context) => {
        const operation = "update_issue_state";
        const id = requiredString(client, operation, input, "issueId");
        const stateIdInput = optionalInputString(client, operation, input, "stateId");
        const stateName = optionalInputString(client, operation, input, "stateName");
        if ((stateIdInput === undefined) === (stateName === undefined)) throw invalid(client, operation, "give exactly one of stateId and stateName");
        let stateId = stateIdInput;
        if (stateId === undefined && stateName !== undefined) {
          const issue = await graphql(operation, `query IssueStates($id: String!) {
  issue(id: $id) { team { states { nodes { id name } } } }
}`, { id }, context, "issue");
          const states = list(field(field(field(issue, "team"), "states"), "nodes"));
          const lower = stateName.toLowerCase();
          const match = states.find((state) => text(field(state, "name"))?.toLowerCase() === lower);
          stateId = match === undefined ? undefined : text(field(match, "id")) ?? undefined;
          if (stateId === undefined) {
            const names = states.map((state) => text(field(state, "name"))).filter((name): name is string => name !== null);
            throw client.fail(`Linear ${operation} failed: no matching workflow state.`, { operation, reason: "not_found", available: names });
          }
        }
        const payload = await graphql(operation, `mutation UpdateIssueState($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { id identifier state { name } } }
}`, { id, input: { stateId: stateId ?? "" } }, context, "issueUpdate");
        const issue = mutated(operation, payload, "issue");
        return { id: text(field(issue, "id")), identifier: text(field(issue, "identifier")), state: nameOf(field(issue, "state"), "name") };
      }
    }
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Options

function buildClient(
  vendor: Vendor,
  options: TransportOptions,
  fail: ErrorFactory,
  header: () => Promise<string>
): Client {
  const factory = vendor === "Jira" ? "createJiraTools" : "createLinearTools";
  const fetchOption = ownField(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError(`${factory}: fetch must be a function.`);
  const timeoutMs = positiveInteger(ownField(options, "timeoutMs"), DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, factory, "timeoutMs");
  const maxResults = positiveInteger(ownField(options, "maxResults"), DEFAULT_MAX_RESULTS, MAX_RESULTS_LIMIT, factory, "maxResults");
  const maxTextChars = positiveInteger(ownField(options, "maxTextChars"), DEFAULT_MAX_TEXT_CHARS, Number.MAX_SAFE_INTEGER, factory, "maxTextChars");
  return {
    vendor,
    fail,
    fetch: fetchOption,
    timeoutMs,
    maxResults,
    maxTextChars,
    authorization: async (operation) => {
      try {
        return await header();
      } catch (error) {
        if (error instanceof JiraToolError || error instanceof LinearToolError) throw error;
        throw fail(`${vendor} ${operation} failed: the credentials callback failed.`, { operation, reason: "credentials" });
      }
    }
  };
}

/** The token source, checked: exactly one of `token` and `getToken`; a callback's answer must be a non-empty string. */
function credentialSource(options: CredentialOptions, factory: string): () => Promise<string> {
  const token = ownField(options, "token");
  const getToken = ownField(options, "getToken");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError(`${factory}: give exactly one of token and getToken.`);
  if (token !== undefined) {
    if (typeof token !== "string" || token.length === 0) throw new TypeError(`${factory}: token must be a non-empty string.`);
    return async () => token;
  }
  if (typeof getToken !== "function") throw new TypeError(`${factory}: getToken must be a function.`);
  return async () => {
    const value: unknown = await capturedApply(getToken, undefined, []);
    if (typeof value !== "string" || value.length === 0) throw new TypeError("getToken returned no token.");
    return value;
  };
}

/** A base URL with no trailing slash: `https`, or `http` on a loopback host. The value is never echoed. */
function siteBase(value: unknown, factory: string, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${factory}: ${name} must be a URL string.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${factory}: ${name} is not a valid URL.`);
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!secure) throw new TypeError(`${factory}: ${name} must use https (http only for a loopback host).`);
  if (url.username !== "" || url.password !== "") throw new TypeError(`${factory}: ${name} must not hold credentials.`);
  // A bare "?" or "#" leaves url.search and url.hash empty, so the raw value is checked too.
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) throw new TypeError(`${factory}: ${name} must not have a query or fragment.`);
  return url.href.replace(/\/+$/u, "");
}

function optionalString(value: unknown, factory: string, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${factory}: ${name} must be a non-empty string.`);
  return value;
}

function positiveInteger(value: unknown, fallback: number, max: number, factory: string, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`${factory}: ${name} must be an integer from 1 to ${max}.`);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------------------
// Tool inputs

function invalid(client: Client, operation: string, detail: string): Error {
  return client.fail(`${client.vendor} ${operation} failed: ${detail}.`, { operation, reason: "invalid_input" });
}

function requiredString(client: Client, operation: string, input: JsonObject, name: string): string {
  const value = ownField(input, name);
  if (typeof value !== "string" || value.trim().length === 0) throw invalid(client, operation, `${name} must be a non-empty string`);
  return value;
}

function optionalInputString(client: Client, operation: string, input: JsonObject, name: string): string | undefined {
  const value = ownField(input, name);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(client, operation, `${name} must be a string`);
  return value.length === 0 ? undefined : value;
}

function stringList(client: Client, operation: string, input: JsonObject, name: string): string[] | undefined {
  const value = ownField(input, name);
  if (value === undefined || value === null) return undefined;
  if (!capturedIsArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0)) {
    throw invalid(client, operation, `${name} must be a list of non-empty strings`);
  }
  return [...(value as string[])];
}

function issueKey(client: Client, operation: string, input: JsonObject): string {
  const value = ownField(input, "issueKey");
  if (typeof value !== "string" || !regExpTest(JIRA_ISSUE_KEY, value)) throw invalid(client, operation, "issueKey must be an issue key such as OPS-7");
  return value;
}

/** The page size a call asks for, capped at the factory's `maxResults`; the cap when the call names none. */
function pageSize(client: Client, operation: string, input: JsonObject, name: string): number {
  const value = ownField(input, name);
  if (value === undefined || value === null) return client.maxResults;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw invalid(client, operation, `${name} must be a whole number of at least 1`);
  return Math.min(value, client.maxResults);
}

function commentCount(client: Client, operation: string, input: JsonObject): number {
  const value = ownField(input, "maxComments");
  if (value === undefined || value === null) return DEFAULT_COMMENTS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw invalid(client, operation, "maxComments must be a whole number");
  return Math.min(value, MAX_COMMENTS);
}

function signalOf(context: ToolExecutionContext | undefined): AbortSignal | undefined {
  if (context === undefined || context === null) return undefined;
  const signal = ownField(context, "signal");
  return signal instanceof AbortSignal ? signal : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP

/**
 * Sends one request with the credential in its `Authorization` header, under the client's timeout and the run's abort
 * signal, and parses the JSON answer. A non-2xx answer fails with its status (and, for Jira, the rejected field names;
 * for Linear, the first GraphQL error code), never its text.
 */
async function send(client: Client, request: HttpRequest): Promise<HttpAnswer> {
  const { operation } = request;
  const prefix = `${client.vendor} ${operation}`;
  if (aborted(request.signal)) throw client.fail(`${prefix} was aborted.`, { operation, reason: "aborted" });
  // The timer and the run's signal cover the whole call: reading the credential, the request and its body.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, client.timeoutMs);
  const onAbort = (): void => controller.abort();
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const failure = (): Error => timedOut
    ? client.fail(`${prefix} timed out after ${client.timeoutMs} ms.`, { operation, reason: "timeout" })
    : aborted(request.signal)
      ? client.fail(`${prefix} was aborted.`, { operation, reason: "aborted" })
      : client.fail(`${prefix} failed: network error.`, { operation, reason: "network" });
  try {
    let authorization: string;
    try {
      authorization = await untilAborted(client.authorization(operation), controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw failure();
      throw error;
    }
    const headers: Record<string, string> = { accept: "application/json", authorization };
    if (request.body !== undefined) headers["content-type"] = "application/json";
    const fetchImpl = client.fetch ?? globalThis.fetch;
    const init: RequestInit = { method: request.method, headers, signal: controller.signal };
    if (request.body !== undefined) init.body = JSON.stringify(request.body);
    let response: Response;
    try {
      // Raced against the signal too, so a fetch that ignores it still stops at the deadline.
      response = await untilAborted(capturedApply(fetchImpl, globalThis, [request.url, init]) as Promise<Response>, controller.signal);
    } catch {
      throw failure();
    }
    let raw: string;
    try {
      raw = await untilAborted(response.text(), controller.signal);
    } catch {
      throw failure();
    }
    let json: unknown = null;
    let parsed = true;
    if (raw.trim().length > 0) {
      try {
        json = JSON.parse(raw) as unknown;
      } catch {
        parsed = false;
      }
    }
    if (!response.ok) {
      const details: IssueTrackerErrorDetails & { fields?: readonly string[]; code?: string } = { operation, reason: "http", status: response.status };
      if (client.vendor === "Jira") {
        const rejected = field(json, "errors");
        if (isRecord(rejected)) details.fields = Object.keys(rejected);
      } else {
        const code = text(field(field(list(field(json, "errors"))[0], "extensions"), "code"));
        if (code !== null) details.code = code;
      }
      throw client.fail(`${prefix} failed: HTTP ${response.status}${details.code === undefined ? "" : ` ${details.code}`}.`, details);
    }
    if (!parsed) throw unexpected(client, operation, response.status);
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
  }
}

/** `promise`, or a rejection as soon as `signal` fires; the listener is removed either way. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

/** Whether the run's signal has fired; a function so a check after an `await` is not narrowed away. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function unexpected(client: Client, operation: string, status: number): Error {
  return client.fail(`${client.vendor} ${operation} failed: unexpected response (HTTP ${status}).`, { operation, reason: "response", status });
}

// ---------------------------------------------------------------------------------------------------------------------
// Response projection: every vendor value is read as an own property, and anything of the wrong type reads as absent.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !capturedIsArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function list(value: unknown): unknown[] {
  return capturedIsArray(value) ? value : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nameOf(value: unknown, key: string): string | null {
  return text(field(value, key));
}

function capText(client: Client, value: string | null): string | null {
  if (value === null || value.length <= client.maxTextChars) return value;
  return `${textStart(value, client.maxTextChars)}…`;
}

/** Plain text as an Atlassian document: one paragraph per line. */
function textToAdf(value: string): JsonObject {
  return {
    type: "doc",
    version: 1,
    content: value.split(/\r?\n/u).map((line): JsonValue => line.length === 0
      ? { type: "paragraph", content: [] }
      : { type: "paragraph", content: [{ type: "text", text: line }] })
  };
}

const ADF_BLOCKS = new Set(["paragraph", "heading", "blockquote", "codeBlock", "listItem", "rule", "panel", "tableRow", "mediaSingle"]);

/** An Atlassian document as plain text: block nodes on their own lines, mentions and emoji by their text. */
function adfToText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (!isRecord(value)) return null;
  const lines: string[] = [];
  let current = "";
  const flush = (): void => {
    lines.push(current);
    current = "";
  };
  const visit = (node: unknown, depth: number): void => {
    if (!isRecord(node) || depth > 64) return;
    const type = text(field(node, "type"));
    if (type === "text") {
      current += text(field(node, "text")) ?? "";
      return;
    }
    if (type === "hardBreak") {
      flush();
      return;
    }
    const attrs = field(node, "attrs");
    if (type === "mention") current += text(field(attrs, "text")) ?? "";
    else if (type === "emoji") current += text(field(attrs, "text")) ?? text(field(attrs, "shortName")) ?? "";
    else if (type === "inlineCard") current += text(field(attrs, "url")) ?? "";
    const block = type !== null && ADF_BLOCKS.has(type);
    if (block && current.length > 0) flush();
    for (const child of list(field(node, "content"))) visit(child, depth + 1);
    if (block) flush();
  };
  visit(value, 0);
  if (current.length > 0) flush();
  return lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

// ---------------------------------------------------------------------------------------------------------------------
// Tool shapes

function objectSchema(properties: Record<string, JsonObject>, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string, auth: ToolAuthRequirement): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", auth: [auth], dataClasses: [...DATA_CLASSES] };
}

function writeAnnotations(title: string, auth: ToolAuthRequirement): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk: "high", auth: [auth], dataClasses: [...DATA_CLASSES] };
}
import { textStart } from "../society-text-cut.js";
