/**
 * Native Datadog connector: tools an agent uses to search logs, query metrics, read monitors and incidents,
 * and, behind approval, to post events and to schedule or cancel monitor downtimes.
 *
 * Every request goes to `https://api.<site>` for one of the allowlisted Datadog sites, with the API key and
 * the application key in the `DD-API-KEY` and `DD-APPLICATION-KEY` headers only. Neither key appears in a
 * URL, a tool result, an error or a trace. Datadog's error strings are not surfaced: an error carries a
 * code and the HTTP status only. No redirect is followed, and nothing is retried.
 *
 * Results are compact projections, listed on each tool below. A list call follows the API's own cursor or
 * offset for up to `maxPages` pages and `maxResults` records, then marks the result `truncated`. A result
 * holds whole records only and stays under {@link DATADOG_MAX_RESULT_BYTES} bytes of JSON.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive`, and the runtime asks the
 * `approveTool` handler before each call and refuses the call when there is none: posting an event is risk
 * `"high"`, and scheduling or canceling a downtime, which silences alerts, is `"critical"`.
 *
 * Input limits: queries are at most 1000 characters; an event title is at most 500 and its text at most
 * 4000 characters; a downtime message is at most 500 characters; an event has at most 20 tags of at most 200
 * characters each; a downtime ends within 7 days.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const DATADOG_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it; its default is 25. */
export const DATADOG_MAX_RESULTS = 200;

/** The largest JSON result, in bytes, a tool returns. A larger list drops its last records and sets `truncated`. */
export const DATADOG_MAX_RESULT_BYTES = 250_000;

const DEFAULT_MAX_RESULTS = 25;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_LIMIT = 100;
const MAX_TIMEOUT_MS = 2_147_483_647;
const QUERY_MAX = 1000;
const MESSAGE_MAX = 2000;
const POINTS_MAX = 100;
const ATTRIBUTES_MAX_BYTES = 4096;
const DOWNTIME_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const KEY_MAX = 512;
const SITES = ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ddog-gov.com"] as const;
const ALERT_TYPES = ["info", "warning", "error", "success"] as const;

/** The names of the tools {@link createDatadogTools} returns. */
export type DatadogToolName =
  | "datadog_search_logs"
  | "datadog_query_metrics"
  | "datadog_list_monitors"
  | "datadog_get_monitor"
  | "datadog_list_incidents"
  | "datadog_post_event"
  | "datadog_schedule_downtime"
  | "datadog_cancel_downtime";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. Every request sets `redirect: "manual"`.
 */
export type DatadogFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly redirect: "manual";
    readonly signal: AbortSignal;
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** The two keys Datadog needs, as {@link DatadogToolsOptions.getCredentials} returns them. */
export interface DatadogCredentials {
  /** The Datadog API key, sent in `DD-API-KEY`. */
  readonly apiKey: string;
  /** The Datadog application key, sent in `DD-APPLICATION-KEY`. */
  readonly applicationKey: string;
}

/**
 * Options for {@link createDatadogTools}. Pass either `apiKey` with `applicationKey`, or `getCredentials`,
 * and not both. Every boolean option accepts only `true` or `false`.
 */
export interface DatadogToolsOptions {
  /** A Datadog API key. Sent only in the `DD-API-KEY` header. Pass it with `applicationKey`. */
  readonly apiKey?: string;
  /** A Datadog application key. Sent only in the `DD-APPLICATION-KEY` header. Pass it with `apiKey`. */
  readonly applicationKey?: string;
  /**
   * Returns both keys for each request instead of fixed keys, for keys that rotate or live in a secret
   * store. A rejection, or a result missing either key, fails the call with code `credential_unavailable`,
   * without its message.
   */
  readonly getCredentials?: () => DatadogCredentials | Promise<DatadogCredentials>;
  /**
   * The Datadog site: `datadoghq.com` (the default), `us3.datadoghq.com`, `us5.datadoghq.com`,
   * `datadoghq.eu`, `ap1.datadoghq.com` or `ddog-gov.com`. Requests go to `https://api.<site>`. Any other
   * value is a `TypeError`.
   */
  readonly site?: string;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: DatadogFetch;
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link DATADOG_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records a list call returns, from 1 to {@link DATADOG_MAX_RESULTS}. Default 25. */
  readonly maxResults?: number;
  /** The most pages a list call follows, from 1 to 100. Default 10. */
  readonly maxPages?: number;
  /** Return only the read tools. Default `false`. */
  readonly readOnly?: boolean;
  /** Include `datadog_cancel_downtime`, the delete-class tool. Default `true`; `readOnly` drops it. */
  readonly allowDelete?: boolean;
  /**
   * Keep each log's `attributes` object (up to 4096 bytes of JSON) in `datadog_search_logs` results.
   * Default `false`: attributes often hold personal data, and the tool then adds the `personal` data class.
   */
  readonly includeAttributes?: boolean;
}

