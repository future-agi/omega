/**
 * Native Typeform connector: tools an agent uses to list forms, read a form's questions and read the
 * responses to a form and, behind approval, to create a form and delete responses.
 *
 * Every request goes to the Typeform Create API at `https://api.typeform.com` (or `https://api.eu.typeform.com`
 * with `region: "eu"`) with the token in the `Authorization` header only. The token stays out of every URL,
 * tool result, error and trace. Errors carry the HTTP status and Typeform's machine error code; the response
 * body stays out of them. Results are compact projections of Typeform objects: a form keeps its id, title and
 * questions (id, title, type, required, and `parentId` for a question inside a group), a response keeps its id,
 * submission time and the answer values. Email and phone answers are left out unless the `includeContact`
 * option is `true`. No request follows a redirect, and no URL from a response is requested: a page is asked
 * for by a page number or by the token of the last response, on the pinned API base.
 *
 * Read tools are `readOnly` and low risk. Every write tool is `destructive` with risk `"high"`, and the delete
 * tool is `"critical"`, so the runtime asks the `approveTool` handler before each call and refuses the call
 * when there is none. `readOnly: true` drops every write and delete tool, `allowDelete: false` drops only the
 * delete tool.
 */

import { ownField } from "../own-fields.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolAuthRequirement, ToolDefinition, ToolExecutionContext, ToolRiskLevel } from "../types.js";

/** Milliseconds a request may take before it is aborted, unless `timeoutMs` overrides it. */
export const TYPEFORM_DEFAULT_TIMEOUT_MS = 30_000;

/** The most records one list call returns. `maxResults` can only lower it. */
export const TYPEFORM_MAX_RESULTS = 200;

/** Records a list call returns when `maxResults` is not set. */
export const TYPEFORM_DEFAULT_MAX_RESULTS = 25;

/** Pages one list call fetches at most, unless `maxPages` lowers or raises it (up to 100). */
export const TYPEFORM_DEFAULT_MAX_PAGES = 10;

/** The most characters a tool result's JSON holds. A longer list loses its last whole records and is marked `truncated`. */
export const TYPEFORM_MAX_RESULT_BYTES = 65_536;

const API_BASE_URLS = { us: "https://api.typeform.com", eu: "https://api.eu.typeform.com" } as const;
const MAX_PAGES_LIMIT = 100;
const FORMS_PAGE_SIZE_MAX = 200;
const RESPONSES_PAGE_SIZE_MAX = 1000;
const MAX_SEARCH_CHARS = 200;
const MAX_ID_CHARS = 64;
const MAX_CURSOR_CHARS = 256;
const MAX_TIME_CHARS = 40;
const MAX_FORM_TITLE_CHARS = 200;
const MAX_FIELD_TITLE_CHARS = 500;
const MAX_NEW_FIELDS = 50;
const MAX_DELETE_IDS = 25;
const MAX_FORM_FIELDS = 200;
const MAX_FIELD_DEPTH = 3;
const MAX_ANSWERS = 100;
const MAX_ANSWER_TEXT_CHARS = 2000;
const MAX_CHOICES = 50;
const NEW_FIELD_TYPES = ["short_text", "long_text", "email", "number", "yes_no", "date", "website", "phone_number", "rating", "opinion_scale"] as const;

/** The names of the tools {@link createTypeformTools} returns. */
export type TypeformToolName =
  | "typeform_list_forms"
  | "typeform_get_form"
  | "typeform_list_responses"
  | "typeform_create_form"
  | "typeform_delete_responses";

/**
 * The part of `fetch` the connector uses. The global `fetch` satisfies it; a test passes a stand-in that
 * records each request. The connector sets `redirect: "manual"` on every request, so a 3xx answer reaches the caller as
 * an `http_error`.
 */
export type TypeformFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly signal: AbortSignal;
    readonly redirect?: "manual";
  }
) => Promise<{ readonly status: number; readonly ok: boolean; text(): Promise<string> }>;

