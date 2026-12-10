/**
 * Native PostHog connector: tools an agent uses to run HogQL queries, read insights, feature flags and persons,
 * and, behind approval, to capture events, change a feature flag and delete a person.
 *
 * Every API request goes to `${host}/api` with a personal API key in the `Authorization: Bearer` header only.
 * Event capture goes to `${host}/i/v0/e/` with a separate project API key in the JSON body, and never sends the
 * personal key. Neither key appears in a URL, a tool result or an error. Errors carry the HTTP status and
 * PostHog's machine error code, never the response body, the query or a message.
 *
 * Results are compact projections: only the fields listed on each tool are returned, a list holds at most
 * `maxResults` whole records, and every result is capped at 64 KiB of JSON;
 * a result that was cut says `truncated: true`. Lists follow PostHog's own `next` link, only on the same
 * origin, for at most `maxPages` pages.
 *
 * Read tools are `readOnly` and low risk. Write tools are `destructive` with risk `"high"` (changing a feature
 * flag and deleting a person are `"critical"`), so the runtime asks the `approveTool` handler before each call
 * and refuses the call when there is none. Nothing is retried.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const POSTHOG_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns, and the most `maxResults` can be set to. The default is 25. */
export const POSTHOG_MAX_RESULTS = 100;

const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_LIMIT = 50;
const DEFAULT_HOST = "https://us.posthog.com";
const MAX_QUERY_CHARS = 10_000;
const MAX_SEARCH_CHARS = 500;
const MAX_DISTINCT_ID_CHARS = 200;
const MAX_EVENT_CHARS = 200;
const MAX_PROPERTY_KEYS = 50;
const MAX_PROPERTY_KEY_CHARS = 100;
const MAX_PROPERTY_VALUE_CHARS = 1000;
const MAX_ID_CHARS = 20;
const MAX_PERSON_ID_CHARS = 64;
const MAX_CREDENTIAL_CHARS = 512;
const MAX_RESPONSE_CHARS = 5_000_000;
const MAX_RESULT_BYTES = 65_536;
const MAX_INSIGHT_RESULT_BYTES = 20_000;
const MAX_COLUMNS = 100;
const MAX_PERSON_PROPERTIES = 20;
const MAX_PERSON_PROPERTY_CHARS = 200;
const MAX_DISTINCT_IDS = 10;

/** The names of the tools {@link createPostHogTools} returns. */
export type PostHogToolName =
  | "posthog_query"
  | "posthog_list_insights"
  | "posthog_get_insight"
  | "posthog_list_feature_flags"
  | "posthog_get_person"
  | "posthog_capture_event"
  | "posthog_update_feature_flag"
  | "posthog_delete_person";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Every request asks for `redirect: "manual"`, so a redirect is an error, not followed.
 */
export type PostHogFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createPostHogTools}. Pass exactly one of `apiKey` and `getApiKey`, and a `projectId`. */
export interface PostHogToolsOptions {
  /** A PostHog personal API key. It is sent only in the `Authorization` header. */
  readonly apiKey?: string;
  /**
   * Returns the key for each request instead of a fixed `apiKey`, for a key that rotates or lives in a secret
   * store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getApiKey?: () => string | Promise<string>;
  /** The numeric id of the PostHog project every request is scoped to, digits only. */
  readonly projectId: string;
  /**
   * The project API key (`phc_...`) `posthog_capture_event` sends in the body of its request. Without it, that
   * tool fails with `credential_unavailable`. The personal key is never sent to the capture endpoint.
   */
  readonly projectApiKey?: string;
  /**
   * An https origin with no path: `https://us.posthog.com` (default), `https://eu.posthog.com` or a self-hosted
   * origin. Any other value is a `TypeError`.
   */
  readonly host?: string;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: PostHogFetch;
  /** Milliseconds before a request is aborted, an integer from 1 to 2147483647. Default {@link POSTHOG_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list or query call returns, from 1 to {@link POSTHOG_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages a list call follows, from 1 to 50. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Default `false`. Only `true` and `false` are accepted. */
  readonly readOnly?: boolean;
  /** Include `posthog_delete_person`. Default `true`; `false` leaves it out. `readOnly` leaves it out too. */
  readonly allowDelete?: boolean;
  /**
   * Let `posthog_get_person` return a person's `email` property and the distinct ids that hold an `@`. Default
   * `false`. It covers only `posthog_get_person`: `posthog_query` returns whatever columns the query selects.
   */
  readonly includeEmail?: boolean;
}