/** Why a Datadog tool call failed. */
export type DatadogToolErrorCode =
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
 * A failed Datadog call. The message names the tool and the HTTP status; it does not hold a key, the request
 * or the response body, or Datadog's error strings, which have no stable code.
 */
export class DatadogToolError extends Error {
  /** What failed. `http_error` also covers a 3xx answer and a request that did not complete. */
  readonly code: DatadogToolErrorCode;
  /** The HTTP status Datadog answered with, when it answered. */
  readonly status: number | undefined;

  constructor(message: string, code: DatadogToolErrorCode, status?: number) {
    super(message);
    this.name = "DatadogToolError";
    this.code = code;
    this.status = status;
  }
}

const API_KEY_AUTH: ToolAuthRequirement = { type: "apiKey", location: "header", name: "DD-API-KEY", description: "A Datadog API key." };
const APP_KEY_AUTH: ToolAuthRequirement = { type: "apiKey", location: "header", name: "DD-APPLICATION-KEY", description: "A Datadog application key." };

interface Settings {
  readonly apiKey: string | undefined;
  readonly applicationKey: string | undefined;
  readonly getCredentials: (() => DatadogCredentials | Promise<DatadogCredentials>) | undefined;
  readonly base: string;
  readonly fetch: DatadogFetch | undefined;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly includeAttributes: boolean;
}

interface Request {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
}

/**
 * Create the Datadog tools: five read tools and, unless `readOnly` is set, two write tools that need approval
 * and, unless `allowDelete` is `false`, one delete tool that does too. Throws a `TypeError` when the
 * credentials are not exactly one of the two forms, the site is not allowlisted, or an option is out of
 * range. Options are read as own properties only. The error does not hold a key.
 */
export function createDatadogTools(options: DatadogToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call = (name: DatadogToolName, request: Request, context: ToolExecutionContext) => datadogRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    searchLogsTool(settings, call),
    queryMetricsTool(call),
    listMonitorsTool(settings, call),
    getMonitorTool(call),
    listIncidentsTool(settings, call)
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push(postEventTool(call), scheduleDowntimeTool(call));
  if (own(options, "allowDelete") !== false) tools.push(cancelDowntimeTool(call));
  return tools;
}

// ---------------------------------------------------------------------------------------------------------
// Options