/** Options for {@link createTypeformTools}. Pass exactly one of `token` and `getToken`. */
export interface TypeformToolsOptions {
  /** A Typeform personal access token or OAuth access token. Sent only in the `Authorization` header. */
  readonly token?: string;
  /**
   * Returns the token for each request instead of a fixed `token`, for a token that expires or lives in a
   * secret store. A rejection fails the call with code `credential_unavailable`, without its message.
   */
  readonly getToken?: () => string | Promise<string>;
  /** The `fetch` each request goes through. Default: `globalThis.fetch`, read when the request is made. */
  readonly fetch?: TypeformFetch;
  /** The data center of the account: `"us"` (`api.typeform.com`, the default) or `"eu"` (`api.eu.typeform.com`). */
  readonly region?: "us" | "eu";
  /** Milliseconds before a request is aborted with code `timeout`: an integer from 1 to 2147483647. Default {@link TYPEFORM_DEFAULT_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** The most records one list call returns, from 1 to {@link TYPEFORM_MAX_RESULTS}. Default {@link TYPEFORM_DEFAULT_MAX_RESULTS}. */
  readonly maxResults?: number;
  /** The most pages one list call fetches, from 1 to 100. Default {@link TYPEFORM_DEFAULT_MAX_PAGES}. */
  readonly maxPages?: number;
  /** Return only the read tools, so the agent cannot change anything in Typeform. Only `true` or `false`. Default `false`. */
  readonly readOnly?: boolean;
  /** Offer `typeform_delete_responses`. Only `true` or `false`; `readOnly: true` removes it regardless. Default `true`. */
  readonly allowDelete?: boolean;
  /** Include email and phone answers in `typeform_list_responses`. Only `true` or `false`. Default `false`. */
  readonly includeContact?: boolean;
}

/** Why a Typeform tool call failed. */
export type TypeformToolErrorCode =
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
 * A failed Typeform call. The message names the tool, the HTTP status and Typeform's error code; it leaves out
 * the token, the query, the request body and the response body.
 */
export class TypeformToolError extends Error {
  /** What failed. */
  readonly code: TypeformToolErrorCode;
  /** The HTTP status Typeform answered with, when it answered. */
  readonly status: number | undefined;
  /** Typeform's own machine error code, such as `AUTHENTICATION_FAILED`, when it sent a plain one. */
  readonly typeformCode: string | undefined;

  constructor(message: string, code: TypeformToolErrorCode, status?: number, typeformCode?: string) {
    super(message);
    this.name = "TypeformToolError";
    this.code = code;
    this.status = status;
    this.typeformCode = typeformCode;
  }
}

const TYPEFORM_AUTH: ToolAuthRequirement = {
  type: "http",
  scheme: "bearer",
  name: "typeform",
  description: "A Typeform personal access token or OAuth access token."
};

const DATA_CLASSES = ["form_responses"];

interface Settings {
  readonly token: string | undefined;
  readonly getToken: (() => string | Promise<string>) | undefined;
  readonly fetch: TypeformFetch | undefined;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxPages: number;
  readonly includeContact: boolean;
}

type Query = Array<readonly [string, string]>;