/** Why a PostHog tool call failed. */
export type PostHogToolErrorCode =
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
 * A failed PostHog call. The message names the tool, the HTTP status and PostHog's machine error code; it never
 * holds a key, a request body, a query or the response body.
 */
export class PostHogToolError extends Error {
  /** What failed. */
  readonly code: PostHogToolErrorCode;
  /** The HTTP status PostHog answered with, when it answered with an error status. */
  readonly status: number | undefined;
  /** PostHog's own machine error code, such as `invalid_input`, when it sent a plain identifier. */
  readonly vendorCode: string | undefined;

  constructor(message: string, code: PostHogToolErrorCode, status?: number, vendorCode?: string) {
    super(message);
    this.name = "PostHogToolError";
    this.code = code;
    this.status = status;
    this.vendorCode = vendorCode;
  }
}

const POSTHOG_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "posthog",
  description: "A PostHog personal API key."
};

interface Settings {
  readonly apiKey: string | undefined;
  readonly getApiKey: (() => string | Promise<string>) | undefined;
  readonly projectApiKey: string | undefined;
  readonly projectId: string;
  readonly host: string;
  readonly fetch: PostHogFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
  readonly includeEmail: boolean;
}

interface Spec {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly url: string;
  /** Send the personal key in the `Authorization` header. */
  readonly auth: boolean;
  readonly body?: JsonObject;
  /** Accept an empty or non-JSON success answer (a 204, or the capture endpoint's acknowledgement). */
  readonly lenient?: boolean;
}

/**
 * Create the PostHog tools: five read tools and, unless `readOnly` is set, two write tools and (unless
 * `allowDelete` is `false`) one delete tool, all needing approval. Throws a `TypeError` when neither or both of
 * `apiKey` and `getApiKey` are given, the `projectId` or `host` is malformed, or an option is out of range or
 * not of its type. Options are read as own properties only.
 */