/** A field the caller's object holds itself; inherited fields, even from an `Object.create` base, read as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function isKey(value: unknown): value is string {
  return typeof value === "string" && isPrintable(value, KEY_MAX);
}

function isPrintable(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string, fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createDatadogTools: ${key} must be true or false.`);
  return value;
}

function integerOption(options: object, key: string, fallback: number, min: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`createDatadogTools: ${key} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function readSettings(options: DatadogToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createDatadogTools: options are required.");
  const apiKey = own(options, "apiKey");
  const applicationKey = own(options, "applicationKey");
  const getCredentials = own(options, "getCredentials");
  if (getCredentials !== undefined && typeof getCredentials !== "function") throw new TypeError("createDatadogTools: getCredentials must be a function.");
  const staticKeys = apiKey !== undefined || applicationKey !== undefined;
  if (staticKeys === (getCredentials !== undefined)) {
    throw new TypeError("createDatadogTools: pass either apiKey with applicationKey, or getCredentials, and not both.");
  }
  if (staticKeys) {
    if (apiKey === undefined || applicationKey === undefined) throw new TypeError("createDatadogTools: apiKey and applicationKey go together.");
    if (!isKey(apiKey) || !isKey(applicationKey)) {
      throw new TypeError("createDatadogTools: each key must be a non-empty string of printable ASCII without spaces.");
    }
  }
  const siteOption = own(options, "site");
  const site = siteOption === undefined ? SITES[0] : siteOption;
  if (typeof site !== "string" || !(SITES as readonly string[]).includes(site)) {
    throw new TypeError(`createDatadogTools: site must be one of ${SITES.join(", ")}.`);
  }
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createDatadogTools: fetch must be a function.");
  booleanOption(options, "readOnly", false);
  booleanOption(options, "allowDelete", true);
  return {
    apiKey: apiKey as string | undefined,
    applicationKey: applicationKey as string | undefined,
    getCredentials: getCredentials as Settings["getCredentials"],
    base: `https://api.${site}`,
    fetch: fetchOption as DatadogFetch | undefined,
    timeoutMs: integerOption(options, "timeoutMs", DATADOG_DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
    maxResults: integerOption(options, "maxResults", DEFAULT_MAX_RESULTS, 1, DATADOG_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", DEFAULT_MAX_PAGES, 1, MAX_PAGES_LIMIT),
    includeAttributes: booleanOption(options, "includeAttributes", false)
  };
}

// ---------------------------------------------------------------------------------------------------------
// Tools

type Call = (name: DatadogToolName, request: Request, context: ToolExecutionContext) => Promise<unknown>;

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string, dataClasses: string[]): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses, auth: [API_KEY_AUTH, APP_KEY_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["telemetry"], auth: [API_KEY_AUTH, APP_KEY_AUTH] };
}

const TIME_SCHEMA_NOTE = "an ISO-8601 time such as 2026-11-20T10:00:00Z, or a relative time such as now-15m (units s, m, h, d, w)";

/**
 * `datadog_search_logs`: POST `/api/v2/logs/events/search`, newest first. Each log keeps `timestamp`,
 * `service`, `host`, `status` and `message` (at most 2000 characters), and `attributes` only with
 * `includeAttributes`. The result is `{ logs, truncated }`.
 */
function searchLogsTool(settings: Settings, call: Call): ToolDefinition {
  const name = "datadog_search_logs";
  return {
    name,
    description: `Search Datadog logs, newest first. Follows the API's cursor for up to ${settings.maxPages} pages and ${settings.maxResults} logs; truncated is true when more exist.`,
    inputSchema: objectSchema({
      query: { type: "string", description: `A Datadog log search query, at most ${QUERY_MAX} characters, such as service:checkout status:error.` },
      from: { type: "string", description: `Start of the window: ${TIME_SCHEMA_NOTE}.` },
      to: { type: "string", description: `End of the window: ${TIME_SCHEMA_NOTE}.` },
      limit: { type: "integer", minimum: 1, description: `Logs to return; more than ${settings.maxResults} is lowered to ${settings.maxResults}.` }
    }, ["query", "from", "to"]),
    annotations: readAnnotations("Search Datadog logs", settings.includeAttributes ? ["telemetry", "personal"] : ["telemetry"]),
    async execute(input, context) {
      const query = textField(input, "query", name, QUERY_MAX);
      const from = timeField(input, "from", name);
      const to = timeField(input, "to", name);
      const limit = own(input, "limit");
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) throw invalid(name, "limit must be a positive integer");
      const wanted = Math.min(limit ?? settings.maxResults, settings.maxResults);
      const result = await collect<string, JsonObject>(settings, wanted, async (cursor, remaining) => {
        const page: Record<string, JsonValue> = { limit: remaining };
        if (cursor !== undefined) page.cursor = cursor;
        const body = await call(name, { method: "POST", path: "/api/v2/logs/events/search", body: { filter: { query, from, to }, page, sort: "-timestamp" } }, context);
        sameOriginLink(body, settings, name);
        const data = field(body, "data");
        if (!Array.isArray(data)) throw notAList(name);
        const after = field(field(field(body, "meta"), "page"), "after");
        if (after !== undefined && after !== null && (typeof after !== "string" || !isPrintable(after, 2000))) throw new DatadogToolError(`Datadog ${name} failed: the cursor is unusable.`, "invalid_response");
        return { items: data, next: typeof after === "string" ? after : undefined };
      }, (entry) => projectLog(entry, settings.includeAttributes));
      return { logs: result.records, truncated: result.truncated };
    }
  };
}

/**
 * `datadog_query_metrics`: GET `/api/v1/query`. Each series keeps `metric`, `scope`, `unit` and up to 100
 * `[timestamp, value]` points, with `truncated` when points were dropped. The result is `{ series, truncated }`.
 */