interface Request {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: Query;
  readonly body?: JsonObject;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

/**
 * Create the Typeform tools: three read tools and, unless `readOnly` is set, one write tool and (unless
 * `allowDelete` is `false`) one delete tool, both of which need approval. Throws a `TypeError` when neither
 * or both of `token` and `getToken` are given, or an option is out of range or not of its type. Options are
 * read as own properties only.
 *
 * Results: `typeform_list_forms` returns `{ forms: [{ id, title, lastUpdatedAt }], truncated }`;
 * `typeform_get_form` returns `{ id, title, fields: [{ id, title, type, required, parentId? }], truncated }`, where
 * the questions inside a group follow the group with its id as `parentId` (at most 200 questions in all);
 * `typeform_list_responses` returns `{ responses: [{ responseId, submittedAt, answers }], truncated }`, where
 * an answer is `{ fieldId, type, <value> }` (at most 100 answers per response, text cut at 2000 characters);
 * `typeform_create_form` returns `{ id, title, displayUrl }`; `typeform_delete_responses` returns
 * `{ deleted, formId, count }`, where `count` is the number of ids sent. A list or form result whose JSON would
 * pass {@link TYPEFORM_MAX_RESULT_BYTES} loses its last whole records and is marked `truncated`.
 */
export function createTypeformTools(options: TypeformToolsOptions): ToolDefinition[] {
  const settings = readSettings(options);
  const tools: ToolDefinition[] = [
    {
      name: "typeform_list_forms",
      description: `List Typeform forms (id, title, lastUpdatedAt), optionally by a title search. Returns at most ${settings.maxResults} records.`,
      inputSchema: objectSchema({
        search: { type: "string", description: `Only forms whose title contains this text, 1 to ${MAX_SEARCH_CHARS} characters.` }
      }, []),
      annotations: readAnnotations("List Typeform forms"),
      async execute(input, context) {
        const query: Query = [];
        if (own(input, "search") !== undefined) query.push(["search", textField(input, "search", "typeform_list_forms", MAX_SEARCH_CHARS)]);
        return pageItems(settings, "typeform_list_forms", context, "/forms", query, "page", "forms", projectFormEntry);
      }
    },
    {
      name: "typeform_get_form",
      description: "Get a Typeform form's title and questions (id, title, type, required; a question inside a group has the group's id as parentId). Logic jumps and settings are not returned.",
      inputSchema: objectSchema({ formId: { type: "string", description: "The form id." } }, ["formId"]),
      annotations: readAnnotations("Get Typeform form"),
      async execute(input, context) {
        const id = idField(input, "formId", "typeform_get_form");
        return projectForm(await json(settings, "typeform_get_form", { method: "GET", path: `/forms/${encodeURIComponent(id)}` }, context));
      }
    },
    {
      name: "typeform_list_responses",
      description: `List the responses to a Typeform form, newest first (responseId, submittedAt, answers). Returns at most ${settings.maxResults} records. ${settings.includeContact ? "Email and phone answers are included." : "Email and phone answers are left out."}`,
      inputSchema: objectSchema({
        formId: { type: "string", description: "The form id." },
        since: { type: "string", description: "Only responses submitted at or after this ISO 8601 time, such as 2026-11-01T00:00:00Z." },
        until: { type: "string", description: "Only responses submitted at or before this ISO 8601 time." },
        completed: { type: "boolean", description: "True: only completed responses. False: only partial ones." }
      }, ["formId"]),
      annotations: readAnnotations("List Typeform responses"),
      async execute(input, context) {
        const id = idField(input, "formId", "typeform_list_responses");
        const query: Query = [];
        for (const key of ["since", "until"] as const) {
          if (own(input, key) !== undefined) query.push([key, timeField(input, key, "typeform_list_responses")]);
        }
        const completed = own(input, "completed");
        if (completed !== undefined) {
          if (typeof completed !== "boolean") throw invalid("typeform_list_responses", "completed must be true or false");
          query.push(["completed", String(completed)]);
        }
        return pageItems(settings, "typeform_list_responses", context, `/forms/${encodeURIComponent(id)}/responses`, query, "before", "responses",
          (entry) => projectResponse(entry, settings.includeContact));
      }
    }
  ];
  if (own(options, "readOnly") === true) return tools;
  tools.push({
    name: "typeform_create_form",
    description: `Create a Typeform form with a title and up to ${MAX_NEW_FIELDS} simple questions. Needs approval.`,
    inputSchema: objectSchema({
      title: { type: "string", description: `The form title, 1 to ${MAX_FORM_TITLE_CHARS} characters.` },
      fields: {
        type: "array",
        minItems: 1,
        maxItems: MAX_NEW_FIELDS,
        description: `The questions, 1 to ${MAX_NEW_FIELDS}.`,
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: `The question, 1 to ${MAX_FIELD_TITLE_CHARS} characters.` },
            type: { type: "string", enum: [...NEW_FIELD_TYPES], description: "The question type." }
          },
          required: ["title", "type"],
          additionalProperties: false
        }
      }
    }, ["title", "fields"]),
    annotations: writeAnnotations("Create Typeform form", "high"),
    async execute(input, context) {
      const title = textField(input, "title", "typeform_create_form", MAX_FORM_TITLE_CHARS);
      const fields = newFields(own(input, "fields"));
      const form = await json(settings, "typeform_create_form", { method: "POST", path: "/forms", body: { title, fields } }, context);
      const display = field(field(form, "_links"), "display");
      return {
        ...pick(form, ["id", "title"]),
        ...(typeof display === "string" && httpsUrl(display) ? { displayUrl: display } : {})
      };
    }
  });
  if (own(options, "allowDelete") === false) return tools;
  tools.push({
    name: "typeform_delete_responses",
    description: `Permanently delete 1 to ${MAX_DELETE_IDS} responses of a Typeform form by response id. Typeform has no trash for responses. Needs approval.`,
    inputSchema: objectSchema({
      formId: { type: "string", description: "The form id." },
      responseIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_DELETE_IDS, description: `The response ids to delete, 1 to ${MAX_DELETE_IDS}.` }
    }, ["formId", "responseIds"]),
    annotations: writeAnnotations("Delete Typeform responses", "critical"),
    async execute(input, context) {
      const id = idField(input, "formId", "typeform_delete_responses");
      const raw = own(input, "responseIds");
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DELETE_IDS) {
        throw invalid("typeform_delete_responses", `responseIds must list 1 to ${MAX_DELETE_IDS} response ids`);
      }
      const ids = raw.map((value: unknown) => idValue(value, "responseIds", "typeform_delete_responses"));
      await request(settings, "typeform_delete_responses", {
        method: "DELETE", path: `/forms/${encodeURIComponent(id)}/responses`, query: [["included_response_ids", ids.join(",")]]
      }, context);
      return { deleted: true, formId: id, count: ids.length };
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

/** A Typeform token is printable ASCII with no spaces; anything else would be refused or mangled by fetch. */
function tokenOk(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function booleanOption(options: object, key: string): boolean {
  const value = own(options, key);
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`createTypeformTools: ${key} must be true or false.`);
  return value === true;
}

function integerOption(options: object, key: string, fallback: number, max: number): number {
  const value = own(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new TypeError(`createTypeformTools: ${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function readSettings(options: TypeformToolsOptions): Settings {
  if (typeof options !== "object" || options === null) throw new TypeError("createTypeformTools: options are required.");
  const token = own(options, "token");
  const getToken = own(options, "getToken");
  if (token !== undefined && !tokenOk(token)) {
    throw new TypeError("createTypeformTools: token must be a non-empty string of printable ASCII without spaces.");
  }
  if (getToken !== undefined && typeof getToken !== "function") throw new TypeError("createTypeformTools: getToken must be a function.");
  if ((token === undefined) === (getToken === undefined)) throw new TypeError("createTypeformTools: pass exactly one of token and getToken.");
  const fetchOption = own(options, "fetch");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new TypeError("createTypeformTools: fetch must be a function.");
  const regionOption = own(options, "region");
  const region = regionOption === undefined ? "us" : regionOption;
  if (region !== "us" && region !== "eu") throw new TypeError('createTypeformTools: region must be "us" or "eu".');
  booleanOption(options, "readOnly");
  booleanOption(options, "allowDelete");
  return {
    token: token as string | undefined,
    getToken: getToken as (() => string | Promise<string>) | undefined,
    fetch: fetchOption as TypeformFetch | undefined,
    baseUrl: API_BASE_URLS[region],
    timeoutMs: integerOption(options, "timeoutMs", TYPEFORM_DEFAULT_TIMEOUT_MS, 2_147_483_647),
    maxResults: integerOption(options, "maxResults", TYPEFORM_DEFAULT_MAX_RESULTS, TYPEFORM_MAX_RESULTS),
    maxPages: integerOption(options, "maxPages", TYPEFORM_DEFAULT_MAX_PAGES, MAX_PAGES_LIMIT),
    includeContact: booleanOption(options, "includeContact")
  };
}

// ---------------------------------------------------------------------------------------------------------
// Schemas and annotations

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function readAnnotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: DATA_CLASSES, auth: [TYPEFORM_AUTH] };
}

function writeAnnotations(title: string, risk: ToolRiskLevel): ToolAnnotations {
  return { title, destructive: true, openWorld: true, risk, dataClasses: DATA_CLASSES, auth: [TYPEFORM_AUTH] };
}

// ---------------------------------------------------------------------------------------------------------
// Input validation (own properties only, hand-written bounded checks)

function invalid(tool: string, problem: string): TypeformToolError {
  return new TypeformToolError(`Typeform ${tool} failed: ${problem}.`, "invalid_input");
}

function isWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** A form or response id: 1 to 64 ASCII letters, digits, underscores or hyphens. The length is checked first, then each character. */
function idValue(value: unknown, key: string, tool: string): string {
  const bad = invalid(tool, `${key} must be an id of 1 to ${MAX_ID_CHARS} letters, digits, underscores or hyphens`);
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_CHARS) throw bad;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isWordCode(code) && code !== 95 && code !== 45) throw bad;
  }
  return value;
}

function idField(input: JsonObject, key: string, tool: string): string {
  return idValue(own(input, key), key, tool);
}

/** Free text: a string of 1 to `max` characters without control characters. */
function textField(input: JsonObject, key: string, tool: string, max: number): string {
  const value = own(input, key);
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalid(tool, `${key} must be a string of 1 to ${max} characters`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) throw invalid(tool, `${key} must not hold control characters`);
  }
  return value;
}

/** An ISO 8601 time: at most 40 characters of digits and `-:TZ+.`, and a date `Date.parse` accepts. */
function timeField(input: JsonObject, key: string, tool: string): string {
  const value = own(input, key);
  const bad = invalid(tool, `${key} must be an ISO 8601 time such as 2026-11-01T00:00:00Z`);
  if (typeof value !== "string" || value.length < 10 || value.length > MAX_TIME_CHARS) throw bad;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const digit = c >= 48 && c <= 57;
    if (!digit && c !== 45 && c !== 58 && c !== 84 && c !== 90 && c !== 43 && c !== 46) throw bad;
  }
  if (Number.isNaN(Date.parse(value))) throw bad;
  return value;
}

function newFields(value: unknown): JsonObject[] {
  const tool = "typeform_create_form";
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_NEW_FIELDS) throw invalid(tool, `fields must list 1 to ${MAX_NEW_FIELDS} questions`);
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw invalid(tool, "each question must be an object with a title and a type");
    const keys = Object.keys(item);
    if (keys.some((key) => key !== "title" && key !== "type")) throw invalid(tool, "a question holds only a title and a type");
    const object = item as JsonObject;
    const title = textField(object, "title", tool, MAX_FIELD_TITLE_CHARS);
    const type = own(object, "type");
    if (typeof type !== "string" || !(NEW_FIELD_TYPES as readonly string[]).includes(type)) {
      throw invalid(tool, `type must be one of ${NEW_FIELD_TYPES.join(", ")}`);
    }
    return { title, type };
  });
}

/** A page cursor Typeform returned: the token of a response, not a URL or a path. */
function cursorOk(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CURSOR_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!isWordCode(c) && c !== 45 && c !== 95) return false;
  }
  return true;
}

function httpsUrl(value: string): boolean {
  if (value.length > 2048) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

function encodeQuery(query: Query): string {
  return query.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

function codeOf(status: number): TypeformToolErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "http_error";
}

/** Typeform's machine error code: 1 to 64 ASCII letters, digits or underscores; anything else is dropped. */
function plainCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return undefined;
  for (let i = 0; i < value.length; i += 1) {
    if (!isWordCode(value.charCodeAt(i)) && value.charCodeAt(i) !== 95) return undefined;
  }
  return value;
}

/** What one tool call needs to talk to Typeform: the token, a deadline that also covers the run's signal, and error makers. */
interface Session {
  token(): Promise<string>;
  send(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Answer>;
  fail(problem: string, code: TypeformToolErrorCode, status?: number, typeformCode?: string): TypeformToolError;
}

async function withSession<T>(settings: Settings, tool: string, context: ToolExecutionContext, work: (session: Session) => Promise<T>): Promise<T> {
  const outer = ownField(context ?? {}, "signal") as AbortSignal | undefined;
  const cancelled = (): boolean => outer?.aborted === true;
  const fail = (problem: string, code: TypeformToolErrorCode, status?: number, typeformCode?: string): TypeformToolError =>
    new TypeformToolError(`Typeform ${tool} failed: ${problem}`, code, status, typeformCode);
  if (cancelled()) throw fail("the call was cancelled.", "aborted");
  // One deadline covers the token lookup, every request and reading each answer, and so does the run's signal,
  // even when the injected fetch ignores `signal`.
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
  const stopped = (): TypeformToolError => cancelled()
    ? fail("the call was cancelled.", "aborted")
    : fail(`no answer within ${settings.timeoutMs} ms.`, "timeout");
  const settle = <U>(promise: Promise<U>): Promise<U> => new Promise<U>((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const onAbort = (): void => reject(stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); }
    );
  });
  const session: Session = {
    async token() {
      let token: unknown = settings.token;
      const getToken = settings.getToken;
      if (getToken !== undefined) {
        try {
          token = await settle(Promise.resolve().then(() => getToken()));
        } catch (error) {
          if (error instanceof TypeformToolError) throw error;
          throw fail("the token could not be read.", "credential_unavailable");
        }
      }
      if (!tokenOk(token)) throw fail("the token could not be read.", "credential_unavailable");
      return token;
    },
    async send(url, init) {
      const fetchImpl = settings.fetch ?? (globalThis.fetch as unknown as TypeformFetch | undefined);
      if (typeof fetchImpl !== "function") throw fail("no fetch is available.", "http_error");
      try {
        const response = await settle(Promise.resolve().then(() => fetchImpl(url, { ...init, signal, redirect: "manual" })));
        const text = response.status >= 300 && response.status < 400 ? "" : await settle(Promise.resolve().then(() => response.text()));
        return { status: response.status, text };
      } catch (error) {
        if (error instanceof TypeformToolError) throw error;
        if (signal.aborted) throw stopped();
        throw fail("the request did not complete.", "http_error");
      }
    },
    fail
  };
  return work(session);
}

function parseJson(text: string): unknown {
  try {
    return text === "" ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function call(session: Session, req: Request, settings: Settings): Promise<{ readonly status: number; readonly body: unknown }> {
  const token = await session.token();
  const query = req.query === undefined || req.query.length === 0 ? "" : `?${encodeQuery(req.query)}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (req.body !== undefined) headers["Content-Type"] = "application/json";
  const answer = await session.send(`${settings.baseUrl}${req.path}${query}`, {
    method: req.method,
    headers,
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) })
  });
  const body = parseJson(answer.text);
  if (answer.status < 200 || answer.status >= 300) {
    const typeformCode = plainCode(field(body, "code"));
    throw session.fail(`HTTP ${answer.status}${typeformCode === undefined ? "" : ` (${typeformCode})`}.`, codeOf(answer.status), answer.status, typeformCode);
  }
  return { status: answer.status, body };
}

