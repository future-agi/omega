/**
 * Native HubSpot connector: tools an agent uses to search and read contacts, companies, deals and tickets, to list
 * their properties and associations, and, behind approval, to create and update records, add notes and archive
 * records.
 *
 * Every request goes to the HubSpot CRM API (`https://api.hubapi.com`) with the bearer token in the
 * `Authorization` header only. The module does no OAuth: pass a private app token, a personal access token or an
 * OAuth access token you obtained elsewhere (for example from a hosted connector) as `token`, or return it from
 * `getToken`. The token does not appear in a tool result, an error or a trace. Errors carry the HTTP status and
 * HubSpot's short error category, not the message, the body, the query or the token. Results are compact
 * projections of HubSpot objects, bounded in size, and made of whole items only.
 *
 * API references: CRM objects https://developers.hubspot.com/docs/api/crm/understanding-the-crm,
 * search https://developers.hubspot.com/docs/api/crm/search, properties https://developers.hubspot.com/docs/api/crm/properties,
 * associations https://developers.hubspot.com/docs/api/crm/associations, notes https://developers.hubspot.com/docs/api/crm/notes.
 *
 * Read tools are `readOnly` and low risk (the search is a POST but changes nothing). Every write tool is
 * `destructive` with risk `"high"` (archiving: `"critical"`), so the runtime asks the `approveTool` handler before
 * each call and refuses the call when there is none.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const HUBSPOT_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one tool call returns. `maxResults` can only lower it; it defaults to 100. */
export const HUBSPOT_MAX_RESULTS = 200;

const HUBSPOT_API_ORIGIN = "https://api.hubapi.com";
const DEFAULT_MAX_RESULTS = 100;
const DEFAULT_MAX_PAGES = 5;
const MAX_PAGES = 20;
const MAX_PAGE_SIZE = 100;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_FILTERS = 5;
const MAX_PROPERTY_NAMES = 50;
const MAX_PROPERTY_VALUE_CHARS = 1000;
const MAX_TOKEN_CHARS = 4096;
// The largest delay a Node timer accepts; a larger or fractional timeoutMs would fail every call at run time.
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_RETRY_AFTER_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 500;
const MAX_NOTE_ASSOCIATIONS = 10;

/** The names of the tools {@link createHubSpotTools} returns. */
export type HubSpotToolName =
  | "hubspot_search_objects"
  | "hubspot_get_object"
  | "hubspot_list_properties"
  | "hubspot_list_associations"
  | "hubspot_create_object"
  | "hubspot_update_object"
  | "hubspot_create_note"
  | "hubspot_delete_object";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request.
 */
export type HubSpotFetch = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal }
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** Options for {@link createHubSpotTools}. Pass exactly one of `token` and `getToken`. */
export interface HubSpotToolsOptions {
  /** A HubSpot private app token, personal access token or OAuth access token. Sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that rotates or lives in a secret
   * store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: HubSpotFetch;
  /**
   * Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default
   * {@link HUBSPOT_DEFAULT_TIMEOUT_MS}.
   */
  readonly timeoutMs?: number;
  /** The most records one call returns, from 1 to {@link HUBSPOT_MAX_RESULTS}. Default 100. */
  readonly maxResults?: number;
  /** The most pages one search or association call follows, from 1 to 20. Default 5. */
  readonly maxPages?: number;
  /**
   * Return only the read tools, so the agent cannot change anything in HubSpot. `true` or `false`; any other value
   * throws a `TypeError`. Default `false`.
   */
  readonly readOnly?: boolean;
  /**
   * Return `hubspot_delete_object`, which archives a record and asks approval on every call. Set `false` to leave it
   * out. `true` or `false`; any other value throws a `TypeError`. Ignored with `readOnly`. Default `true`.
   */
  readonly allowDelete?: boolean;
  /**
   * The API origin, for tests only: an `https` origin, or `http` on a loopback host, with no path, query or
   * credentials. Default `https://api.hubapi.com`.
   */
  readonly baseUrl?: string;
}