function queryMetricsTool(call: Call): ToolDefinition {
  const name = "datadog_query_metrics";
  return {
    name,
    description: "Run a Datadog metric query over a window of unix seconds. Series keep their metric, scope, unit and up to 100 points.",
    inputSchema: objectSchema({
      query: { type: "string", description: `A Datadog metric query, at most ${QUERY_MAX} characters, such as avg:system.cpu.user{*}.` },
      from: { type: "integer", minimum: 0, description: "Start of the window, in unix seconds." },
      to: { type: "integer", minimum: 1, description: "End of the window, in unix seconds; after from." }
    }, ["query", "from", "to"]),
    annotations: readAnnotations("Query Datadog metrics", ["telemetry"]),
    async execute(input, context) {
      const query = textField(input, "query", name, QUERY_MAX);
      const from = secondsField(input, "from", name);
      const to = secondsField(input, "to", name);
      if (from >= to) throw invalid(name, "from must be before to");
      const body = await call(name, { method: "GET", path: "/api/v1/query", query: [["query", query], ["from", String(from)], ["to", String(to)]] }, context);
      const series = field(body, "series");
      if (!Array.isArray(series)) throw new DatadogToolError(`Datadog ${name} failed: the response has no series.`, "invalid_response");
      const projected = series.slice(0, DATADOG_MAX_RESULTS).map(projectSeries);
      const fit = fitRecords(projected);
      return { series: fit.records, truncated: fit.dropped || series.length > projected.length };
    }
  };
}

/**
 * `datadog_list_monitors`: GET `/api/v1/monitor` with `page` and `page_size`. Each monitor keeps `id`,
 * `name`, `type`, `overallState`, `query` (at most 2000 characters), `tags` and `priority`. The result is
 * `{ monitors, truncated }`.
 */
function listMonitorsTool(settings: Settings, call: Call): ToolDefinition {
  const name = "datadog_list_monitors";
  const pageSize = Math.min(settings.maxResults, 100);
  return {
    name,
    description: `List Datadog monitors, optionally filtered. Returns at most ${settings.maxResults} monitors; truncated is true when more exist.`,
    inputSchema: objectSchema({
      name: { type: "string", description: "Only monitors whose name contains this text." },
      tags: { type: "string", description: "Only monitors that carry these comma-separated tags, such as team:core,env:prod." },
      monitorTags: { type: "string", description: "Only monitors with these comma-separated monitor tags." }
    }, []),
    annotations: readAnnotations("List Datadog monitors", ["telemetry"]),
    async execute(input, context) {
      const filters: Array<readonly [string, string]> = [];
      for (const [key, param] of [["name", "name"], ["tags", "tags"], ["monitorTags", "monitor_tags"]] as const) {
        if (own(input, key) !== undefined) filters.push([param, textField(input, key, name, QUERY_MAX)]);
      }
      const result = await collect<number, JsonObject>(settings, settings.maxResults, async (page) => {
        const index = page ?? 0;
        const body = await call(name, {
          method: "GET", path: "/api/v1/monitor", query: [...filters, ["page", String(index)], ["page_size", String(pageSize)]]
        }, context);
        if (!Array.isArray(body)) throw notAList(name);
        return { items: body, next: body.length >= pageSize ? index + 1 : undefined };
      }, projectMonitor);
      return { monitors: result.records, truncated: result.truncated };
    }
  };
}

/** `datadog_get_monitor`: GET `/api/v1/monitor/{id}`. Keeps the same fields as the list. */
function getMonitorTool(call: Call): ToolDefinition {
  const name = "datadog_get_monitor";
  return {
    name,
    description: "Retrieve one Datadog monitor by its numeric id.",
    inputSchema: objectSchema({ monitorId: { type: ["string", "integer"], description: "The monitor id: 1 to 20 digits." } }, ["monitorId"]),
    annotations: readAnnotations("Get Datadog monitor", ["telemetry"]),
    async execute(input, context) {
      const id = monitorIdField(input, name);
      return projectMonitor(await call(name, { method: "GET", path: `/api/v1/monitor/${encodeURIComponent(id)}` }, context));
    }
  };
}

/**
 * `datadog_list_incidents`: GET `/api/v2/incidents`, paged by `meta.pagination.next_offset`. Each incident
 * keeps `id`, `title`, `state`, `severity`, `created` and `resolved`. The result is `{ incidents, truncated }`.
 */