/** One request whose answer may be empty (a delete answers 204). */
function request(settings: Settings, tool: string, req: Request, context: ToolExecutionContext): Promise<unknown> {
  return withSession(settings, tool, context, async (session) => (await call(session, req, settings)).body);
}

/** One request whose answer must be a JSON object. */
async function json(settings: Settings, tool: string, req: Request, context: ToolExecutionContext): Promise<JsonObject> {
  const body = await request(settings, tool, req, context);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new TypeformToolError(`Typeform ${tool} failed: the response is not a JSON object.`, "invalid_response");
  }
  return body as JsonObject;
}

/**
 * Collect items across pages. A page is asked for with a page number (forms) or with the `token` of the last
 * response (responses), on the pinned API base, so no response can send a request to another host: a link in
 * an answer is not read, and a cursor that is not a plain token is refused. The loop stops at
 * `maxResults` records or `maxPages` pages, and `truncated` says more existed.
 */
async function pageItems(
  settings: Settings,
  tool: string,
  context: ToolExecutionContext,
  path: string,
  base: Query,
  cursor: "page" | "before",
  key: string,
  project: (entry: unknown) => JsonObject
): Promise<JsonObject> {
  return withSession(settings, tool, context, async (session) => {
    const entries: JsonObject[] = [];
    const pageMax = cursor === "page" ? FORMS_PAGE_SIZE_MAX : RESPONSES_PAGE_SIZE_MAX;
    const fixedSize = Math.min(pageMax, settings.maxResults);
    let before: string | undefined;
    let fetched = 0;
    let more = false;
    for (let page = 1; page <= settings.maxPages; page += 1) {
      const size = cursor === "page" ? fixedSize : Math.min(pageMax, settings.maxResults - entries.length);
      const query: Query = [...base, ["page_size", String(size)]];
      if (cursor === "page") query.push(["page", String(page)]);
      else if (before !== undefined) query.push(["before", before]);
      const answer = await call(session, { method: "GET", path, query }, settings);
      const list = field(answer.body, "items");
      if (!Array.isArray(list)) throw session.fail("the response is not a list.", "invalid_response");
      const room = settings.maxResults - entries.length;
      for (const entry of list.slice(0, room)) entries.push(project(entry));
      const overflow = list.length > room;
      fetched += list.length;
      const total = field(answer.body, cursor === "page" ? "page_count" : "total_items");
      let next: boolean;
      if (list.length === 0) next = false;
      else if (typeof total === "number") next = cursor === "page" ? page < total : fetched < total;
      else next = list.length >= size;
      more = overflow || next;
      if (!more || entries.length >= settings.maxResults) break;
      if (cursor === "before") {
        const last = list[list.length - 1];
        const raw = field(last, "token") ?? field(last, "response_id");
        if (typeof raw !== "string" || !cursorOk(raw)) throw session.fail("the next page cursor is not a plain token.", "invalid_response");
        before = raw;
      }
    }
    return fitResult(key, entries, more);
  });
}

