/**
 * Native Vercel connector: tools an agent uses to read projects, deployments, deployment events and
 * environment variable names, and, behind approval, to redeploy, promote, cancel and delete deployments.
 *
 * Every request goes to `https://api.vercel.com` (pinned) with a Vercel access token in the `Authorization`
 * header only. The token does not appear in a URL, a body, a tool result, an error or a trace. Errors carry the HTTP
 * status and Vercel's machine error code, without the response body or message. Results are allowlist projections:
 * environment variable values, deploy hooks, protection settings, `meta` and similar fields are not returned,
 * and the decrypted-value endpoint is not called.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"` or `"critical"`, so
 * the runtime asks the `approveTool` handler before each call and refuses the call when there is none. Delete tools
 * are present unless `allowDelete` is `false` or `readOnly` is `true`.
 *
 * Caps: list tools return at most `maxResults` records (default 25, at most {@link VERCEL_MAX_RESULTS}) across at
 * most `maxPages` pages (default 10); a deployment events call returns at most 200 events, 1,000 characters per line
 * and 64 KiB of text; an environment name listing returns at most 200 names; any result is cut to whole records
 * within 256 KiB of UTF-8 JSON and marked `truncated`.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** The most records one list call returns, whatever `maxResults` or the model's `limit` asks for. */
export const VERCEL_MAX_RESULTS = 100;

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const VERCEL_DEFAULT_TIMEOUT_MS = 30_000;

const API_BASE = "https://api.vercel.com";
const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_LIST_LIMIT = 20;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_ENV_NAMES = 200;
const MAX_EVENTS = 200;
const DEFAULT_EVENTS = 100;
const MAX_EVENT_LINE = 1_000;
const MAX_EVENT_TEXT = 64 * 1024;
const MAX_ERROR_MESSAGE = 500;
const MAX_RESULT_BYTES = 256 * 1024;
const DEPLOYMENT_STATES = ["BUILDING", "ERROR", "INITIALIZING", "QUEUED", "READY", "CANCELED", "BLOCKED"] as const;
const LIST_TARGETS = ["production", "preview"] as const;
const ENV_TARGETS = ["production", "preview", "development"] as const;
const DIRECTIONS = ["backward", "forward"] as const;

/** The names of the tools {@link createVercelTools} returns. */
export type VercelToolName =
  | "vercel_list_projects"
  | "vercel_list_deployments"
  | "vercel_get_deployment"
  | "vercel_get_deployment_events"
  | "vercel_list_env_names"
  | "vercel_redeploy_deployment"
  | "vercel_promote_deployment"
  | "vercel_cancel_deployment"
  | "vercel_delete_deployment";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that records
 * each request. Redirects are not followed (`redirect: "manual"`), so a 3xx answer is an `http_error`.
 */
export type VercelFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createVercelTools}. Pass exactly one of `token` and `getToken`. */
export interface VercelToolsOptions {
  /** A Vercel access token. It is sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`. A rejection fails the call with code
   * `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: VercelFetch;
  /** Milliseconds before a request is aborted with code `timeout`, an integer from 1 to 2147483647. Default {@link VERCEL_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list call returns, from 1 to {@link VERCEL_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages a list call follows, from 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** The Vercel team id (1 to 64 letters, digits and underscores) sent as `teamId` on every request. Not taken from the model. */
  readonly teamId?: string;
  /** Return only the read tools. Default `false`. Only `true` and `false` are accepted. */
  readonly readOnly?: boolean;
  /** Include the delete tool unless `false`. Default `true`. Only `true` and `false` are accepted. */
  readonly allowDelete?: boolean;
}

/** Why a Vercel tool call failed. */
export type VercelToolErrorCode =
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
 * A failed Vercel call. The message names the tool, the HTTP status and Vercel's error code; it does not hold the
 * token, the request, or the response message.
 */
export class VercelToolError extends Error {
  /** What failed. */
  readonly code: VercelToolErrorCode;
  /** The HTTP status Vercel answered with, when it answered. */
  readonly status: number | undefined;
  /** Vercel's own machine error code (1 to 64 of `a-z`, `0-9`, `_`), when it sent a well-formed one. */
  readonly vendorCode: string | undefined;
  /** The `X-RateLimit-Reset` epoch seconds of a rate-limited answer, when it was a plain integer. */
  readonly rateLimitReset: number | undefined;