/** Why a HubSpot tool call failed. */
export type HubSpotToolErrorCode =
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
 * A failed HubSpot call. The message names the tool, the HTTP status and HubSpot's short error category; it does
 * not hold the token, the request or the response body.
 */
export class HubSpotToolError extends Error {
  /** What failed. */
  readonly code: HubSpotToolErrorCode;
  /** The HTTP status HubSpot answered with, when it answered. */
  readonly status: number | undefined;
  /** HubSpot's error category, such as `VALIDATION_ERROR` or `MISSING_SCOPES`, when it sent a short one. */
  readonly category: string | undefined;

  constructor(message: string, code: HubSpotToolErrorCode, status?: number, category?: string) {
    super(message);
    this.name = "HubSpotToolError";
    this.code = code;
    this.status = status;
    this.category = category;
  }
}

const HUBSPOT_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "hubspot",
  description: "A HubSpot private app token, personal access token or OAuth access token."
};

const OBJECT_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
const ASSOCIATION_TARGETS = [...OBJECT_TYPES, "notes", "tasks", "calls", "emails", "meetings"] as const;
const OPERATORS = ["EQ", "NEQ", "GT", "LT", "CONTAINS_TOKEN"] as const;
// HubSpot-defined association type ids from a note to a record.
const NOTE_ASSOCIATION_TYPE: Record<(typeof OBJECT_TYPES)[number], number> = { contacts: 202, companies: 190, deals: 214, tickets: 228 };

interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: JsonObject;
  /** A read: a 429 is retried once. Writes are never retried. */
  readonly read: boolean;
}

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: HubSpotFetch | undefined;
  readonly origin: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly readOnly: boolean;
  readonly allowDelete: boolean;
}

/**
 * Create the HubSpot tools: four read tools and, unless `readOnly` is `true`, four write tools that ask approval on
 * every call, `hubspot_delete_object` (which archives a record) included unless `allowDelete` is `false`. Throws a
 * `TypeError` when neither or both of `token` and `getToken` are given, when `readOnly` or `allowDelete` is not
 * `true` or `false`, or when an option is out of range. Options are read as own properties only.
 */