/**
 * Keep the leading whole records whose JSON fits {@link TYPEFORM_MAX_RESULT_BYTES} together with `head` and the
 * `truncated` flag. Each record is serialised once, so the work grows with the number of records.
 */
function fitResult(key: string, entries: JsonObject[], truncatedAlready: boolean, head: JsonObject = {}): JsonObject {
  // `false` is one character longer than `true`, so this budget holds whichever flag the result ends with.
  let size = JSON.stringify({ ...head, [key]: [], truncated: false }).length;
  let kept = 0;
  for (const entry of entries) {
    const next = size + JSON.stringify(entry).length + (kept === 0 ? 0 : 1);
    if (next > TYPEFORM_MAX_RESULT_BYTES) break;
    size = next;
    kept += 1;
  }
  return { ...head, [key]: entries.slice(0, kept), truncated: truncatedAlready || kept < entries.length };
}

// ---------------------------------------------------------------------------------------------------------
// Projections: whitelisted fields, own properties only.

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function camel(key: string): string {
  let out = "";
  for (let i = 0; i < key.length; i += 1) {
    const c = key[i]!;
    if (c === "_" && i + 1 < key.length) {
      i += 1;
      out += key[i]!.toUpperCase();
    } else {
      out += c;
    }
  }
  return out;
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    const v = field(value, key);
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[camel(key)] = v;
  }
  return out;
}