  constructor(message: string, code: VercelToolErrorCode, status?: number, vendorCode?: string, rateLimitReset?: number) {
    super(message);
    this.name = "VercelToolError";
    this.code = code;
    this.status = status;
    this.vendorCode = vendorCode;
    this.rateLimitReset = rateLimitReset;
  }
}

const VERCEL_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "vercel",
  description: "A Vercel access token."
};

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: VercelFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly teamId: string | undefined;
}

type Form = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly params: Form;
  readonly body?: JsonObject;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

type Call = (tool: VercelToolName, request: Request, context: ToolExecutionContext) => Promise<Answer>;

/**
 * Create the Vercel tools: five read tools and, unless `readOnly` is set, three write tools and (unless
 * `allowDelete` is `false`) one delete tool, all needing approval. Throws a `TypeError` when neither or both of
 * `token` and `getToken` are given, or an option is out of range. Options are read as own properties only.
 */
export function createVercelTools(options: VercelToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call: Call = (tool, request, context) => vercelRequest(settings, tool, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "vercel_list_projects",
      description: `List Vercel projects. Returns at most ${settings.maxResults} per call; pass nextCursor as cursor for the next page.`,
      inputSchema: objectSchema({
        search: { type: "string", description: "Project name filter: 1 to 100 characters of lowercase letters, digits, dot, underscore and hyphen." },
        limit: LIMIT_SCHEMA,
        cursor: CURSOR_SCHEMA
      }, []),
      annotations: readAnnotations("List Vercel projects"),
      async execute(input, context) {
        const tool = "vercel_list_projects";
        const params: Form = [];
        const search = own(input, "search");
        if (search !== undefined) {
          if (typeof search !== "string" || !isSlug(search, false)) throw invalid(tool, "search must be 1 to 100 characters of a-z, 0-9, dot, underscore and hyphen");
          params.push(["search", search]);
        }
        return pagedList(settings, call, tool, "/v10/projects", params, "projects", true, input, context, projectProject);
      }
    },
    {
      name: "vercel_list_deployments",
      description: `List Vercel deployments, newest first. Filter by project, target and state. Returns at most ${settings.maxResults} per call; pass nextCursor as cursor for the next page.`,
      inputSchema: objectSchema({
        projectId: { type: "string", description: "Only deployments of this project (prj_...)." },
        target: { type: "string", enum: [...LIST_TARGETS], description: "Only production or only preview deployments." },
        states: { type: "array", maxItems: 7, items: { type: "string", enum: [...DEPLOYMENT_STATES] }, description: "Only deployments in these states." },
        limit: LIMIT_SCHEMA,
        cursor: CURSOR_SCHEMA
      }, []),
      annotations: readAnnotations("List Vercel deployments"),
      async execute(input, context) {
        const tool = "vercel_list_deployments";
        const params: Form = [];
        if (own(input, "projectId") !== undefined) params.push(["projectId", projectIdOf(input, "projectId", tool)]);
        const target = own(input, "target");
        if (target !== undefined) params.push(["target", enumOf(tool, "target", target, LIST_TARGETS)]);
        const states = own(input, "states");
        if (states !== undefined) {
          if (!Array.isArray(states) || states.length < 1 || states.length > 7) throw invalid(tool, "states must be a list of 1 to 7 deployment states");
          const unique: string[] = [];
          for (const state of states) {
            const checked = enumOf(tool, "states", state, DEPLOYMENT_STATES);
            if (!unique.includes(checked)) unique.push(checked);
          }
          params.push(["state", unique.join(",")]);
        }
        return pagedList(settings, call, tool, "/v7/deployments", params, "deployments", false, input, context, projectListedDeployment);
      }
    },
    {
      name: "vercel_get_deployment",
      description: "Retrieve one Vercel deployment by id (dpl_...): state, target, URLs and build error code.",
      inputSchema: objectSchema({ deploymentId: DEPLOYMENT_ID_SCHEMA }, ["deploymentId"]),
      annotations: readAnnotations("Get Vercel deployment"),
      async execute(input, context) {
        const tool = "vercel_get_deployment";
        const id = deploymentIdOf(input, "deploymentId", tool);
        const answer = await call(tool, { method: "GET", path: `/v13/deployments/${encodeURIComponent(id)}`, params: [] }, context);
        return projectDeployment(objectBody(tool, answer));
      }
    },
    {
      name: "vercel_get_deployment_events",
      description: "Read the build events (log lines) of one Vercel deployment: one page, newest first by default. Build logs can contain secrets.",
      inputSchema: objectSchema({
        deploymentId: DEPLOYMENT_ID_SCHEMA,
        limit: { type: "integer", minimum: 1, maximum: MAX_EVENTS, description: `Events to return, 1 to ${MAX_EVENTS}. Default ${DEFAULT_EVENTS}.` },
        direction: { type: "string", enum: [...DIRECTIONS], description: "backward (newest first, default) or forward." }
      }, ["deploymentId"]),
      annotations: readAnnotations("Get Vercel deployment events"),
      async execute(input, context) {
        const tool = "vercel_get_deployment_events";
        const id = deploymentIdOf(input, "deploymentId", tool);
        const limitValue = own(input, "limit");
        if (limitValue !== undefined && (typeof limitValue !== "number" || !Number.isInteger(limitValue) || limitValue < 1 || limitValue > MAX_EVENTS)) {
          throw invalid(tool, `limit must be an integer from 1 to ${MAX_EVENTS}`);
        }
        const limit = limitValue ?? DEFAULT_EVENTS;
        const directionValue = own(input, "direction");
        const direction = directionValue === undefined ? "backward" : enumOf(tool, "direction", directionValue, DIRECTIONS);
        const answer = await call(tool, {
          method: "GET",
          path: `/v3/deployments/${encodeURIComponent(id)}/events`,
          params: [["follow", "0"], ["limit", String(limit)], ["direction", direction]]
        }, context);
        return projectEvents(tool, answer.body, limit);
      }
    },
    {
      name: "vercel_list_env_names",
      description: "List the names (never the values) of a Vercel project's environment variables, with type, targets and branch.",
      inputSchema: objectSchema({
        projectId: PROJECT_ID_SCHEMA,
        target: { type: "string", enum: [...ENV_TARGETS], description: "Only variables for this target." }
      }, ["projectId"]),
      annotations: readAnnotations("List Vercel env names"),
      async execute(input, context) {
        const tool = "vercel_list_env_names";
        const projectId = projectIdOf(input, "projectId", tool);
        const targetValue = own(input, "target");
        const target = targetValue === undefined ? undefined : enumOf(tool, "target", targetValue, ENV_TARGETS);
        const answer = await call(tool, { method: "GET", path: `/v10/projects/${encodeURIComponent(projectId)}/env`, params: [["decrypt", "false"]] }, context);
        return projectEnvNames(tool, answer.body, target);
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(
    {
      name: "vercel_redeploy_deployment",
      description: "Redeploy an existing Vercel deployment from its original commit and settings. Creates a new deployment; needs approval.",
      inputSchema: objectSchema({
        deploymentId: DEPLOYMENT_ID_SCHEMA,
        target: { type: "string", enum: [...LIST_TARGETS], description: "production, or preview (the default)." }
      }, ["deploymentId"]),
      annotations: writeAnnotations("Redeploy Vercel deployment", "critical"),
      async execute(input, context) {
        const tool = "vercel_redeploy_deployment";
        const id = deploymentIdOf(input, "deploymentId", tool);
        const targetValue = own(input, "target");
        const target = targetValue === undefined ? undefined : enumOf(tool, "target", targetValue, LIST_TARGETS);
        const original = objectBody(tool, await call(tool, { method: "GET", path: `/v13/deployments/${encodeURIComponent(id)}`, params: [] }, context));
        const name = field(original, "name");
        const projectId = field(original, "projectId");
        if (typeof name !== "string" || !isSlug(name, true)) throw new VercelToolError(`Vercel ${tool} failed: the deployment has no usable project name.`, "invalid_response");
        if (typeof projectId !== "string" || !isPrefixedId(projectId, "prj_")) throw new VercelToolError(`Vercel ${tool} failed: the deployment has no usable project id.`, "invalid_response");
        const body: Record<string, JsonValue> = { name, project: projectId, deploymentId: id };
        if (target === "production") body.target = "production";
        const created = objectBody(tool, await call(tool, { method: "POST", path: "/v13/deployments", params: [], body }, context));
        return pick(created, ["id", "url", "readyState", "target", "inspectorUrl"]);
      }
    },
    {
      name: "vercel_promote_deployment",
      description: "Point a Vercel project's production traffic at an existing deployment, without a rebuild. Needs approval.",
      inputSchema: objectSchema({ projectId: PROJECT_ID_SCHEMA, deploymentId: DEPLOYMENT_ID_SCHEMA }, ["projectId", "deploymentId"]),
      annotations: writeAnnotations("Promote Vercel deployment", "critical"),
      async execute(input, context) {
        const tool = "vercel_promote_deployment";
        const projectId = projectIdOf(input, "projectId", tool);
        const id = deploymentIdOf(input, "deploymentId", tool);
        const answer = await call(tool, {
          method: "POST", path: `/v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(id)}`, params: []
        }, context);
        return { promoted: true, status: answer.status };
      }
    },
    {
      name: "vercel_cancel_deployment",
      description: "Cancel a Vercel deployment that is still building. Needs approval.",
      inputSchema: objectSchema({ deploymentId: DEPLOYMENT_ID_SCHEMA }, ["deploymentId"]),
      annotations: writeAnnotations("Cancel Vercel deployment", "high"),
      async execute(input, context) {
        const tool = "vercel_cancel_deployment";
        const id = deploymentIdOf(input, "deploymentId", tool);
        const answer = await call(tool, { method: "PATCH", path: `/v12/deployments/${encodeURIComponent(id)}/cancel`, params: [] }, context);
        return pick(objectBody(tool, answer), ["id", "readyState", "url"]);
      }
    }
  );
  if (own(options, "allowDelete") !== false) {
    tools.push({
      name: "vercel_delete_deployment",
      description: "Delete a Vercel deployment by id (dpl_...). Needs approval.",
      inputSchema: objectSchema({ deploymentId: DEPLOYMENT_ID_SCHEMA }, ["deploymentId"]),
      annotations: writeAnnotations("Delete Vercel deployment", "critical"),
      async execute(input, context) {
        const tool = "vercel_delete_deployment";
        const id = deploymentIdOf(input, "deploymentId", tool);
        const answer = await call(tool, { method: "DELETE", path: `/v13/deployments/${encodeURIComponent(id)}`, params: [] }, context);
        return pick(objectBody(tool, answer), ["uid", "state"]);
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

function isTokenText(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 4096) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createVercelTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, min: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`createVercelTools: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readSettings(options: VercelToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createVercelTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && !isTokenText(token)) throw new TypeError("createVercelTools: token must be a non-empty string of printable ASCII without spaces.");
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createVercelTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createVercelTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createVercelTools: fetch must be a function.");
  const teamId = own(options, "teamId");
  if (teamId !== undefined && (typeof teamId !== "string" || !isTeamId(teamId))) {
    throw new TypeError("createVercelTools: teamId must be 1 to 64 letters, digits and underscores.");
  }
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as VercelFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", VERCEL_DEFAULT_TIMEOUT_MS, 1, MAX_TIMER_MS),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, 1, VERCEL_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, 1, 100),
    teamId: teamId as string | undefined
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

const DEPLOYMENT_ID_SCHEMA: JsonObject = { type: "string", description: "The Vercel deployment id: dpl_ followed by 1 to 64 letters and digits. A hostname is not accepted." };
const PROJECT_ID_SCHEMA: JsonObject = { type: "string", description: "The Vercel project id: prj_ followed by 1 to 64 letters and digits. A project name is not accepted." };
const LIMIT_SCHEMA: JsonObject = { type: "integer", minimum: 1, description: `Records to return; more than the connector's cap is lowered to it. Default ${DEFAULT_LIST_LIMIT}.` };
const CURSOR_SCHEMA: JsonObject = { type: "string", description: "The nextCursor of the previous page." };

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["deployment"], auth: [VERCEL_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["deployment"], auth: [VERCEL_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation: bounded, hand-written, own properties only

function invalid(tool: string, problem: string): VercelToolError {
  return new VercelToolError(`Vercel ${tool} failed: ${problem}.`, "invalid_input");
}

function isAlnum(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTeamId(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i++) {
    if (!isAlnum(value.charCodeAt(i)) && value.charCodeAt(i) !== 0x5f) return false;
  }
  return true;
}

function isPrefixedId(value: string, prefix: "prj_" | "dpl_"): boolean {
  if (value.length <= prefix.length || value.length > prefix.length + 64) return false;
  if (!value.startsWith(prefix)) return false;
  for (let i = prefix.length; i < value.length; i++) {
    if (!isAlnum(value.charCodeAt(i))) return false;
  }
  return true;
}

/** 1 to 100 characters of lowercase letters, digits, dot, underscore and hyphen; a project name also has no `---`. */
function isSlug(value: string, noTripleHyphen: boolean): boolean {
  if (value.length < 1 || value.length > 100) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const lower = code >= 0x61 && code <= 0x7a;
    const digit = code >= 0x30 && code <= 0x39;
    if (!lower && !digit && code !== 0x2e && code !== 0x5f && code !== 0x2d) return false;
  }
  return !(noTripleHyphen && value.includes("---"));
}

function isDigits(value: string): boolean {
  if (value.length < 1 || value.length > 16) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return Number.isSafeInteger(Number(value));
}

function isContinuationToken(value: string): boolean {
  if (value.length < 1 || value.length > 1024) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (!isAlnum(code) && code !== 0x2b && code !== 0x2f && code !== 0x3d && code !== 0x5f && code !== 0x2e && code !== 0x2d) return false;
  }
  return true;
}

function deploymentIdOf(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || !isPrefixedId(value, "dpl_")) throw invalid(tool, `${key} must be a deployment id: dpl_ and 1 to 64 letters or digits`);
  return value;
}

function projectIdOf(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || !isPrefixedId(value, "prj_")) throw invalid(tool, `${key} must be a project id: prj_ and 1 to 64 letters or digits`);
  return value;
}

function enumOf<T extends string>(tool: string, key: string, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid(tool, `${key} must be one of ${allowed.join(", ")}`);
  return value as T;
}

// ---------------------------------------------------------------------------------------------------------
// Paging

type Cursor = { readonly kind: "until" | "from"; readonly value: string };

/** The API's own `pagination.next`: a safe-integer timestamp, or (projects only) an opaque continuation token. */
function parseNext(tool: string, value: unknown, allowToken: boolean): Cursor | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return { kind: "until", value: String(value) };
  if (typeof value === "string" && isDigits(value)) return { kind: "until", value };
  if (allowToken && typeof value === "string" && isContinuationToken(value)) return { kind: "from", value };
  throw new VercelToolError(`Vercel ${tool} failed: the response has an unusable next page cursor.`, "invalid_response");
}

function parseCursorInput(tool: string, value: unknown, allowToken: boolean): Cursor {
  if (typeof value === "string") {
    if (isDigits(value)) return { kind: "until", value };
    if (allowToken && isContinuationToken(value)) return { kind: "from", value };
  }
  throw invalid(tool, "cursor must be a nextCursor returned by a previous call");
}

function cursorString(cursor: Cursor): string {
  return cursor.value;
}

async function pagedList(
  settings: Settings,
  call: Call,
  tool: VercelToolName,
  path: string,
  filters: Form,
  listKey: "projects" | "deployments",
  allowToken: boolean,
  input: JsonObject,
  context: ToolExecutionContext,
  project: (value: unknown) => JsonObject
): Promise<JsonObject> {
  const limitValue = own(input, "limit");
  if (limitValue !== undefined && (typeof limitValue !== "number" || !Number.isInteger(limitValue) || limitValue < 1)) throw invalid(tool, "limit must be a positive integer");
  const want = Math.min(limitValue ?? DEFAULT_LIST_LIMIT, settings.maxResults, VERCEL_MAX_RESULTS);
  const cursorValue = own(input, "cursor");
  let cursor: Cursor | undefined = cursorValue === undefined ? undefined : parseCursorInput(tool, cursorValue, allowToken);
  const records: JsonObject[] = [];
  let truncated = false;
  let nextCursor: Cursor | undefined;
  for (let page = 1; page <= settings.maxPages; page++) {
    const params: Form = [...filters, ["limit", String(want - records.length)]];
    if (cursor !== undefined) params.push([cursor.kind, cursor.value]);
    const answer = await call(tool, { method: "GET", path, params }, context);
    const items = Array.isArray(answer.body) ? answer.body : field(answer.body, listKey);
    if (!Array.isArray(items)) throw new VercelToolError(`Vercel ${tool} failed: the response is not a list.`, "invalid_response");
    const next = Array.isArray(answer.body) ? undefined : parseNext(tool, field(field(answer.body, "pagination"), "next"), allowToken);
    const room = want - records.length;
    for (const item of items.slice(0, room)) records.push(project(item));
    const overflow = items.length > room;
    if (overflow) {
      truncated = true;
      nextCursor = undefined;
      break;
    }
    if (next === undefined) break;
    if (records.length >= want || page === settings.maxPages) {
      truncated = true;
      nextCursor = next;
      break;
    }
    cursor = next;
  }
  const result: Record<string, JsonValue> = { [listKey]: records, truncated };
  if (nextCursor !== undefined) result.nextCursor = cursorString(nextCursor);
  return capResult(result, listKey);
}

/** Cut a list result to whole records within the size cap and mark it truncated. */
function capResult(result: Record<string, JsonValue>, listKey: string): JsonObject {
  const list = result[listKey] as JsonValue[];
  while (list.length > 0 && Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) {
    list.pop();
    result.truncated = true;
    delete result.nextCursor;
  }
  return result;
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
      if (error instanceof VercelToolError) throw error;
      throw new VercelToolError(`Vercel ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (!isTokenText(token)) throw new VercelToolError(`Vercel ${tool} failed: the token could not be read.`, "credential_unavailable");
  return token;
}

function encodeQuery(params: Form): string {
  return params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

function statusCode(status: number): VercelToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

function isVendorCode(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const lower = code >= 0x61 && code <= 0x7a;
    const digit = code >= 0x30 && code <= 0x39;
    if (!lower && !digit && code !== 0x5f) return false;
  }
  return true;
}

async function vercelRequest(settings: Settings, tool: VercelToolName, request: Request, context: ToolExecutionContext): Promise<Answer> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: VercelToolErrorCode, status?: number, vendorCode?: string, reset?: number): VercelToolError =>
    new VercelToolError(`Vercel ${tool} failed: ${problem}`, code, status, vendorCode, reset);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): VercelToolError => cancelled()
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
  const params: Form = settings.teamId === undefined ? request.params : [...request.params, ["teamId", settings.teamId]];
  const query = encodeQuery(params);
  const url = `${API_BASE}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as VercelFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let text: string;
  let reset: number | undefined;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal,
      redirect: "manual"
    })));
    status = response.status;
    if (status === 429) reset = readReset(response.headers);
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof VercelToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  let parsed: unknown;
  let parseFailed = false;
  try {
    parsed = text === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
    parseFailed = true;
  }
  if (status < 200 || status > 299) {
    const rawCode = field(field(parsed, "error"), "code");
    const vendorCode = isVendorCode(rawCode) ? rawCode : undefined;
    throw fail(`HTTP ${status}${vendorCode === undefined ? "" : ` (${vendorCode})`}.`, statusCode(status), status, vendorCode, reset);
  }
  if (parseFailed) throw fail("the response is not JSON.", "invalid_response");
  return { status, body: parsed };
}

function readReset(headers: { get(name: string): string | null } | undefined): number | undefined {
  if (headers === undefined || typeof headers.get !== "function") return undefined;
  const value = headers.get("X-RateLimit-Reset");
  return typeof value === "string" && isDigits(value) ? Number(value) : undefined;
}

function objectBody(tool: string, answer: Answer): JsonObject {
  if (typeof answer.body !== "object" || answer.body === null || Array.isArray(answer.body)) {
    throw new VercelToolError(`Vercel ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return answer.body as JsonObject;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: allowlists, own properties only

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (isScalar(v)) out[key] = v;
  }
  return out;
}

function projectProject(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(value, ["id", "name", "framework", "nodeVersion", "createdAt", "updatedAt", "paused", "live"]) };
  const latest = field(value, "latestDeployments");
  if (Array.isArray(latest)) out.latestDeployments = latest.slice(0, 3).map((item) => pick(item, ["id", "readyState", "target", "url", "createdAt"]));
  return out;
}

function projectListedDeployment(value: unknown): JsonObject {
  const out = pick(value, [
    "name", "projectId", "url", "state", "readyState", "readySubstate", "target", "source", "created", "buildingAt", "ready", "errorCode", "inspectorUrl"
  ]);
  const id = field(value, "uid") ?? field(value, "id");
  return typeof id === "string" ? { id, ...out } : out;
}

function projectDeployment(value: JsonObject): JsonObject {
  const out: Record<string, JsonValue> = {
    ...pick(value, ["id", "name", "projectId", "url", "inspectorUrl", "readyState", "readySubstate", "target", "createdAt", "buildingAt", "ready", "errorCode"])
  };
  const message = field(value, "errorMessage");
  if (typeof message === "string") out.errorMessage = textStart(message, MAX_ERROR_MESSAGE);
  const aliasCode = field(field(value, "aliasError"), "code");
  if (typeof aliasCode === "string") out.aliasError = { code: aliasCode };
  return out;
}

function projectEvents(tool: string, body: unknown, limit: number): JsonObject {
  const list = Array.isArray(body) ? body : field(body, "events");
  if (!Array.isArray(list)) throw new VercelToolError(`Vercel ${tool} failed: the response is not a list of events.`, "invalid_response");
  const events: JsonObject[] = [];
  let used = 0;
  let truncated = list.length >= limit;
  for (const item of list.slice(0, limit)) {
    const payload = field(item, "payload");
    const rawText = field(payload, "text") ?? field(item, "text");
    const text = typeof rawText === "string" ? textStart(rawText, MAX_EVENT_LINE) : undefined;
    if (text !== undefined && used + text.length > MAX_EVENT_TEXT) {
      truncated = true;
      break;
    }
    used += text?.length ?? 0;
    const event: Record<string, JsonValue> = {};
    for (const key of ["type", "created"] as const) {
      const v = field(item, key);
      if (typeof v === "string" || typeof v === "number") event[key] = v;
    }
    for (const key of ["date", "level"] as const) {
      const v = field(payload, key) ?? field(item, key);
      if (typeof v === "string" || typeof v === "number") event[key] = v;
    }
    if (text !== undefined) event.text = text;
    events.push(event);
  }
  return { events, truncated };
}

function projectEnvNames(tool: string, body: unknown, target: string | undefined): JsonObject {
  let list: unknown;
  if (Array.isArray(body)) list = body;
  else if (Array.isArray(field(body, "envs"))) list = field(body, "envs");
  else if (typeof field(body, "key") === "string") list = [body];
  if (!Array.isArray(list)) throw new VercelToolError(`Vercel ${tool} failed: the response has no environment variables.`, "invalid_response");
  const names: JsonObject[] = [];
  let truncated = false;
  for (const item of list) {
    const targets = field(item, "target");
    const targetList = typeof targets === "string" ? [targets] : Array.isArray(targets) ? targets.filter((t): t is string => typeof t === "string") : [];
    if (target !== undefined && !targetList.includes(target)) continue;
    if (names.length >= MAX_ENV_NAMES) {
      truncated = true;
      break;
    }
    const out: Record<string, JsonValue> = { ...pick(item, ["id", "key", "type", "gitBranch", "updatedAt", "system"]) };
    if (typeof targets === "string") out.target = targets;
    else if (Array.isArray(targets)) out.target = targetList;
    names.push(out);
  }
  const next = field(field(body, "pagination"), "next");
  if (next !== null && next !== undefined) truncated = true;
  const result: Record<string, JsonValue> = { envs: names, truncated };
  const hidden = field(body, "hiddenProductionEnvCount");
  if (typeof hidden === "number" && Number.isSafeInteger(hidden)) result.hiddenProductionEnvCount = hidden;
  return capResult(result, "envs");
}
import { textStart } from "../society-text-cut.js";