export function createHubSpotTools(options: HubSpotToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const call = (name: string, request: Request, context: ToolExecutionContext) => hubspotRequest(settings, name, request, context);
  const tools: ToolDefinition[] = [
    {
      name: "hubspot_search_objects",
      description: `Search HubSpot contacts, companies, deals or tickets by text and by filters (EQ, NEQ, GT, LT, CONTAINS_TOKEN on named properties, at most ${MAX_FILTERS}, all must match). Returns at most ${settings.maxResults} records; when truncated is true, pass nextAfter as after for the next page.`,
      inputSchema: objectSchema({
        objectType: OBJECT_TYPE_SCHEMA,
        query: { type: "string", description: "Free text matched against the default searchable properties." },
        filters: {
          type: "array",
          maxItems: MAX_FILTERS,
          description: "Every filter must match.",
          items: objectSchema({
            propertyName: { type: "string", description: "The property's internal name, such as email." },
            operator: { type: "string", enum: [...OPERATORS] },
            value: { type: ["string", "number"] }
          }, ["propertyName", "operator", "value"])
        },
        properties: PROPERTIES_SCHEMA,
        limit: { type: "integer", minimum: 1, description: `Records to return; more than ${settings.maxResults} is lowered to ${settings.maxResults}.` },
        after: { type: "string", description: "The nextAfter of the previous result." }
      }, ["objectType"]),
      annotations: readAnnotations("Search HubSpot records"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_search_objects");
        const query = optionalText(input, "query", "hubspot_search_objects", 500);
        const filters = filterList(input, "hubspot_search_objects");
        const properties = nameList(input, "properties", "hubspot_search_objects");
        const target = limitField(input, settings, "hubspot_search_objects");
        let after = optionalCursor(input, "hubspot_search_objects");
        const records: JsonObject[] = [];
        let total: number | undefined;
        let truncated = false;
        let cut = false;
        for (let page = 0; page < settings.maxPages; page += 1) {
          const body: Record<string, JsonValue> = { limit: Math.min(target - records.length, MAX_PAGE_SIZE) };
          if (query !== undefined) body.query = query;
          if (filters.length > 0) body.filterGroups = [{ filters }];
          if (properties.length > 0) body.properties = properties;
          if (after !== undefined) body.after = after;
          const answer = await call("hubspot_search_objects", { method: "POST", path: `/crm/v3/objects/${objectType}/search`, body, read: true }, context);
          const results = field(answer, "results");
          if (!Array.isArray(results)) throw new HubSpotToolError("HubSpot hubspot_search_objects failed: the response has no results list.", "invalid_response");
          const totalValue = field(answer, "total");
          if (typeof totalValue === "number" && Number.isSafeInteger(totalValue)) total = totalValue;
          const room = target - records.length;
          if (results.length > room) cut = true;
          for (const result of results.slice(0, room)) records.push(projectObject(result));
          const next = nextCursor(answer);
          after = next;
          if (cut || records.length >= target || next === undefined) {
            truncated = cut || next !== undefined;
            break;
          }
          if (page === settings.maxPages - 1) truncated = true;
        }
        const fitted = fitWhole(records);
        const complete = !cut && fitted.length === records.length;
        return {
          results: fitted,
          ...(total === undefined ? {} : { total }),
          truncated: truncated || !complete,
          ...(truncated && complete && after !== undefined ? { nextAfter: after } : {})
        };
      }
    },
    {
      name: "hubspot_get_object",
      description: "Retrieve one HubSpot record by id, with the properties you name and, optionally, the ids of associated records.",
      inputSchema: objectSchema({
        objectType: OBJECT_TYPE_SCHEMA,
        id: ID_SCHEMA,
        properties: PROPERTIES_SCHEMA,
        associations: { type: "array", items: { type: "string", enum: [...ASSOCIATION_TARGETS] }, description: "Object types whose associated record ids to include." }
      }, ["objectType", "id"]),
      annotations: readAnnotations("Get HubSpot record"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_get_object");
        const id = idField(input, "id", "hubspot_get_object");
        const properties = nameList(input, "properties", "hubspot_get_object");
        const associations = enumList(input, "associations", ASSOCIATION_TARGETS, "hubspot_get_object");
        const query: Array<readonly [string, string]> = [];
        if (properties.length > 0) query.push(["properties", properties.join(",")]);
        if (associations.length > 0) query.push(["associations", associations.join(",")]);
        return projectObject(await call("hubspot_get_object", { method: "GET", path: `/crm/v3/objects/${objectType}/${encodeURIComponent(id)}`, query, read: true }, context));
      }
    },
    {
      name: "hubspot_list_properties",
      description: `List the properties of a HubSpot object type: internal name, label, type and, for choice properties, up to ${MAX_OPTIONS} options. Use it to learn the names to pass to the other tools.`,
      inputSchema: objectSchema({ objectType: OBJECT_TYPE_SCHEMA }, ["objectType"]),
      annotations: readAnnotations("List HubSpot properties"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_list_properties");
        const answer = await call("hubspot_list_properties", { method: "GET", path: `/crm/v3/properties/${objectType}`, read: true }, context);
        const results = field(answer, "results");
        if (!Array.isArray(results)) throw new HubSpotToolError("HubSpot hubspot_list_properties failed: the response has no results list.", "invalid_response");
        const kept = results.slice(0, settings.maxResults).map(projectProperty);
        const fitted = fitWhole(kept);
        return { results: fitted, truncated: results.length > fitted.length };
      }
    },
    {
      name: "hubspot_list_associations",
      description: `List the records of one type that a HubSpot record is associated with. Returns at most ${settings.maxResults} ids; when truncated is true, pass nextAfter as after for the next page.`,
      inputSchema: objectSchema({
        objectType: OBJECT_TYPE_SCHEMA,
        id: ID_SCHEMA,
        toObjectType: { type: "string", enum: [...ASSOCIATION_TARGETS], description: "The type of the associated records." },
        after: { type: "string", description: "The nextAfter of the previous result." }
      }, ["objectType", "id", "toObjectType"]),
      annotations: readAnnotations("List HubSpot associations"),
      async execute(input, context) {
        const tool = "hubspot_list_associations";
        const objectType = objectTypeField(input, "objectType", tool);
        const id = idField(input, "id", tool);
        const toObjectType = enumField(input, "toObjectType", ASSOCIATION_TARGETS, tool);
        let after = optionalCursor(input, tool);
        const records: JsonObject[] = [];
        let truncated = false;
        let cut = false;
        for (let page = 0; page < settings.maxPages; page += 1) {
          const query: Array<readonly [string, string]> = [["limit", String(Math.min(settings.maxResults - records.length, MAX_PAGE_SIZE))]];
          if (after !== undefined) query.push(["after", after]);
          const answer = await call(tool, { method: "GET", path: `/crm/v4/objects/${objectType}/${encodeURIComponent(id)}/associations/${toObjectType}`, query, read: true }, context);
          const results = field(answer, "results");
          if (!Array.isArray(results)) throw new HubSpotToolError(`HubSpot ${tool} failed: the response has no results list.`, "invalid_response");
          const room = settings.maxResults - records.length;
          if (results.length > room) cut = true;
          for (const result of results.slice(0, room)) records.push(projectAssociation(result));
          const next = nextCursor(answer);
          after = next;
          if (cut || records.length >= settings.maxResults || next === undefined) {
            truncated = cut || next !== undefined;
            break;
          }
          if (page === settings.maxPages - 1) truncated = true;
        }
        const fitted = fitWhole(records);
        const complete = !cut && fitted.length === records.length;
        return { results: fitted, truncated: truncated || !complete, ...(truncated && complete && after !== undefined ? { nextAfter: after } : {}) };
      }
    }
  ];
  if (settings.readOnly) return tools;
  tools.push(
    {
      name: "hubspot_create_object",
      description: "Create a HubSpot contact, company, deal or ticket from named properties. Needs approval.",
      inputSchema: objectSchema({ objectType: OBJECT_TYPE_SCHEMA, properties: PROPERTY_VALUES_SCHEMA }, ["objectType", "properties"]),
      annotations: writeAnnotations("Create HubSpot record", "high"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_create_object");
        const properties = propertyValues(input, "hubspot_create_object");
        return projectObject(await call("hubspot_create_object", { method: "POST", path: `/crm/v3/objects/${objectType}`, body: { properties }, read: false }, context));
      }
    },
    {
      name: "hubspot_update_object",
      description: "Update the named properties of one HubSpot record; other properties are unchanged. Needs approval.",
      inputSchema: objectSchema({ objectType: OBJECT_TYPE_SCHEMA, id: ID_SCHEMA, properties: PROPERTY_VALUES_SCHEMA }, ["objectType", "id", "properties"]),
      annotations: writeAnnotations("Update HubSpot record", "high"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_update_object");
        const id = idField(input, "id", "hubspot_update_object");
        const properties = propertyValues(input, "hubspot_update_object");
        return projectObject(await call("hubspot_update_object", { method: "PATCH", path: `/crm/v3/objects/${objectType}/${encodeURIComponent(id)}`, body: { properties }, read: false }, context));
      }
    },
    {
      name: "hubspot_create_note",
      description: `Add a note to the timeline of one to ${MAX_NOTE_ASSOCIATIONS} HubSpot contacts, companies, deals or tickets. Needs approval.`,
      inputSchema: objectSchema({
        body: { type: "string", description: "The note text, at most 65536 characters." },
        associations: {
          type: "array",
          minItems: 1,
          maxItems: MAX_NOTE_ASSOCIATIONS,
          items: objectSchema({ objectType: OBJECT_TYPE_SCHEMA, id: ID_SCHEMA }, ["objectType", "id"])
        }
      }, ["body", "associations"]),
      annotations: writeAnnotations("Create HubSpot note", "high"),
      async execute(input, context) {
        const tool = "hubspot_create_note";
        const text = own(input, "body");
        if (typeof text !== "string" || text.length === 0 || text.length > 65_536) throw invalid(tool, "body must be a string of 1 to 65536 characters");
        const list = own(input, "associations");
        if (!Array.isArray(list) || list.length === 0 || list.length > MAX_NOTE_ASSOCIATIONS) throw invalid(tool, `associations must hold 1 to ${MAX_NOTE_ASSOCIATIONS} records`);
        const associations: JsonObject[] = list.map((entry: unknown) => {
          if (!isRecord(entry)) throw invalid(tool, "each association must be an object");
          const type = enumField(entry as JsonObject, "objectType", OBJECT_TYPES, tool);
          const id = idField(entry as JsonObject, "id", tool);
          return { to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_ASSOCIATION_TYPE[type] }] };
        });
        const body: JsonObject = { properties: { hs_note_body: text, hs_timestamp: new Date().toISOString() }, associations };
        return projectObject(await call(tool, { method: "POST", path: "/crm/v3/objects/notes", body, read: false }, context));
      }
    }
  );
  if (settings.allowDelete) {
    tools.push({
      name: "hubspot_delete_object",
      description: "Archive a HubSpot record: HubSpot moves it to the recycle bin and it can be restored there for a limited time. Needs approval.",
      inputSchema: objectSchema({ objectType: OBJECT_TYPE_SCHEMA, id: ID_SCHEMA }, ["objectType", "id"]),
      annotations: writeAnnotations("Archive HubSpot record", "critical"),
      async execute(input, context) {
        const objectType = objectTypeField(input, "objectType", "hubspot_delete_object");
        const id = idField(input, "id", "hubspot_delete_object");
        await call("hubspot_delete_object", { method: "DELETE", path: `/crm/v3/objects/${objectType}/${encodeURIComponent(id)}`, read: false }, context);
        return { id, archived: true };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Character checks are loops over a length-checked string, so no pattern runs over unbounded input.
function isPrintable(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function isId(value: string): boolean {
  if (value.length === 0 || value.length > 20) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function isPropertyName(value: string): boolean {
  if (value.length === 0 || value.length > 100) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const letter = code >= 0x61 && code <= 0x7a;
    const digit = code >= 0x30 && code <= 0x39;
    if (i === 0 ? !letter : !(letter || digit || code === 0x5f)) return false;
  }
  return true;
}

function isCategory(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!((code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) || code === 0x5f)) return false;
  }
  return true;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** A boolean option: absent reads as `fallback`; anything but `true` or `false` throws, without echoing the value. */
function booleanOption(options: HubSpotToolsOptions, key: "readOnly" | "allowDelete", fallback: boolean): boolean {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(`createHubSpotTools: ${key} must be true or false.`);
  return value;
}

function readSettings(options: HubSpotToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createHubSpotTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && (typeof token !== "string" || !isPrintable(token, MAX_TOKEN_CHARS))) {
    throw new TypeError("createHubSpotTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createHubSpotTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createHubSpotTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createHubSpotTools: fetch must be a function.");
  const baseUrl = own(options, "baseUrl") ?? HUBSPOT_API_ORIGIN;
  if (typeof baseUrl !== "string" || baseUrl.length > 200) throw new TypeError("createHubSpotTools: baseUrl must be an origin.");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TypeError("createHubSpotTools: baseUrl must be an origin.");
  }
  const allowed = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback(parsed.hostname));
  if (!allowed || parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError("createHubSpotTools: baseUrl must be an https origin (http only on a loopback host) with no path, query or credentials.");
  }
  const timeoutMs = own(options, "timeoutMs") ?? HUBSPOT_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`createHubSpotTools: timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  const maxResults = own(options, "maxResults") ?? DEFAULT_MAX_RESULTS;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > HUBSPOT_MAX_RESULTS) {
    throw new TypeError(`createHubSpotTools: maxResults must be an integer from 1 to ${HUBSPOT_MAX_RESULTS}.`);
  }
  const maxPages = own(options, "maxPages") ?? DEFAULT_MAX_PAGES;
  if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES) {
    throw new TypeError(`createHubSpotTools: maxPages must be an integer from 1 to ${MAX_PAGES}.`);
  }
  const readOnly = booleanOption(options, "readOnly", false);
  const allowDelete = booleanOption(options, "allowDelete", true);
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as HubSpotFetch | undefined,
    origin: parsed.origin,
    timeoutMs,
    maxResults,
    maxPages,
    readOnly,
    allowDelete
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

const MAX_OPTIONS = 25;

const OBJECT_TYPE_SCHEMA: JsonObject = { type: "string", enum: [...OBJECT_TYPES], description: "The kind of record." };
const ID_SCHEMA: JsonObject = { type: "string", description: "The record id: 1 to 20 digits." };
const PROPERTIES_SCHEMA: JsonObject = {
  type: "array",
  maxItems: MAX_PROPERTY_NAMES,
  items: { type: "string" },
  description: "Internal names of the properties to return (lowercase letters, digits and underscores). Omitted: HubSpot's default set."
};
const PROPERTY_VALUES_SCHEMA: JsonObject = {
  type: "object",
  additionalProperties: { type: ["string", "number", "boolean"] },
  description: "Property internal names and their values. Use hubspot_list_properties for the names."
};

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["crm"], auth: [HUBSPOT_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: ["crm"], auth: [HUBSPOT_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, before any request)

function invalid(tool: string, problem: string): HubSpotToolError {
  return new HubSpotToolError(`HubSpot ${tool} failed: ${problem}.`, "invalid_input");
}

function enumField<T extends string>(input: JsonObject, key: string, allowed: readonly T[], tool: string): T {
  const value = own(input, key);
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid(tool, `${key} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function objectTypeField(input: JsonObject, key: string, tool: string): (typeof OBJECT_TYPES)[number] {
  return enumField(input, key, OBJECT_TYPES, tool);
}

function idField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  if (typeof value !== "string" || !isId(value)) throw invalid(tool, `${key} must be a HubSpot id of 1 to 20 digits`);
  return value;
}

function optionalText(input: JsonObject, key: string, tool: string, max: number): string | undefined {
  const value = own(input, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw invalid(tool, `${key} must be a string of at most ${max} characters`);
  return value;
}

function optionalCursor(input: JsonObject, tool: string): string | undefined {
  const value = own(input, "after");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isPrintable(value, 200)) throw invalid(tool, "after must be the nextAfter of a previous result");
  return value;
}

function limitField(input: JsonObject, settings: Settings, tool: string): number {
  const value = own(input, "limit");
  if (value === undefined) return settings.maxResults;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw invalid(tool, "limit must be a positive integer");
  return Math.min(value, settings.maxResults);
}

function nameList(input: JsonObject, key: string, tool: string): string[] {
  const value = own(input, key);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PROPERTY_NAMES) throw invalid(tool, `${key} must be a list of at most ${MAX_PROPERTY_NAMES} property names`);
  return value.map((name: unknown) => {
    if (typeof name !== "string" || !isPropertyName(name)) throw invalid(tool, `${key} must hold property internal names (lowercase letters, digits and underscores, at most 100 characters)`);
    return name;
  });
}

function enumList<T extends string>(input: JsonObject, key: string, allowed: readonly T[], tool: string): T[] {
  const value = own(input, key);
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > allowed.length) throw invalid(tool, `${key} must be a list of ${allowed.join(", ")}`);
  return value.map((entry: unknown) => {
    if (typeof entry !== "string" || !(allowed as readonly string[]).includes(entry)) throw invalid(tool, `${key} must be a list of ${allowed.join(", ")}`);
    return entry as T;
  });
}