function listIncidentsTool(settings: Settings, call: Call): ToolDefinition {
  const name = "datadog_list_incidents";
  return {
    name,
    description: `List Datadog incidents. Returns at most ${settings.maxResults} incidents; truncated is true when more exist.`,
    inputSchema: objectSchema({}, []),
    annotations: readAnnotations("List Datadog incidents", ["telemetry"]),
    async execute(_input, context) {
      const result = await collect<number, JsonObject>(settings, settings.maxResults, async (offset, remaining) => {
        const start = offset ?? 0;
        const body = await call(name, {
          method: "GET", path: "/api/v2/incidents", query: [["page[size]", String(Math.min(remaining, 100))], ["page[offset]", String(start)]]
        }, context);
        sameOriginLink(body, settings, name);
        const data = field(body, "data");
        if (!Array.isArray(data)) throw notAList(name);
        const next = field(field(field(body, "meta"), "pagination"), "next_offset");
        return { items: data, next: typeof next === "number" && Number.isSafeInteger(next) && next > start ? next : undefined };
      }, projectIncident);
      return { incidents: result.records, truncated: result.truncated };
    }
  };
}

/** `datadog_post_event`: POST `/api/v1/events`. Returns `{ id, title, url }` of the event. Needs approval; risk `high`. */
function postEventTool(call: Call): ToolDefinition {
  const name = "datadog_post_event";
  return {
    name,
    description: "Post an event to the Datadog event stream. Needs approval.",
    inputSchema: objectSchema({
      title: { type: "string", description: "The event title, at most 500 characters." },
      text: { type: "string", description: "The event body, at most 4000 characters; markdown links are allowed." },
      alertType: { type: "string", enum: [...ALERT_TYPES], description: "The event's severity. Default info." },
      tags: { type: "array", items: { type: "string" }, maxItems: 20, description: "Up to 20 tags of at most 200 characters, such as env:prod." }
    }, ["title", "text"]),
    annotations: writeAnnotations("Post Datadog event", "high"),
    async execute(input, context) {
      const body: Record<string, JsonValue> = { title: textField(input, "title", name, 500), text: textField(input, "text", name, 4000) };
      const alertType = own(input, "alertType");
      if (alertType !== undefined) {
        if (typeof alertType !== "string" || !(ALERT_TYPES as readonly string[]).includes(alertType)) throw invalid(name, `alertType must be one of ${ALERT_TYPES.join(", ")}`);
        body.alert_type = alertType;
      }
      const tags = own(input, "tags");
      if (tags !== undefined) {
        if (!Array.isArray(tags) || tags.length > 20) throw invalid(name, "tags must be an array of at most 20 strings");
        const copy: string[] = [];
        for (const tag of tags as unknown[]) {
          if (typeof tag !== "string" || tag.length === 0 || tag.length > 200) throw invalid(name, "each tag must be a string of 1 to 200 characters");
          copy.push(tag);
        }
        body.tags = copy;
      }
      const answer = await call(name, { method: "POST", path: "/api/v1/events", body }, context);
      const event = field(answer, "event");
      if (typeof event !== "object" || event === null) throw new DatadogToolError(`Datadog ${name} failed: the response has no event.`, "invalid_response");
      const id = field(event, "id_str") ?? field(event, "id");
      const url = field(event, "url");
      return {
        ...(typeof id === "string" || typeof id === "number" ? { id: String(id) } : {}),
        ...pick(event, ["title"]),
        ...(typeof url === "string" && url.length <= 500 ? { url } : {})
      };
    }
  };
}

/**
 * `datadog_schedule_downtime`: POST `/api/v2/downtime` for one monitor, all scopes, from now until `end`
 * (within 7 days). Silences the monitor's alerts. Returns `{ id, status, scope, message, end }`. Risk `critical`.
 */