function projectFormEntry(value: unknown): JsonObject {
  return pick(value, ["id", "title", "last_updated_at"]);
}

/**
 * A form's questions in order, with the questions inside a group, inline group or matrix (its
 * `properties.fields`) right after it and carrying its id as `parentId`. Nesting is read at most
 * {@link MAX_FIELD_DEPTH} levels deep and at most {@link MAX_FORM_FIELDS} questions are kept in all; a question
 * left out for either bound, or for the result size, sets `truncated`.
 */
function projectForm(value: unknown): JsonObject {
  const fields: JsonObject[] = [];
  const state = { truncated: false };
  const visit = (list: unknown, parentId: string | undefined, depth: number): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (fields.length >= MAX_FORM_FIELDS) {
        state.truncated = true;
        return;
      }
      const entry: Record<string, JsonValue> = {
        ...pick(item, ["id", "title", "type"]),
        required: field(field(item, "validations"), "required") === true
      };
      if (parentId !== undefined) entry.parentId = parentId;
      fields.push(entry);
      const nested = field(field(item, "properties"), "fields");
      if (!Array.isArray(nested) || nested.length === 0) continue;
      const id = field(item, "id");
      if (depth >= MAX_FIELD_DEPTH || typeof id !== "string") state.truncated = true;
      else visit(nested, id, depth + 1);
    }
  };
  visit(field(value, "fields"), undefined, 1);
  return fitResult("fields", fields, state.truncated, pick(value, ["id", "title"]));
}