function filterList(input: JsonObject, tool: string): JsonObject[] {
  const value = own(input, "filters");
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FILTERS) throw invalid(tool, `filters must be a list of at most ${MAX_FILTERS}`);
  return value.map((entry: unknown) => {
    if (!isRecord(entry)) throw invalid(tool, "each filter must be an object");
    const filter = entry as JsonObject;
    const propertyName = own(filter, "propertyName");
    if (typeof propertyName !== "string" || !isPropertyName(propertyName)) throw invalid(tool, "a filter's propertyName must be a property internal name");
    const operator = enumField(filter, "operator", OPERATORS, tool);
    const value = own(filter, "value");
    const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
    if (typeof text !== "string" || text.length > 500) throw invalid(tool, "a filter's value must be a string or number of at most 500 characters");
    return { propertyName, operator, value: text };
  });
}

function propertyValues(input: JsonObject, tool: string): JsonObject {
  const value = own(input, "properties");
  if (!isRecord(value)) throw invalid(tool, "properties must be an object");
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 100) throw invalid(tool, "properties must hold 1 to 100 properties");
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const entry = value[key];
    if (!isPropertyName(key)) throw invalid(tool, "property names must be internal names (lowercase letters, digits and underscores, at most 100 characters)");
    if (typeof entry === "string" ? entry.length > 65_536 : !(typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry)))) {
      throw invalid(tool, "property values must be strings (at most 65536 characters), numbers or booleans");
    }
    out[key] = entry as JsonValue;
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_REQUEST_BYTES) throw invalid(tool, "properties are too large");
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
      if (error instanceof HubSpotToolError) throw error;
      throw new HubSpotToolError(`HubSpot ${tool} failed: the token could not be read.`, "credential_unavailable");
    }
  }
  if (typeof token !== "string" || !isPrintable(token, MAX_TOKEN_CHARS)) {
    throw new HubSpotToolError(`HubSpot ${tool} failed: the token could not be read.`, "credential_unavailable");
  }
  return token;
}