export function createPostHogTools(options: PostHogToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call = (tool: string, spec: Spec, context: ToolExecutionContext) => postHogRequest(settings, tool, spec, context);
  const project = `${settings.host}/api/projects/${settings.projectId}`;
  const personData = ["analytics", "personal-data"];
  const tools: ToolDefinition[] = [
    {
      name: "posthog_query",
      description: `Run a read-only HogQL SELECT query (at most ${MAX_QUERY_CHARS} characters; no semicolons inside, no leading comments or WITH) and return its columns and rows. Returns at most ${settings.maxResults} rows, which can hold any person property the query selects.`,
      inputSchema: objectSchema({ hogql: { type: "string", description: "A HogQL query that starts with SELECT." } }, ["hogql"]),
      annotations: readAnnotations("Run PostHog HogQL query", personData),
      async execute(input, context) {
        const hogql = own(input, "hogql");
        if (typeof hogql !== "string" || !isSelectQuery(hogql)) {
          throw invalid("posthog_query", `hogql must be a single SELECT query of at most ${MAX_QUERY_CHARS} characters`);
        }
        const body = await call("posthog_query", { method: "POST", url: `${project}/query/`, auth: true, body: { query: { kind: "HogQLQuery", query: hogql } } }, context);
        return projectQuery(body, settings.maxResults);
      }
    },
    {
      name: "posthog_list_insights",
      description: `List saved PostHog insights. Returns at most ${settings.maxResults} records (id, shortId, name, description, createdAt, lastModifiedAt, favorited, tags).`,
      inputSchema: objectSchema({ search: { type: "string", description: `Only insights whose name matches this text (at most ${MAX_SEARCH_CHARS} characters).` } }, []),
      annotations: readAnnotations("List PostHog insights", ["analytics"]),
      async execute(input, context) {
        const search = own(input, "search");
        if (search !== undefined && (typeof search !== "string" || search.length > MAX_SEARCH_CHARS)) {
          throw invalid("posthog_list_insights", `search must be a string of at most ${MAX_SEARCH_CHARS} characters`);
        }
        const query = `limit=${settings.maxResults}${typeof search === "string" && search !== "" ? `&search=${encodeURIComponent(search)}` : ""}`;
        return listPages(settings, "posthog_list_insights", `${project}/insights/?${query}`, projectInsight, call, context);
      }
    },
    {
      name: "posthog_get_insight",
      description: "Retrieve one PostHog insight by numeric id, with its latest computed result when that is small.",
      inputSchema: objectSchema({ insightId: { type: "string", description: "The numeric insight id." } }, ["insightId"]),
      annotations: readAnnotations("Get PostHog insight", ["analytics"]),
      async execute(input, context) {
        const id = digitsField(input, "insightId", "posthog_get_insight");
        return projectInsightDetail(await call("posthog_get_insight", { method: "GET", url: `${project}/insights/${encodeURIComponent(id)}/`, auth: true }, context));
      }
    },
    {
      name: "posthog_list_feature_flags",
      description: `List PostHog feature flags. Returns at most ${settings.maxResults} records (id, key, name, active, createdAt, rolloutPercentage).`,
      inputSchema: objectSchema({}, []),
      annotations: readAnnotations("List PostHog feature flags", ["analytics"]),
      async execute(_input, context) {
        return listPages(settings, "posthog_list_feature_flags", `${project}/feature_flags/?limit=${settings.maxResults}`, projectFlag, call, context);
      }
    },
    {
      name: "posthog_get_person",
      description: `Retrieve one PostHog person by distinct id: id, uuid, up to ${MAX_DISTINCT_IDS} distinct ids, createdAt and a few short properties.${settings.includeEmail ? "" : " The email property and distinct ids that hold an @ are left out."}`,
      inputSchema: objectSchema({ distinctId: { type: "string", description: "The person's distinct id." } }, ["distinctId"]),
      annotations: readAnnotations("Get PostHog person", personData),
      async execute(input, context) {
        const distinctId = boundedString(input, "distinctId", "posthog_get_person", MAX_DISTINCT_ID_CHARS);
        const body = await call("posthog_get_person", { method: "GET", url: `${project}/persons/?distinct_id=${encodeURIComponent(distinctId)}`, auth: true }, context);
        const results = field(body, "results");
        if (!Array.isArray(results)) throw new PostHogToolError("PostHog posthog_get_person failed: the response is not a list.", "invalid_response");
        if (results.length === 0) throw new PostHogToolError("PostHog posthog_get_person failed: no such person.", "not_found");
        return projectPerson(results[0], settings.includeEmail);
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "posthog_capture_event",
      description: "Capture one event for a distinct id in PostHog. Properties are flat (strings, numbers, booleans, null). Event names that start with $ (PostHog system events such as $merge_dangerously) are refused. Needs approval.",
      inputSchema: objectSchema({
        event: { type: "string", description: `The event name, at most ${MAX_EVENT_CHARS} characters.` },
        distinctId: { type: "string", description: `The distinct id of the person, at most ${MAX_DISTINCT_ID_CHARS} characters.` },
        properties: { type: "object", additionalProperties: true, description: `Up to ${MAX_PROPERTY_KEYS} flat properties; string values at most ${MAX_PROPERTY_VALUE_CHARS} characters.` }
      }, ["event", "distinctId"]),
      annotations: writeAnnotations("Capture PostHog event", "high", personData),
      async execute(input, context) {
        const event = boundedString(input, "event", "posthog_capture_event", MAX_EVENT_CHARS);
        if (event.startsWith("$")) throw invalid("posthog_capture_event", "event names that start with $ are PostHog system events and are refused");
        const distinctId = boundedString(input, "distinctId", "posthog_capture_event", MAX_DISTINCT_ID_CHARS);
        const properties = propertiesField(input, "posthog_capture_event");
        if (settings.projectApiKey === undefined) {
          throw new PostHogToolError("PostHog posthog_capture_event failed: projectApiKey is not configured.", "credential_unavailable");
        }
        const body: Record<string, JsonValue> = { api_key: settings.projectApiKey, event, distinct_id: distinctId };
        if (properties !== undefined) body.properties = properties;
        await call("posthog_capture_event", { method: "POST", url: `${settings.host}/i/v0/e/`, auth: false, body, lenient: true }, context);
        return { captured: true };
      }
    },
    {
      name: "posthog_update_feature_flag",
      description: "Change a PostHog feature flag: switch it on or off, and/or set the rollout percentage of its one release condition group. The group's conditions, the variants, payloads and every other filter setting are kept; a flag with no or several release groups is refused. Changes live behaviour; needs approval.",
      inputSchema: objectSchema({
        flagId: { type: "string", description: "The numeric feature flag id." },
        active: { type: "boolean", description: "Switch the flag on (true) or off (false)." },
        rolloutPercentage: { type: "integer", minimum: 0, maximum: 100, description: "Roll the flag out to this percentage of users." }
      }, ["flagId"]),
      annotations: writeAnnotations("Update PostHog feature flag", "critical", ["analytics"]),
      async execute(input, context) {
        const id = digitsField(input, "flagId", "posthog_update_feature_flag");
        const active = own(input, "active");
        const rollout = own(input, "rolloutPercentage");
        if (active !== undefined && typeof active !== "boolean") throw invalid("posthog_update_feature_flag", "active must be true or false");
        if (rollout !== undefined && (typeof rollout !== "number" || !Number.isInteger(rollout) || rollout < 0 || rollout > 100)) {
          throw invalid("posthog_update_feature_flag", "rolloutPercentage must be an integer from 0 to 100");
        }
        if (active === undefined && rollout === undefined) throw invalid("posthog_update_feature_flag", "give active, rolloutPercentage or both");
        const url = `${project}/feature_flags/${encodeURIComponent(id)}/`;
        const body: Record<string, JsonValue> = {};
        if (active !== undefined) body.active = active;
        if (rollout !== undefined) body.filters = withRollout(await call("posthog_update_feature_flag", { method: "GET", url, auth: true }, context), rollout);
        return projectFlag(await call("posthog_update_feature_flag", { method: "PATCH", url, auth: true, body }, context));
      }
    }
  );
  if (!settings.allowDelete) return tools;
  tools.push({
    name: "posthog_delete_person",
    description: "Delete a PostHog person by id (the person record, not their events). Cannot be undone; needs approval.",
    inputSchema: objectSchema({ personId: { type: "string", description: "The person's id or uuid, as PostHog returns it." } }, ["personId"]),
    annotations: writeAnnotations("Delete PostHog person", "critical", personData),
    async execute(input, context) {
      const personId = own(input, "personId");
      if (typeof personId !== "string" || !isIdentifier(personId, MAX_PERSON_ID_CHARS)) {
        throw invalid("posthog_delete_person", `personId must be 1 to ${MAX_PERSON_ID_CHARS} letters, digits, hyphens or underscores`);
      }
      await call("posthog_delete_person", { method: "DELETE", url: `${project}/persons/${encodeURIComponent(personId)}/`, auth: true, lenient: true }, context);
      return { deleted: true, personId };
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

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** One to `max` ASCII digits. */
function isDigits(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) if (!isDigit(value.charCodeAt(i))) return false;
  return true;
}

/** One to `max` ASCII letters, digits, hyphens or underscores. */
function isIdentifier(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isLetter(code) && !isDigit(code) && code !== 45 && code !== 95) return false;
  }
  return true;
}

/** Printable ASCII without spaces, 1 to 512 characters: what a header value can safely carry. */
function isCredential(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CREDENTIAL_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** A vendor error code: 1 to 64 lower-case letters, digits or underscores. */
function isVendorCode(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!(code >= 97 && code <= 122) && !isDigit(code) && code !== 95) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createPostHogTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createPostHogTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function hostOption(options: object): string {
  const host = own(options, "host");
  if (host === undefined) return DEFAULT_HOST;
  if (typeof host !== "string" || host.length > 253) throw new TypeError("createPostHogTools: host must be an https origin.");
  let url: URL;
  try {
    url = new URL(host);
  } catch {
    throw new TypeError("createPostHogTools: host must be an https origin.");
  }
  if (url.protocol !== "https:" || url.origin !== host || url.username !== "" || url.password !== "") {
    throw new TypeError("createPostHogTools: host must be an https origin such as https://us.posthog.com, with no path, query or credentials.");
  }
  return url.origin;
}

function readSettings(options: PostHogToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createPostHogTools: options are required.");
  const apiKey = own(options, "apiKey");
  const getApiKey = own(options, "getApiKey");
  if (apiKey !== undefined && (typeof apiKey !== "string" || !isCredential(apiKey))) {
    throw new TypeError("createPostHogTools: apiKey must be a non-empty string of printable ASCII without spaces.");
  }
  if (getApiKey !== undefined && typeof getApiKey !== "function") throw new TypeError("createPostHogTools: getApiKey must be a function.");
  if ((apiKey === undefined) === (getApiKey === undefined)) throw new TypeError("createPostHogTools: pass exactly one of apiKey and getApiKey.");
  const projectId = own(options, "projectId");
  if (typeof projectId !== "string" || !isDigits(projectId, MAX_ID_CHARS)) throw new TypeError("createPostHogTools: projectId must be the project's numeric id, digits only.");
  const projectApiKey = own(options, "projectApiKey");
  if (projectApiKey !== undefined && (typeof projectApiKey !== "string" || !isCredential(projectApiKey))) {
    throw new TypeError("createPostHogTools: projectApiKey must be a non-empty string of printable ASCII without spaces.");
  }
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createPostHogTools: fetch must be a function.");
  return {
    apiKey: apiKey as string | undefined,
    getApiKey: getApiKey as (() => string | Promise<string>) | undefined,
    projectApiKey: projectApiKey as string | undefined,
    projectId,
    host: hostOption(options),
    fetch: fetchOption as PostHogFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", POSTHOG_DEFAULT_TIMEOUT_MS, 2_147_483_647),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, POSTHOG_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, MAX_PAGES_LIMIT),
    readOnly: booleanOption(options, "readOnly", false),
    allowDelete: booleanOption(options, "allowDelete", true),
    includeEmail: booleanOption(options, "includeEmail", false)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Tool helpers

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string, dataClasses: string[]): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses, auth: [POSTHOG_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel, dataClasses: string[]): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses, auth: [POSTHOG_AUTH] };
}

function invalid(tool: string, problem: string): PostHogToolError {
  return new PostHogToolError(`PostHog ${tool} failed: ${problem}.`, "invalid_input");
}

function digitsField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || !isDigits(value, MAX_ID_CHARS)) throw invalid(tool, `${key} must be a numeric id of at most ${MAX_ID_CHARS} digits`);
  return value;
}

