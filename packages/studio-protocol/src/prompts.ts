// studio-prompt/1: a prompt hub for `omega prompt push|pull`. Versions are core's PromptVersion exactly as `promptVersionToJson`
// writes it, appended per prompt id and never changed; a tag is a movable pointer to one version.
import { StudioProtocolError } from "./errors.js";
import { refuseProviderFileId } from "./provider-file-id.js";
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from "./json.js";

/** The protocol name every prompt reply carries. */
export const STUDIO_PROMPTS_PROTOCOL = "studio-prompt/1";
/** The pattern a tag name (a pointer such as `prod`) matches. */
export const STUDIO_PROMPT_TAG_PATTERN = "^[a-z0-9][a-z0-9._-]{0,63}$";
/** Bounds every producer and consumer shares. `templateBytes` is UTF-8 bytes; `name` and `promptId` are characters. */
export const STUDIO_PROMPT_LIMITS = {
  templateBytes: 64 * 1024, variables: 100, name: 200, promptId: 200, tag: STUDIO_PROMPT_TAG_PATTERN, label: 200, model: 200, description: 2000,
  tags: 20, metadataBytes: 16 * 1024, page: 200, defaultPage: 50
} as const;
/** The roles a prompt template is written for. */
export const STUDIO_PROMPT_ROLES = ["system", "developer", "user", "assistant", "template"] as const;
/** One role from `STUDIO_PROMPT_ROLES`. */
export type StudioPromptRole = typeof STUDIO_PROMPT_ROLES[number];
/** How a variable's value is coerced when the template renders. */
export const STUDIO_PROMPT_VARIABLE_TYPES = ["string", "number", "boolean", "json"] as const;
/** One variable type from `STUDIO_PROMPT_VARIABLE_TYPES`. */
export type StudioPromptVariableType = typeof STUDIO_PROMPT_VARIABLE_TYPES[number];

/** One template variable, as a version stores it. */
export interface StudioPromptVariable {
  readonly name: string;
  readonly type: StudioPromptVariableType;
  readonly required: boolean;
  readonly description?: string;
  readonly defaultValue?: JsonValue;
}
/** One version of a prompt: core's PromptVersion as `promptVersionToJson` writes it. */
export interface StudioPromptVersion {
  readonly id: string;
  readonly promptId: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly name: string;
  readonly role: StudioPromptRole;
  readonly template: string;
  readonly model?: string;
  readonly variables: readonly StudioPromptVariable[];
  readonly label?: string;
  readonly authorId?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}
/** A push: the content of the next version and the version it follows (null or absent for a prompt's first version). */
export interface StudioPromptVersionRequest {
  readonly name: string;
  readonly role: StudioPromptRole;
  readonly template: string;
  readonly variables: readonly (Omit<StudioPromptVariable, "type" | "required"> & { readonly type?: StudioPromptVariableType; readonly required?: boolean })[];
  readonly model?: string;
  readonly label?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
  readonly previousVersionId?: string | null;
}
/** The answer to a push, a version read or a tag read: `created` is on a push only (false when the content matched the latest version). */
export interface StudioPromptVersionAnswer {
  readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL;
  readonly version: StudioPromptVersion;
  readonly created?: boolean;
}
/** A page of a prompt's versions, newest first. */
export interface StudioPromptVersionList {
  readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL;
  readonly items: readonly StudioPromptVersion[];
  readonly nextCursor: string | null;
}
/** One prompt in the listing: its latest version and its tag pointers. */
export interface StudioPromptSummary {
  readonly promptId: string;
  readonly name: string;
  readonly latestVersion: number;
  readonly latestVersionId: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}
/** One page of the prompt listing, with the cursor for the next page. */
export interface StudioPromptList {
  readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL;
  readonly items: readonly StudioPromptSummary[];
  readonly nextCursor: string | null;
}
/** One tag pointer of a prompt: the version the tag points at and when it last moved. */
export interface StudioPromptTagPointer { readonly tag: string; readonly versionId: string; readonly updatedAt: string }
/** The answer to a prompt's tag listing: every tag pointer of one prompt, sorted by tag. */
export interface StudioPromptTagList { readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL; readonly promptId: string; readonly tags: readonly StudioPromptTagPointer[] }
/** The body of a tag move. */
export interface StudioPromptTagRequest { readonly versionId: string }
/** The answer to a tag move. */
export interface StudioPromptTagSet { readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL; readonly promptId: string; readonly tag: string; readonly versionId: string }
/** The answer to a tag delete. */
export interface StudioPromptTagDeleted { readonly protocol: typeof STUDIO_PROMPTS_PROTOCOL; readonly promptId: string; readonly tag: string; readonly deleted: true }
/** The query a client sends to list prompts, and to list a prompt's versions (without `tag`). */
export interface StudioPromptListQuery { readonly limit?: number; readonly cursor?: string; readonly tag?: string }