function statusCode(status: number): HubSpotToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "http_error";
}

/** Milliseconds to wait before the one retry of a 429: the `Retry-After` seconds, capped. */
function retryDelay(header: string | null): number {
  if (header === null || header.length === 0 || header.length > 10) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_AFTER_MS);
}

async function hubspotRequest(settings: Settings, tool: string, request: Request, context: ToolExecutionContext): Promise<unknown> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: HubSpotToolErrorCode, status?: number, category?: string): HubSpotToolError =>
    new HubSpotToolError(`HubSpot ${tool} failed: ${problem}`, code, status, category);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, the requests and reading the answers, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): HubSpotToolError => cancelled() ? fail("the call was cancelled.", "aborted") : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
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
  const pause = (ms: number): Promise<void> => settle(new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const token = await resolveToken(settings, tool, settle);
  const params = new URLSearchParams();
  for (const [key, value] of request.query ?? []) params.append(key, value);
  const query = params.toString();
  const url = `${settings.origin}${request.path}${query === "" ? "" : `?${query}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  let body: string | undefined;
  if (request.body !== undefined) {
    body = JSON.stringify(request.body);
    if (new TextEncoder().encode(body).length > MAX_REQUEST_BYTES) throw fail("the request is too large.", "invalid_input");
    headers["Content-Type"] = "application/json";
  }
  const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as HubSpotFetch | undefined);
  if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
  for (let attempt = 0; ; attempt += 1) {
    let status: number;
    let ok: boolean;
    let retryAfter: string | null = null;
    let text: string;
    try {
      const response = await settle(Promise.resolve().then(() => fetchImpl(url, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal
      })));
      status = response.status;
      ok = response.ok;
      if (status === 429) retryAfter = response.headers.get("Retry-After");
      text = await settle(Promise.resolve().then(() => response.text()));
    } catch (error) {
      if (error instanceof HubSpotToolError) throw error;
      if (signal.aborted) throw stopped();
      throw fail("the request did not complete.", "http_error");
    }
    if (status === 429 && request.read && attempt === 0) {
      await pause(retryDelay(retryAfter));
      continue;
    }
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!ok) {
      const raw = field(parsed, "category");
      const category = typeof raw === "string" && isCategory(raw) ? raw : undefined;
      throw fail(`HTTP ${status}${category === undefined ? "" : ` (${category})`}.`, statusCode(status), status, category);
    }
    if (request.method === "DELETE" && text === "") return undefined;
    if (!isRecord(parsed)) throw fail("the response is not a JSON object.", "invalid_response");
    return parsed;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only, bounded, whole items only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** HubSpot's next-page cursor, the only paging field followed; a link in the response is never used. */