function scheduleDowntimeTool(call: Call): ToolDefinition {
  const name = "datadog_schedule_downtime";
  return {
    name,
    description: "Silence one monitor's alerts until a time within 7 days. Needs approval.",
    inputSchema: objectSchema({
      monitorId: { type: ["string", "integer"], description: "The monitor to silence: its numeric id." },
      end: { type: "string", description: "When the downtime ends: an ISO-8601 time in the future, at most 7 days away." },
      message: { type: "string", description: "Why the monitor is silenced, at most 500 characters." }
    }, ["monitorId", "end"]),
    annotations: writeAnnotations("Schedule Datadog downtime", "critical"),
    async execute(input, context) {
      const monitorId = Number(monitorIdField(input, name));
      if (!Number.isSafeInteger(monitorId)) throw invalid(name, "monitorId is too large to schedule");
      const end = textField(input, "end", name, 40);
      const ends = isoTime(end);
      const now = Date.now();
      if (ends === undefined || ends <= now || ends > now + DOWNTIME_MAX_MS) throw invalid(name, "end must be an ISO-8601 time in the future, within 7 days");
      const attributes: Record<string, JsonValue> = { monitor_identifier: { monitor_id: monitorId }, scope: "*", schedule: { end } };
      if (own(input, "message") !== undefined) attributes.message = textField(input, "message", name, 500);
      const answer = await call(name, { method: "POST", path: "/api/v2/downtime", body: { data: { type: "downtime", attributes } } }, context);
      const data = field(answer, "data");
      const id = field(data, "id");
      if (typeof id !== "string") throw new DatadogToolError(`Datadog ${name} failed: the response has no downtime.`, "invalid_response");
      const returned = field(data, "attributes");
      const schedule = field(returned, "schedule");
      const finish = field(schedule, "end");
      const message = field(returned, "message");
      return {
        id,
        ...pick(returned, ["status", "scope"]),
        ...(typeof message === "string" ? { message: textStart(message, 500) } : {}),
        ...(typeof finish === "string" ? { end: finish } : {})
      };
    }
  };
}

/** `datadog_cancel_downtime`: DELETE `/api/v2/downtime/{uuid}`. Returns `{ canceled: true, downtimeId }`. Needs approval; risk `critical`. */
function cancelDowntimeTool(call: Call): ToolDefinition {
  const name = "datadog_cancel_downtime";
  return {
    name,
    description: "Cancel a scheduled Datadog downtime so the monitor alerts again. Needs approval.",
    inputSchema: objectSchema({ downtimeId: { type: "string", description: "The downtime's UUID." } }, ["downtimeId"]),
    annotations: writeAnnotations("Cancel Datadog downtime", "critical"),
    async execute(input, context) {
      const value = own(input, "downtimeId");
      if (typeof value !== "string" || !isUuid(value)) throw invalid(name, "downtimeId must be a UUID");
      await call(name, { method: "DELETE", path: `/api/v2/downtime/${encodeURIComponent(value)}` }, context);
      return { canceled: true, downtimeId: value };
    }
  };
}

// ---------------------------------------------------------------------------------------------------------
// Paging

interface Page<S> {
  readonly items: unknown[];
  readonly next: S | undefined;
}

/**
 * Follow the API's own `next` state for at most `maxPages` pages and `wanted` records. A record that does
 * not project is skipped. The result is cut at {@link DATADOG_MAX_RESULT_BYTES}, whole records only.
 */
async function collect<S, T extends JsonObject>(
  settings: Settings,
  wanted: number,
  load: (state: S | undefined, remaining: number) => Promise<Page<S>>,
  project: (entry: unknown) => T | undefined
): Promise<{ records: T[]; truncated: boolean }> {
  const records: T[] = [];
  let truncated = false;
  let state: S | undefined;
  for (let pages = 1; ; pages += 1) {
    const page = await load(state, wanted - records.length);
    for (const entry of page.items) {
      if (records.length >= wanted) {
        truncated = true;
        break;
      }
      const projected = project(entry);
      if (projected !== undefined) records.push(projected);
    }
    if (page.next === undefined) break;
    if (records.length >= wanted || pages >= settings.maxPages) {
      truncated = true;
      break;
    }
    state = page.next;
  }
  const fit = fitRecords(records);
  return { records: fit.records, truncated: truncated || fit.dropped };
}

function fitRecords<T extends JsonValue>(records: T[]): { records: T[]; dropped: boolean } {
  let size = 0;
  const kept: T[] = [];
  for (const record of records) {
    size += JSON.stringify(record).length + 1;
    if (size > DATADOG_MAX_RESULT_BYTES) return { records: kept, dropped: true };
    kept.push(record);
  }
  return { records: kept, dropped: false };
}

/** Datadog also sends a `links.next` URL; the connector follows cursors only, and refuses a link that leaves the pinned origin. */
function sameOriginLink(body: unknown, settings: Settings, tool: string): void {
  const next = field(field(body, "links"), "next");
  if (next === undefined || next === null) return;
  let origin: string | undefined;
  try {
    origin = typeof next === "string" ? new URL(next).origin : undefined;
  } catch {
    origin = undefined;
  }
  if (origin !== settings.base) throw new DatadogToolError(`Datadog ${tool} failed: the next page link leaves the Datadog API.`, "invalid_response");
}