function boundedString(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

/** A flat property bag as a null-prototype object, or undefined when the input holds none. Own properties only. */
function propertiesField(input: JsonObject, tool: string): JsonObject | undefined {
  const value = own(input, "properties");
  if (value === undefined) return undefined;
  const proto = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.getPrototypeOf(value) as unknown : undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value) || (proto !== Object.prototype && proto !== null)) {
    throw invalid(tool, "properties must be a plain object");
  }
  const keys = Object.keys(value);
  if (keys.length > MAX_PROPERTY_KEYS) throw invalid(tool, `properties holds at most ${MAX_PROPERTY_KEYS} keys`);
  const out = Object.create(null) as Record<string, JsonValue>;
  for (const key of keys) {
    if (key.length === 0 || key.length > MAX_PROPERTY_KEY_CHARS) throw invalid(tool, `property names are 1 to ${MAX_PROPERTY_KEY_CHARS} characters`);
    const item: unknown = field(value, key);
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) out[key] = item;
    else if (typeof item === "string" && item.length <= MAX_PROPERTY_VALUE_CHARS) out[key] = item;
    else throw invalid(tool, `property values are strings of at most ${MAX_PROPERTY_VALUE_CHARS} characters, finite numbers, booleans or null`);
  }
  return out;
}

/**
 * True for one SELECT statement of at most 10,000 characters: the first keyword (after whitespace) is `select`
 * followed by whitespace, `*` or `(`, and a semicolon appears only at the end. The scan reads each character once.
 */