function nextCursor(answer: unknown): string | undefined {
  const after = field(field(field(answer, "paging"), "next"), "after");
  return typeof after === "string" && isPrintable(after, 200) ? after : undefined;
}

function fitWhole<T extends JsonObject>(items: T[]): T[] {
  const kept: T[] = [];
  let bytes = 2;
  for (const item of items) {
    bytes += new TextEncoder().encode(JSON.stringify(item)).length + 1;
    if (bytes > MAX_RESULT_BYTES) break;
    kept.push(item);
  }
  return kept;
}

function projectObject(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  const id = field(value, "id");
  if (typeof id === "string") out.id = id;
  const properties = field(value, "properties");
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const kept: Record<string, JsonValue> = {};
    let count = 0;
    for (const key of Object.keys(properties)) {
      const entry = (properties as Record<string, unknown>)[key];
      if (typeof entry !== "string" || !isPropertyName(key) || count >= 40) continue;
      kept[key] = entry.length > MAX_PROPERTY_VALUE_CHARS ? textStart(entry, MAX_PROPERTY_VALUE_CHARS) : entry;
      count += 1;
    }
    out.properties = kept;
  }
  for (const key of ["createdAt", "updatedAt"] as const) {
    const entry = field(value, key);
    if (typeof entry === "string" && entry.length <= 40) out[key] = entry;
  }
  if (typeof field(value, "archived") === "boolean") out.archived = field(value, "archived") as boolean;
  const associations = field(value, "associations");
  if (isRecord(associations)) {
    const kept: Record<string, JsonValue> = {};
    for (const type of ASSOCIATION_TARGETS) {
      const results = field(field(associations, type), "results");
      if (!Array.isArray(results)) continue;
      const ids: string[] = [];
      for (const entry of results.slice(0, 50)) {
        const associated = field(entry, "id");
        if (typeof associated === "string" && isId(associated)) ids.push(associated);
      }
      kept[type] = ids;
    }
    if (Object.keys(kept).length > 0) out.associations = kept;
  }
  return out;
}