function notAList(tool: string): DatadogToolError {
  return new DatadogToolError(`Datadog ${tool} failed: the response is not a list.`, "invalid_response");
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, bounded hand-written checks)

function invalid(tool: string, problem: string): DatadogToolError {
  return new DatadogToolError(`Datadog ${tool} failed: ${problem}.`, "invalid_input");
}

function textField(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  return value;
}

function secondsField(input: JsonObject, key: string, tool: string): number {
  const value = own(input, key);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(tool, `${key} must be unix seconds, a non-negative integer`);
  return value;
}

function isDigits(value: string, min: number, max: number): boolean {
  if (value.length < min || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function monitorIdField(input: JsonObject, tool: string): string {
  const value = own(input, "monitorId");
  const text = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  if (typeof text !== "string" || !isDigits(text, 1, 20)) throw invalid(tool, "monitorId must be 1 to 20 digits");
  return text;
}

function isUuid(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < 36; i += 1) {
    const code = value.charCodeAt(i);
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (code !== 45) return false;
    } else if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70))) {
      return false;
    }
  }
  return true;
}

function timeField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || (!isRelativeTime(value) && isoTime(value) === undefined)) throw invalid(tool, `${key} must be an ISO-8601 time or a relative time such as now-15m`);
  return value;
}

/** `now`, or `now` then `+` or `-`, 1 to 6 digits and one unit of s, m, h, d or w. */
function isRelativeTime(value: string): boolean {
  if (!value.startsWith("now")) return false;
  if (value.length === 3) return true;
  if (value.length < 6 || value.length > 11) return false;
  const sign = value[3];
  const unit = value[value.length - 1]!;
  return (sign === "+" || sign === "-") && "smhdw".includes(unit) && isDigits(value.slice(4, -1), 1, 6);
}