function isSelectQuery(query: string): boolean {
  if (query.length === 0 || query.length > MAX_QUERY_CHARS) return false;
  let i = 0;
  while (i < query.length && isSpace(query.charCodeAt(i))) i += 1;
  if (query.slice(i, i + 6).toLowerCase() !== "select") return false;
  const after = i + 6 < query.length ? query.charCodeAt(i + 6) : 32;
  if (!isSpace(after) && after !== 42 && after !== 40) return false;
  const semicolon = query.indexOf(";");
  if (semicolon === -1) return true;
  for (let j = semicolon + 1; j < query.length; j += 1) if (!isSpace(query.charCodeAt(j))) return false;
  return true;
}

/**
 * The flag's own `filters` with only its one release group's `rollout_percentage` changed. PostHog replaces the
 * whole `filters` object on a PATCH, so every other key (variants, payloads, group-type aggregation) and the
 * group's conditions are copied from the flag as read. A flag with no or several release groups is refused,
 * because one percentage cannot say which group it is for.
 */
function withRollout(flag: unknown, rollout: number): JsonObject {
  const filters = field(flag, "filters");
  if (typeof filters !== "object" || filters === null || Array.isArray(filters)) {
    throw new PostHogToolError("PostHog posthog_update_feature_flag failed: the flag has no filters object.", "invalid_response");
  }
  const groups = field(filters, "groups");
  const group: unknown = Array.isArray(groups) && groups.length === 1 ? groups[0] : undefined;
  if (typeof group !== "object" || group === null || Array.isArray(group)) {
    throw invalid("posthog_update_feature_flag", "rolloutPercentage can be set only on a flag with exactly one release condition group; change this flag in PostHog");
  }
  return { ...(filters as JsonObject), groups: [{ ...(group as JsonObject), rollout_percentage: rollout }] };
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

async function resolveApiKey(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<string> {
  let key: unknown = settings.apiKey;
  const getApiKey = settings.getApiKey;
  if (getApiKey !== undefined) {
    try {
      key = await settle(Promise.resolve().then(() => getApiKey()));
    } catch (error) {
      if (error instanceof PostHogToolError) throw error;
      throw new PostHogToolError(`PostHog ${tool} failed: the API key could not be read.`, "credential_unavailable");
    }
  }
  if (typeof key !== "string" || !isCredential(key)) {
    throw new PostHogToolError(`PostHog ${tool} failed: the API key could not be read.`, "credential_unavailable");
  }
  return key;
}

function statusCode(status: number): PostHogToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function postHogRequest(settings: Settings, tool: string, spec: Spec, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: PostHogToolErrorCode, status?: number, vendorCode?: string): PostHogToolError =>
    new PostHogToolError(`PostHog ${tool} failed: ${problem}`, code, status, vendorCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the key lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): PostHogToolError => cancelled()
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
  const headers: Record<string, string> = { Accept: "application/json" };
  if (spec.auth) headers.Authorization = `Bearer ${await resolveApiKey(settings, tool, settle)}`;
  if (spec.body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as PostHogFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(spec.url, {
      method: spec.method,
      headers,
      ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
      signal,
      redirect: "manual"
    })));
    status = response.status;
    ok = response.ok;
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof PostHogToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  let body: unknown;
  try {
    body = text === "" || text.length > MAX_RESPONSE_CHARS ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!ok || (status >= 300 && status < 400)) {
    const raw = field(body, "code");
    const vendorCode = isVendorCode(raw) ? raw : undefined;
    throw fail(`HTTP ${status}${vendorCode === undefined ? "" : ` (${vendorCode})`}.`, statusCode(status), status, vendorCode);
  }
  if (spec.lenient === true) return body;
  if (text.length > MAX_RESPONSE_CHARS || typeof body !== "object" || body === null || Array.isArray(body)) {
    throw fail("the response is not a JSON object.", "invalid_response");
  }
  return body;
}