function shortText(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? (value.length > max ? textStart(value, max) : value) : undefined;
}

function projectProperty(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of ["name", "type", "fieldType"] as const) {
    const text = shortText(field(value, key), 100);
    if (text !== undefined) out[key] = text;
  }
  const label = shortText(field(value, "label"), 200);
  if (label !== undefined) out.label = label;
  const options = field(value, "options");
  if (Array.isArray(options) && options.length > 0) {
    out.options = options.slice(0, MAX_OPTIONS).map((option: unknown) => ({
      ...(shortText(field(option, "label"), 100) === undefined ? {} : { label: shortText(field(option, "label"), 100)! }),
      ...(shortText(field(option, "value"), 100) === undefined ? {} : { value: shortText(field(option, "value"), 100)! })
    }));
  }
  return out;
}

function projectAssociation(value: unknown): JsonObject {
  const out: Record<string, JsonValue> = {};
  const to = field(value, "toObjectId");
  if (typeof to === "number" && Number.isSafeInteger(to)) out.id = String(to);
  else if (typeof to === "string" && isId(to)) out.id = to;
  const types = field(value, "associationTypes");
  if (Array.isArray(types)) {
    out.types = types.slice(0, 5).map((entry: unknown) => {
      const type: Record<string, JsonValue> = {};
      const category = shortText(field(entry, "category"), 40);
      if (category !== undefined) type.category = category;
      const typeId = field(entry, "typeId");
      if (typeof typeId === "number" && Number.isSafeInteger(typeId)) type.typeId = typeId;
      const label = shortText(field(entry, "label"), 100);
      if (label !== undefined) type.label = label;
      return type;
    });
  }
  return out;
}
import { textStart } from "../society-text-cut.js";