/** Milliseconds since the epoch for `YYYY-MM-DDTHH:MM:SS[.f...](Z|+HH:MM|-HH:MM)`, or `undefined` for anything else. */
function isoTime(value: string): number | undefined {
  if (value.length < 20 || value.length > 40) return undefined;
  if (!isDigits(value.slice(0, 4), 4, 4) || value[4] !== "-" || !isDigits(value.slice(5, 7), 2, 2) || value[7] !== "-" || !isDigits(value.slice(8, 10), 2, 2)) return undefined;
  if (value[10] !== "T" || !isDigits(value.slice(11, 13), 2, 2) || value[13] !== ":" || !isDigits(value.slice(14, 16), 2, 2) || value[16] !== ":" || !isDigits(value.slice(17, 19), 2, 2)) return undefined;
  let at = 19;
  if (value[at] === ".") {
    let end = at + 1;
    while (end < value.length && value.charCodeAt(end) >= 48 && value.charCodeAt(end) <= 57) end += 1;
    if (end === at + 1 || end - at - 1 > 9) return undefined;
    at = end;
  }
  const zone = value.slice(at);
  const offsetOk = zone === "Z" || (zone.length === 6 && (zone[0] === "+" || zone[0] === "-") && isDigits(zone.slice(1, 3), 2, 2) && zone[3] === ":" && isDigits(zone.slice(4, 6), 2, 2));
  if (!offsetOk) return undefined;
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31 || Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function queryString(query: ReadonlyArray<readonly [string, string]> | undefined): string {
  if (query === undefined || query.length === 0) return "";
  return `?${query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&")}`;
}

function statusCode(status: number): DatadogToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

async function resolveCredentials(settings: Settings, tool: string, settle: <T>(work: Promise<T>) => Promise<T>): Promise<DatadogCredentials> {
  const unavailable = () => new DatadogToolError(`Datadog ${tool} failed: the keys could not be read.`, "credential_unavailable");
  const getCredentials = settings.getCredentials;
  let apiKey: unknown = settings.apiKey;
  let applicationKey: unknown = settings.applicationKey;
  if (getCredentials !== undefined) {
    try {
      const credentials = await settle(Promise.resolve().then(() => getCredentials()));
      apiKey = field(credentials, "apiKey");
      applicationKey = field(credentials, "applicationKey");
    } catch (error) {
      if (error instanceof DatadogToolError) throw error;
      throw unavailable();
    }
  }
  if (!isKey(apiKey) || !isKey(applicationKey)) throw unavailable();
  return { apiKey, applicationKey };
}

async function datadogRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const signalField: unknown = ownField(context ?? {}, "signal");
  const outer = signalField instanceof AbortSignal ? signalField : undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: DatadogToolErrorCode, status?: number): DatadogToolError => new DatadogToolError(`Datadog ${tool} failed: ${problem}`, code, status);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the key lookup, the request and reading the answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): DatadogToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const credentials = await resolveCredentials(settings, tool, settle);
  const url = `${settings.base}${request.path}${queryString(request.query)}`;
  const headers: Record<string, string> = {
    "DD-API-KEY": credentials.apiKey,
    "DD-APPLICATION-KEY": credentials.applicationKey,
    Accept: "application/json"
  };
  if (request.body !== undefined) headers["Content-Type"] = "application/json";
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as DatadogFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
      method: request.method,
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      redirect: "manual",
      signal
    })));
    status = response.status;
    ok = response.ok;
    text = await settle(Promise.resolve().then(() => response.text()));
  } catch (error) {
    if (error instanceof DatadogToolError) throw error;
    if (signal.aborted) throw stopped();
    throw fail("the request did not complete.", "http_error");
  }
  if (!ok) throw fail(`HTTP ${status}.`, statusCode(status), status);
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw fail("the response is not JSON.", "invalid_response");
  }
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function camel(key: string): string {
  const parts = key.split("_");
  return parts.map((part, index) => index === 0 ? part : `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join("");
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[camel(key)] = v;
  }
  return out;
}

function capped(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? textStart(value, max) : undefined;
}

function projectLog(entry: unknown, includeAttributes: boolean): JsonObject | undefined {
  const attributes = field(entry, "attributes");
  if (typeof attributes !== "object" || attributes === null) return undefined;
  const out: Record<string, JsonValue> = { ...pick(attributes, ["timestamp", "service", "host", "status"]) };
  const message = capped(field(attributes, "message"), MESSAGE_MAX);
  if (message !== undefined) out.message = message;
  const extra = field(attributes, "attributes");
  if (includeAttributes && typeof extra === "object" && extra !== null && !Array.isArray(extra)) {
    const text = JSON.stringify(extra);
    if (text.length <= ATTRIBUTES_MAX_BYTES) out.attributes = JSON.parse(text) as JsonObject;
  }
  return out;
}

function projectSeries(entry: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(entry, ["metric", "scope"]) };
  const units = field(entry, "unit");
  if (Array.isArray(units)) {
    const first = units.find((unit) => typeof field(unit, "name") === "string");
    if (first !== undefined) out.unit = field(first, "name") as string;
  }
  const list = field(entry, "pointlist");
  const points: JsonValue[] = [];
  let truncated = false;
  if (Array.isArray(list)) {
    for (const point of list) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const [time, value] = point as unknown[];
      if (typeof time !== "number" || (value !== null && typeof value !== "number")) continue;
      if (points.length >= POINTS_MAX) {
        truncated = true;
        break;
      }
      points.push([time, value as number | null]);
    }
  }
  return { ...out, points, truncated };
}

function stringTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((tag): tag is string => typeof tag === "string").slice(0, 50).map((tag) => textStart(tag, 200));
}

function projectMonitor(entry: unknown): JsonObject {
  const out: Record<string, JsonValue> = { ...pick(entry, ["id", "name", "type", "overall_state", "priority"]) };
  const query = capped(field(entry, "query"), MESSAGE_MAX);
  if (query !== undefined) out.query = query;
  const tags = stringTags(field(entry, "tags"));
  if (tags !== undefined) out.tags = tags;
  return out;
}

function projectIncident(entry: unknown): JsonObject | undefined {
  const id = field(entry, "id");
  if (typeof id !== "string") return undefined;
  const attributes = field(entry, "attributes");
  const fields = field(attributes, "fields");
  const choice = (key: string): JsonValue | undefined => {
    const nested = field(field(fields, key), "value");
    const direct = field(attributes, key);
    const value = typeof nested === "string" ? nested : direct;
    return typeof value === "string" ? value : undefined;
  };
  const state = choice("state");
  const severity = choice("severity");
  return {
    id,
    ...pick(attributes, ["title", "created", "resolved"]),
    ...(state !== undefined ? { state } : {}),
    ...(severity !== undefined ? { severity } : {})
  };
}
import { textStart } from "../society-text-cut.js";