function projectResponse(value: unknown, includeContact: boolean): JsonObject {
  const id = field(value, "response_id") ?? field(value, "token");
  const out: Record<string, JsonValue> = {};
  if (typeof id === "string") out.responseId = id;
  Object.assign(out, pick(value, ["submitted_at"]));
  const answers = field(value, "answers");
  const projected: JsonObject[] = [];
  if (Array.isArray(answers)) {
    for (const answer of answers.slice(0, MAX_ANSWERS)) {
      const item = projectAnswer(answer, includeContact);
      if (item !== undefined) projected.push(item);
    }
  }
  out.answers = projected;
  return out;
}

/** One answer as `{ fieldId, type, <value> }`; an answer of a type with no plain value (a file, a payment) is left out. */
function projectAnswer(value: unknown, includeContact: boolean): JsonObject | undefined {
  const fieldId = field(field(value, "field"), "id");
  const type = field(value, "type");
  if (typeof fieldId !== "string" || typeof type !== "string") return undefined;
  const head = { fieldId, type };
  switch (type) {
    case "text": {
      const text = field(value, "text");
      return typeof text === "string" ? { ...head, text: textStart(text, MAX_ANSWER_TEXT_CHARS) } : undefined;
    }
    case "number": {
      const number = field(value, "number");
      return typeof number === "number" ? { ...head, number } : undefined;
    }
    case "boolean": {
      const flag = field(value, "boolean");
      return typeof flag === "boolean" ? { ...head, boolean: flag } : undefined;
    }
    case "date":
    case "url": {
      const text = field(value, type);
      return typeof text === "string" ? { ...head, [type]: textStart(text, MAX_ANSWER_TEXT_CHARS) } : undefined;
    }
    case "choice": {
      const choice = field(value, "choice");
      const label = field(choice, "label") ?? field(choice, "other");
      return typeof label === "string" ? { ...head, choice: textStart(label, MAX_ANSWER_TEXT_CHARS) } : undefined;
    }
    case "choices": {
      const labels = field(field(value, "choices"), "labels");
      const other = field(field(value, "choices"), "other");
      const list = Array.isArray(labels) ? labels.filter((label): label is string => typeof label === "string") : [];
      if (typeof other === "string") list.push(other);
      return Array.isArray(labels) || typeof other === "string"
        ? { ...head, choices: list.slice(0, MAX_CHOICES).map((label) => textStart(label, MAX_ANSWER_TEXT_CHARS)) }
        : undefined;
    }
    case "email":
    case "phone_number": {
      if (!includeContact) return undefined;
      const text = field(value, type);
      return typeof text === "string" ? { ...head, [camel(type)]: textStart(text, MAX_ANSWER_TEXT_CHARS) } : undefined;
    }
    default:
      return undefined;
  }
}
import { textStart } from "../society-text-cut.js";