/** The URL of a next page when it is on the configured origin under `/api/`; otherwise undefined. */
function sameOriginNext(settings: Settings, next: unknown): string | undefined {
  if (typeof next !== "string" || next.length > 2000) return undefined;
  try {
    const url = new URL(next);
    if (url.origin !== settings.host || url.username !== "" || url.password !== "" || !url.pathname.startsWith("/api/")) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

type Call = (tool: string, spec: Spec, context: ToolExecutionContext) => Promise<unknown>;

/** Follow PostHog's own `next` links for up to `maxPages` pages and `maxResults` records. */
async function listPages(
  settings: Settings,
  tool: string,
  firstUrl: string,
  project: (value: unknown) => JsonObject,
  call: Call,
  context: ToolExecutionContext
): Promise<JsonObject> {
  const records: JsonObject[] = [];
  let url: string | undefined = firstUrl;
  let truncated = false;
  for (let page = 1; url !== undefined; page += 1) {
    const body = await call(tool, { method: "GET", url, auth: true }, context);
    const results = field(body, "results");
    if (!Array.isArray(results)) throw new PostHogToolError(`PostHog ${tool} failed: the response is not a list.`, "invalid_response");
    const next = field(body, "next");
    const nextUrl = next === null || next === undefined ? undefined : sameOriginNext(settings, next);
    if (next !== null && next !== undefined && nextUrl === undefined) {
      throw new PostHogToolError(`PostHog ${tool} failed: the next page link is not on the PostHog origin.`, "invalid_response");
    }
    for (const item of results) {
      if (records.length >= settings.maxResults) {
        truncated = true;
        break;
      }
      records.push(project(item));
    }
    if (nextUrl === undefined) break;
    if (truncated || records.length >= settings.maxResults || page >= settings.maxPages) {
      truncated = true;
      break;
    }
    url = nextUrl;
  }
  return capBytes({ results: records, truncated }, "results");
}

/** Drop trailing whole records until the JSON fits 64 KiB; mark `truncated` when any went. */
function capBytes(result: JsonObject, key: string): JsonObject {
  const list = result[key] as JsonValue[];
  const kept = [...list];
  let cut = false;
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify({ ...result, [key]: kept })) > MAX_RESULT_BYTES) {
    kept.pop();
    cut = true;
  }
  return cut ? { ...result, [key]: kept, truncated: true } : result;
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function pick(value: unknown, keys: ReadonlyArray<readonly [string, string]>): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [from, to] of keys) {
    const v = field(value, from);
    if (scalar(v)) out[to] = v;
  }
  return out;
}