/** The 422 for a prompt field outside its bounds; `path` names the field. */
export function invalidPrompt(path: string, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_prompt", `${path}: ${message}`, 422, { path });
}
const tagExec = RegExp.prototype.exec.bind(new RegExp(STUDIO_PROMPT_TAG_PATTERN));
const own = (body: Record<string, unknown>, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;
const CONTROL = /[\u0000-\u001f\u007f]/;

function fields(value: unknown, required: readonly string[], optional: readonly string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw invalidPrompt("$", "expected an object");
  const unknown = Object.keys(value).find((name) => !required.includes(name) && !optional.includes(name));
  if (unknown !== undefined) throw invalidPrompt(`$.${unknown}`, "unknown field");
  const missing = required.find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) throw invalidPrompt(`$.${missing}`, "is required");
  return value;
}
function text(value: unknown, path: string, max: number, nonEmpty = true): string {
  if (typeof value !== "string" || (nonEmpty && value.trim() === "") || value.length > max) throw invalidPrompt(path, `must be a${nonEmpty ? " non-empty" : ""} string of at most ${max} characters`);
  return value;
}
/** A prompt id from a path: at least one character, at most 200, no control characters, no padding. */
export function parseStudioPromptId(value: unknown, path = "$.promptId"): string {
  if (typeof value !== "string" || value === "" || value.length > STUDIO_PROMPT_LIMITS.promptId || value !== value.trim() || CONTROL.test(value)) {
    throw invalidPrompt(path, `promptId must be 1 to ${STUDIO_PROMPT_LIMITS.promptId} characters with no control characters or padding`);
  }
  return value;
}
/** A tag name from a path or a query. */
export function parseStudioPromptTag(value: unknown, path = "$.tag"): string {
  if (typeof value !== "string" || tagExec(value) === null) throw invalidPrompt(path, `tag must match ${STUDIO_PROMPT_TAG_PATTERN}`);
  return value;
}
const role = (value: unknown, path: string): StudioPromptRole => {
  if (!STUDIO_PROMPT_ROLES.some((name) => name === value)) throw invalidPrompt(path, `role must be one of ${STUDIO_PROMPT_ROLES.join(", ")}`);
  return value as StudioPromptRole;
};
function variable(value: unknown, path: string): StudioPromptRequestVariable {
  const body = fields(value, ["name"], ["type", "required", "description", "defaultValue"]);
  const out: { name: string; type?: StudioPromptVariableType; required?: boolean; description?: string; defaultValue?: JsonValue } = { name: text(body.name, `${path}.name`, STUDIO_PROMPT_LIMITS.name) };
  if (Object.hasOwn(body, "type")) {
    if (!STUDIO_PROMPT_VARIABLE_TYPES.some((name) => name === body.type)) throw invalidPrompt(`${path}.type`, `must be one of ${STUDIO_PROMPT_VARIABLE_TYPES.join(", ")}`);
    out.type = body.type as StudioPromptVariableType;
  }
  if (Object.hasOwn(body, "required")) {
    if (typeof body.required !== "boolean") throw invalidPrompt(`${path}.required`, "must be a boolean");
    out.required = body.required;
  }
  if (Object.hasOwn(body, "description")) out.description = text(body.description, `${path}.description`, STUDIO_PROMPT_LIMITS.description, false);
  if (Object.hasOwn(body, "defaultValue")) {
    if (!isJsonValue(body.defaultValue) || bytes(JSON.stringify(body.defaultValue)) > STUDIO_PROMPT_LIMITS.metadataBytes) throw invalidPrompt(`${path}.defaultValue`, `must be JSON of at most ${STUDIO_PROMPT_LIMITS.metadataBytes} bytes`);
    out.defaultValue = body.defaultValue;
  }
  return out;
}
type StudioPromptRequestVariable = StudioPromptVersionRequest["variables"][number];
function variables(value: unknown, path: string): StudioPromptRequestVariable[] {
  if (!Array.isArray(value)) throw invalidPrompt(path, "must be an array");
  if (value.length > STUDIO_PROMPT_LIMITS.variables) throw invalidPrompt(path, `must hold at most ${STUDIO_PROMPT_LIMITS.variables} variables`);
  return value.map((item, index) => variable(item, `${path}[${index}]`));
}
function tags(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length > STUDIO_PROMPT_LIMITS.tags) throw invalidPrompt(path, `must be an array of at most ${STUDIO_PROMPT_LIMITS.tags} strings`);
  return value.map((item, index) => text(item, `${path}[${index}]`, 64));
}
function metadata(value: unknown, path: string): JsonObject {
  if (!isJsonObject(value) || bytes(JSON.stringify(value)) > STUDIO_PROMPT_LIMITS.metadataBytes) throw invalidPrompt(path, `must be a JSON object of at most ${STUDIO_PROMPT_LIMITS.metadataBytes} bytes`);
  return value;
}
/** Checks a push body and returns it with only the fields that were sent. */
export function parseStudioPromptVersionRequest(value: unknown): StudioPromptVersionRequest {
  refuseProviderFileId(value);
  const body = fields(value, ["name", "role", "template", "variables"], ["model", "label", "tags", "metadata", "previousVersionId"]);
  const template = body.template;
  if (typeof template !== "string" || template.trim() === "" || bytes(template) > STUDIO_PROMPT_LIMITS.templateBytes) throw invalidPrompt("$.template", `must be a non-empty string of at most ${STUDIO_PROMPT_LIMITS.templateBytes} bytes`);
  const out: { -readonly [K in keyof StudioPromptVersionRequest]: StudioPromptVersionRequest[K] } = {
    name: text(body.name, "$.name", STUDIO_PROMPT_LIMITS.name), role: role(body.role, "$.role"), template, variables: variables(body.variables, "$.variables")
  };
  if (Object.hasOwn(body, "model")) out.model = text(body.model, "$.model", STUDIO_PROMPT_LIMITS.model);
  if (Object.hasOwn(body, "label")) out.label = text(body.label, "$.label", STUDIO_PROMPT_LIMITS.label);
  if (Object.hasOwn(body, "tags")) out.tags = tags(body.tags, "$.tags");
  if (Object.hasOwn(body, "metadata")) out.metadata = metadata(body.metadata, "$.metadata");
  if (Object.hasOwn(body, "previousVersionId")) out.previousVersionId = body.previousVersionId === null ? null : text(body.previousVersionId, "$.previousVersionId", 200);
  return out;
}
/** Checks a tag move body. */
export function parseStudioPromptTagRequest(value: unknown): StudioPromptTagRequest {
  const body = fields(value, ["versionId"], []);
  return { versionId: text(body.versionId, "$.versionId", 200) };
}
const isoTime = (value: unknown, path: string): string => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw invalidPrompt(path, "must be a timestamp");
  return value;
};
/** Checks a stored version from a server reply. */
export function parseStudioPromptVersion(value: unknown): StudioPromptVersion {
  if (!isJsonObject(value)) throw invalidPrompt("$", "expected an object");
  const body = value as Record<string, unknown>;
  const count = body.version;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) throw invalidPrompt("$.version", "must be a positive whole number");
  const rows = Array.isArray(body.variables) ? body.variables : undefined;
  if (rows === undefined || !Array.isArray(body.tags)) throw invalidPrompt("$", "variables and tags must be arrays");
  const out: { -readonly [K in keyof StudioPromptVersion]: StudioPromptVersion[K] } = {
    id: text(body.id, "$.id", 200), promptId: parseStudioPromptId(body.promptId), version: count, fingerprint: text(body.fingerprint, "$.fingerprint", 200), name: text(body.name, "$.name", STUDIO_PROMPT_LIMITS.name),
    role: role(body.role, "$.role"), template: text(body.template, "$.template", STUDIO_PROMPT_LIMITS.templateBytes), variables: rows as StudioPromptVariable[],
    tags: body.tags.map((item, index) => text(item, `$.tags[${index}]`, 64)), createdAt: isoTime(body.createdAt, "$.createdAt")
  };
  for (const key of ["model", "label", "authorId", "previousVersionId"] as const) if (body[key] !== undefined) out[key] = text(body[key], `$.${key}`, 200);
  if (body.metadata !== undefined) out.metadata = metadata(body.metadata, "$.metadata");
  return out;
}
function answerBody(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const body = fields(value, ["protocol", ...required], optional);
  if (body.protocol !== STUDIO_PROMPTS_PROTOCOL) throw invalidPrompt("$.protocol", `must be ${STUDIO_PROMPTS_PROTOCOL}`);
  return body;
}
/** Checks the answer to a push, a version read or a tag read. */
export function parseStudioPromptVersionAnswer(value: unknown): StudioPromptVersionAnswer {
  const body = answerBody(value, ["version"], ["created"]);
  if (Object.hasOwn(body, "created") && typeof body.created !== "boolean") throw invalidPrompt("$.created", "must be a boolean");
  return { protocol: STUDIO_PROMPTS_PROTOCOL, version: parseStudioPromptVersion(body.version), ...(typeof body.created === "boolean" ? { created: body.created } : {}) };
}
function cursor(value: unknown): string | null {
  if (value !== null && (typeof value !== "string" || value === "")) throw invalidPrompt("$.nextCursor", "must be null or a non-empty string");
  return value;
}
/** Checks a page of versions. */
export function parseStudioPromptVersionList(value: unknown): StudioPromptVersionList {
  const body = answerBody(value, ["items", "nextCursor"]);
  if (!Array.isArray(body.items)) throw invalidPrompt("$.items", "must be an array");
  return { protocol: STUDIO_PROMPTS_PROTOCOL, items: body.items.map(parseStudioPromptVersion), nextCursor: cursor(body.nextCursor) };
}
/** Checks a page of prompts. */
export function parseStudioPromptList(value: unknown): StudioPromptList {
  const body = answerBody(value, ["items", "nextCursor"]);
  if (!Array.isArray(body.items)) throw invalidPrompt("$.items", "must be an array");
  const items = body.items.map((raw, index): StudioPromptSummary => {
    const item = fields(raw, ["promptId", "name", "latestVersion", "latestVersionId", "tags", "updatedAt"], []);
    const pointers = item.tags;
    if (!isJsonObject(pointers) || !Object.values(pointers).every((id) => typeof id === "string")) throw invalidPrompt(`$.items[${index}].tags`, "must map tag names to version ids");
    if (typeof item.latestVersion !== "number" || !Number.isSafeInteger(item.latestVersion) || item.latestVersion < 1) throw invalidPrompt(`$.items[${index}].latestVersion`, "must be a positive whole number");
    return {
      promptId: parseStudioPromptId(item.promptId), name: text(item.name, `$.items[${index}].name`, STUDIO_PROMPT_LIMITS.name), latestVersion: item.latestVersion,
      latestVersionId: text(item.latestVersionId, `$.items[${index}].latestVersionId`, 200), tags: pointers as Record<string, string>, updatedAt: isoTime(item.updatedAt, `$.items[${index}].updatedAt`)
    };
  });
  return { protocol: STUDIO_PROMPTS_PROTOCOL, items, nextCursor: cursor(body.nextCursor) };
}
/** Checks the answer to a prompt's tag listing. */
export function parseStudioPromptTagList(value: unknown): StudioPromptTagList {
  const body = answerBody(value, ["promptId", "tags"]);
  if (!Array.isArray(body.tags)) throw invalidPrompt("$.tags", "must be an array");
  const tags = body.tags.map((raw, index): StudioPromptTagPointer => {
    const item = fields(raw, ["tag", "versionId", "updatedAt"], []);
    return { tag: parseStudioPromptTag(item.tag, `$.tags[${index}].tag`), versionId: text(item.versionId, `$.tags[${index}].versionId`, 200), updatedAt: isoTime(item.updatedAt, `$.tags[${index}].updatedAt`) };
  });
  return { protocol: STUDIO_PROMPTS_PROTOCOL, promptId: parseStudioPromptId(body.promptId), tags };
}
/** Checks the answer to a tag move. */
export function parseStudioPromptTagSet(value: unknown): StudioPromptTagSet {
  const body = answerBody(value, ["promptId", "tag", "versionId"]);
  return { protocol: STUDIO_PROMPTS_PROTOCOL, promptId: parseStudioPromptId(body.promptId), tag: parseStudioPromptTag(body.tag), versionId: text(body.versionId, "$.versionId", 200) };
}
/** Checks the answer to a tag delete. */
export function parseStudioPromptTagDeleted(value: unknown): StudioPromptTagDeleted {
  const body = answerBody(value, ["promptId", "tag", "deleted"]);
  if (body.deleted !== true) throw invalidPrompt("$.deleted", "must be true");
  return { protocol: STUDIO_PROMPTS_PROTOCOL, promptId: parseStudioPromptId(body.promptId), tag: parseStudioPromptTag(body.tag), deleted: true };
}
/** The list query: `limit` 1 to 200 (default 50), an opaque `cursor`, and for the prompt list a `tag` filter. */
export function parseStudioPromptListQuery(params: URLSearchParams, allowTag: boolean): { limit: number; cursor?: string; tag?: string } {
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw invalidPrompt(`$.${name}`, "must be given once");
    return all[0];
  };
  const [limit, cursor, tag] = [one("limit"), one("cursor"), allowTag ? one("tag") : undefined];
  const size = limit === undefined ? STUDIO_PROMPT_LIMITS.defaultPage : /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > STUDIO_PROMPT_LIMITS.page) throw invalidPrompt("$.limit", `must be a whole number from 1 to ${STUDIO_PROMPT_LIMITS.page}`);
  if (cursor === "") throw invalidPrompt("$.cursor", "must not be empty");
  return { limit: size, ...(cursor === undefined ? {} : { cursor }), ...(tag === undefined ? {} : { tag: parseStudioPromptTag(tag) }) };
}