function tagsOf(value: unknown): string[] | undefined {
  const tags = field(value, "tags");
  if (!Array.isArray(tags)) return undefined;
  const out = tags.filter((t): t is string => typeof t === "string" && t.length <= 50).slice(0, 20);
  return out.length === 0 ? undefined : out;
}

const INSIGHT_FIELDS = [
  ["id", "id"], ["short_id", "shortId"], ["name", "name"], ["description", "description"],
  ["created_at", "createdAt"], ["last_modified_at", "lastModifiedAt"], ["favorited", "favorited"]
] as const;

function projectInsight(value: unknown): JsonObject {
  const tags = tagsOf(value);
  return { ...pick(value, INSIGHT_FIELDS), ...(tags === undefined ? {} : { tags }) };
}

function projectInsightDetail(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...projectInsight(value), ...pick(value, [["last_refresh", "lastRefresh"]]) };
  const result = field(value, "result");
  if (result !== undefined && result !== null) {
    let text: string | undefined;
    try {
      text = JSON.stringify(result);
    } catch {
      text = undefined;
    }
    if (text !== undefined && Buffer.byteLength(text) <= MAX_INSIGHT_RESULT_BYTES) out.result = JSON.parse(text) as JsonValue;
    else out.resultTruncated = true;
  }
  return out;
}

function projectFlag(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = pick(value, [["id", "id"], ["key", "key"], ["name", "name"], ["active", "active"], ["created_at", "createdAt"]]);
  const groups = field(field(value, "filters"), "groups");
  const rollout = Array.isArray(groups) ? field(groups[0], "rollout_percentage") : undefined;
  if (typeof rollout === "number" && Number.isFinite(rollout)) out.rolloutPercentage = rollout;
  return out;
}

function projectPerson(value: unknown, includeEmail: boolean): JsonObject {
  const out: Record<string, JsonValue> = pick(value, [["id", "id"], ["uuid", "uuid"], ["created_at", "createdAt"]]);
  const ids = field(value, "distinct_ids");
  if (Array.isArray(ids)) {
    out.distinctIds = ids
      .filter((id): id is string => typeof id === "string" && id.length <= MAX_DISTINCT_ID_CHARS && (includeEmail || !id.includes("@")))
      .slice(0, MAX_DISTINCT_IDS);
  }
  const properties = field(value, "properties");
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const kept: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    let count = 0;
    for (const key of Object.keys(properties)) {
      if (count >= MAX_PERSON_PROPERTIES) break;
      const lower = key.toLowerCase();
      if (!includeEmail && (lower === "email" || lower === "$email")) continue;
      const item = field(properties, key);
      if (!scalar(item) || (typeof item === "string" && item.length > MAX_PERSON_PROPERTY_CHARS)) continue;
      kept[key] = item;
      count += 1;
    }
    out.properties = kept;
  }
  return out;
}

function projectQuery(body: unknown, maxResults: number): JsonObject {
  const columns = field(body, "columns");
  const results = field(body, "results");
  if (!Array.isArray(columns) || !Array.isArray(results)) throw new PostHogToolError("PostHog posthog_query failed: the response has no columns and results.", "invalid_response");
  const names = columns.slice(0, MAX_COLUMNS).map((c) => (typeof c === "string" ? c : ""));
  const rows: JsonValue[] = [];
  for (const row of results.slice(0, maxResults)) {
    if (!Array.isArray(row)) throw new PostHogToolError("PostHog posthog_query failed: a result row is not a list.", "invalid_response");
    rows.push(row.slice(0, MAX_COLUMNS).map((cell): JsonValue => {
      if (cell === null || scalar(cell)) return cell;
      try {
        return JSON.stringify(cell) ?? null;
      } catch {
        return null;
      }
    }));
  }
  return capBytes({ columns: names, rows, truncated: results.length > rows.length || field(body, "hasMore") === true }, "rows");
}
