// The prompt library of a deployed agent (studio-prompt/1): list, read, push and tag versions of a prompt, and fill a
// version's `{{variables}}` locally. A version is not changed once written; a tag (such as `prod`) is a pointer to one.

import type { JsonObject, JsonValue } from "@omega/core";
import { RemoteAgentError } from "./errors.js";

export type RemotePromptRole = "system" | "developer" | "user" | "assistant" | "template";
export type RemotePromptVariableType = "string" | "number" | "boolean" | "json";

/** One variable of a prompt, as a version stores it. */
export interface RemotePromptVariable {
  readonly name: string;
  readonly type: RemotePromptVariableType;
  readonly required: boolean;
  readonly description?: string;
  readonly defaultValue?: JsonValue;
}

/**
 * One version of a prompt, as the server stores it. Its `tags` are the tags given when it was pushed; where a tag pointer
 * such as `prod` points shows in `list()`, in each prompt's `tags` map.
 */
export interface RemotePromptVersion {
  readonly id: string;
  readonly promptId: string;
  /** 1 for the first version of a prompt, one more for each push that changed it. */
  readonly version: number;
  readonly fingerprint: string;
  readonly name: string;
  readonly role: RemotePromptRole;
  readonly template: string;
  readonly model?: string;
  readonly variables: readonly RemotePromptVariable[];
  readonly label?: string;
  readonly authorId?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

/**
 * A version you can fill: its fields as the server sent them, plus `compile`. `compile` is not part of the JSON the
 * object serializes to. `created` is set on the result of a push: false when the template matched the newest version.
 */
export interface RemotePrompt extends RemotePromptVersion {
  readonly created?: boolean;
  /** The template with `{{variables}}` filled from `values`; throws a `PromptCompileError` naming each missing variable. */
  compile(values?: Readonly<Record<string, unknown>>): string;
}

/** One prompt in a listing: its newest version and its tag pointers (`tags`: each tag and the version id it points to). */
export interface RemotePromptSummary {
  readonly promptId: string;
  readonly name: string;
  readonly latestVersion: number;
  readonly latestVersionId: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}
export interface RemotePromptList { readonly protocol: "studio-prompt/1"; readonly items: readonly RemotePromptSummary[]; readonly nextCursor: string | null }
export interface RemotePromptVersionList { readonly protocol: "studio-prompt/1"; readonly items: readonly RemotePromptVersion[]; readonly nextCursor: string | null }
export interface RemotePromptTagPointer { readonly tag: string; readonly versionId: string; readonly updatedAt: string }
export interface RemotePromptTagList { readonly protocol: "studio-prompt/1"; readonly promptId: string; readonly tags: readonly RemotePromptTagPointer[] }
export interface RemotePromptTagSet { readonly protocol: "studio-prompt/1"; readonly promptId: string; readonly tag: string; readonly versionId: string }
export interface RemotePromptTagDeleted { readonly protocol: "studio-prompt/1"; readonly promptId: string; readonly tag: string; readonly deleted: true }

export interface RemotePromptRequestOptions { readonly signal?: AbortSignal | undefined }
export interface RemotePromptListOptions extends RemotePromptRequestOptions {
  /** Only prompts that have this tag. */
  readonly tag?: string;
  readonly limit?: number;
  readonly cursor?: string;
}
export interface RemotePromptVersionsOptions extends RemotePromptRequestOptions { readonly limit?: number; readonly cursor?: string }
/** Which version to read: the newest when neither is given. */
export interface RemotePromptGetOptions extends RemotePromptRequestOptions {
  /** A version id (`promptv_...` as `versions` lists it), or the version number (1, 2, ...). */
  readonly version?: string | number;
  /** A tag such as `prod`. */
  readonly tag?: string;
}
export interface RemotePromptPushOptions extends RemotePromptRequestOptions {
  /** The display name; the prompt id when not given. */
  readonly name?: string;
  /** `template` when not given. */
  readonly role?: RemotePromptRole;
  /** Each `{{name}}` of the template, as a required string, when not given. */
  readonly variables?: readonly (Omit<RemotePromptVariable, "type" | "required"> & { readonly type?: RemotePromptVariableType; readonly required?: boolean })[];
  readonly model?: string;
  readonly label?: string;
  readonly tags?: readonly string[];
  readonly metadata?: JsonObject;
  /** The version this one follows; the newest version when not given (one extra read), and null for a prompt's first version. The server refuses a push on top of any other version. */
  readonly previousVersionId?: string | null;
}

/** The prompts of a deployed agent. */
export interface RemotePrompts {
  /** The deployment's prompts, each with its newest version number and its tag pointers (`tags`: tag to version id). */
  list(options?: RemotePromptListOptions): Promise<RemotePromptList>;
  /** A version of a prompt: the newest, the one a tag points to, or the one named by `version`. Its `tags` are the tags given at push; `list()` shows where each tag pointer points. */
  get(promptId: string, options?: RemotePromptGetOptions): Promise<RemotePrompt>;
  /** `get`, under the LangSmith name. */
  pull(promptId: string, options?: RemotePromptGetOptions): Promise<RemotePrompt>;
  /** Writes the next version of a prompt on top of its newest; `created` is false when the template matched the newest version. */
  push(promptId: string, template: string, options?: RemotePromptPushOptions): Promise<RemotePrompt>;
  /** `push`, under the Langfuse name. */
  create(promptId: string, template: string, options?: RemotePromptPushOptions): Promise<RemotePrompt>;
  /** A prompt's versions, newest first. Each one's `tags` are the tags given at push; `list()` shows where each tag pointer points. */
  versions(promptId: string, options?: RemotePromptVersionsOptions): Promise<RemotePromptVersionList>;
  /** A prompt's current pointers, sorted by tag. A prompt without tags has an empty list. */
  tags(promptId: string, options?: RemotePromptRequestOptions): Promise<RemotePromptTagList>;
  /** Points `tag` at a version, moving it when it exists. */
  tag(promptId: string, tag: string, versionId: string, options?: RemotePromptRequestOptions): Promise<RemotePromptTagSet>;
  /** Removes a tag; the version stays. */
  untag(promptId: string, tag: string, options?: RemotePromptRequestOptions): Promise<RemotePromptTagDeleted>;
}

/** `compile` was given values that do not fit the template: `missing` names each required variable with no value. */
export class PromptCompileError extends Error {
  readonly missing: readonly string[];
  constructor(message: string, missing: readonly string[] = []) {
    super(message);
    this.name = "PromptCompileError";
    this.missing = missing;
  }
}

const PLACEHOLDER = /\{\{\s*([a-zA-Z_][\w.-]*)\s*\}\}/g;
const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_MAX = 200;

const placeholders = (template: string): string[] => [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1]!))];

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable((value as Record<string, unknown>)[key])]));
  }
  return value;
}
const text = (value: unknown): string => typeof value === "string" ? value
  : value === null || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(stable(value));

function coerce(variable: RemotePromptVariable, value: unknown): unknown {
  if (variable.type === "json") {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value) as unknown; } catch { return value; }
  }
  if (variable.type === "string") {
    if (typeof value === "object" && value !== null) throw new PromptCompileError(`Prompt variable '${variable.name}' must be a string, number or boolean.`);
    return String(value);
  }
  if (variable.type === "number") {
    const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
    if (!Number.isFinite(parsed)) throw new PromptCompileError(`Prompt variable '${variable.name}' must be a number.`);
    return parsed;
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && ["true", "false"].includes(value.toLowerCase())) return value.toLowerCase() === "true";
  throw new PromptCompileError(`Prompt variable '${variable.name}' must be true or false.`);
}

/**
 * Fills the `{{variables}}` of a version's template. A declared variable takes its value coerced to its type, or its
 * default; a placeholder the version does not declare is a required string. Throws a `PromptCompileError` that names
 * every required variable left without a value.
 */
export function compilePrompt(
  version: Pick<RemotePromptVersion, "template" | "variables">, values: Readonly<Record<string, unknown>> = {}
): string {
  const declared = new Map(version.variables.map((variable) => [variable.name, variable] as const));
  const all: RemotePromptVariable[] = [...version.variables];
  for (const name of placeholders(version.template)) if (!declared.has(name)) all.push({ name, type: "string", required: true });
  const filled = new Map<string, unknown>();
  for (const variable of all) {
    const given = Object.hasOwn(values, variable.name) ? values[variable.name] : undefined;
    if (given !== undefined && given !== null) filled.set(variable.name, coerce(variable, given));
    else if (variable.defaultValue !== undefined) filled.set(variable.name, variable.defaultValue);
  }
  const missing = all.filter((variable) => variable.required && !filled.has(variable.name)).map((variable) => variable.name);
  if (missing.length > 0) {
    throw new PromptCompileError(`Missing required prompt variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. Pass ${missing.length === 1 ? "a value" : "values"} to compile().`, missing);
  }
  return version.template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = filled.get(name);
    return value === undefined || value === null ? "" : text(value);
  });
}

/** What `createRemotePrompts` needs of the client: its two request verbs. */
export interface RemotePromptTransport {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  send<T>(method: string, path: string, body: unknown, headers?: Record<string, string>, signal?: AbortSignal): Promise<T>;
}

const refuse = (message: string): RemoteAgentError => new RemoteAgentError(null, "invalid_request", message);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: unknown, key: string): unknown => isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

function segment(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "" || /[\uD800-\uDFFF]/u.test(value) || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) {
    throw refuse(`${what} is a nonblank string without control characters.`);
  }
  if (value === "." || value === "..") throw refuse(`${what} cannot be a dot segment.`);
  if (value.length > ID_MAX) throw refuse(`${what} is at most ${ID_MAX} characters.`);
  return encodeURIComponent(value);
}
const tagSegment = (value: unknown): string => {
  if (typeof value !== "string" || !TAG_PATTERN.test(value)) throw refuse("A tag is lowercase letters, digits, dots, dashes and underscores, 1 to 64 characters, starting with a letter or digit.");
  return value;
};
function optionsOf(options: unknown): Record<string, unknown> {
  if (options === undefined) return {};
  if (!isObject(options)) throw refuse("Options are an object.");
  return options;
}
function signalOf(options: Record<string, unknown>): AbortSignal | undefined {
  const signal = own(options, "signal");
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw refuse("signal must be an AbortSignal.");
  return signal;
}
function paging(options: Record<string, unknown>): string {
  const params = new URLSearchParams();
  const limit = own(options, "limit"), cursor = own(options, "cursor"), tag = own(options, "tag");
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) throw refuse("limit is a whole number of at least 1.");
    params.set("limit", String(limit));
  }
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor === "") throw refuse("cursor is a string a previous page gave.");
    params.set("cursor", cursor);
  }
  if (tag !== undefined) params.set("tag", tagSegment(tag));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

function wrap(version: RemotePromptVersion, created?: boolean): RemotePrompt {
  const prompt = { ...version, ...(created === undefined ? {} : { created }) };
  Object.defineProperty(prompt, "compile", { value: (values?: Readonly<Record<string, unknown>>) => compilePrompt(version, values), enumerable: false });
  return prompt as RemotePrompt;
}
const versionOf = (answer: unknown, path: string): RemotePromptVersion => {
  const version = own(answer, "version");
  if (!isObject(version) || typeof version.template !== "string" || !Array.isArray(version.variables)) {
    throw new RemoteAgentError(null, "invalid_answer", `${path} did not answer with a prompt version.`);
  }
  return version as unknown as RemotePromptVersion;
};
const notFound = (code: string, message: string): RemoteAgentError => new RemoteAgentError(404, code, message);

/** The `prompts` namespace of a client, over its two request verbs. */
export function createRemotePrompts(transport: RemotePromptTransport): RemotePrompts {
  const root = "/studio/v1/prompts";
  const base = (promptId: unknown) => `${root}/${segment(promptId, "A prompt id")}`;

  const get = async (promptId: string, options?: RemotePromptGetOptions): Promise<RemotePrompt> => {
    const path = base(promptId);
    const given = optionsOf(options), signal = signalOf(given);
    const pin = own(given, "version"), tag = own(given, "tag");
    if (pin !== undefined && tag !== undefined) throw refuse("Give a version or a tag, not both.");
    if (tag !== undefined) {
      const url = `${path}/tags/${tagSegment(tag)}`;
      return wrap(versionOf(await transport.get(url, signal), url));
    }
    if (typeof pin === "string") {
      const url = `${path}/versions/${segment(pin, "A version id")}`;
      return wrap(versionOf(await transport.get(url, signal), url));
    }
    if (pin === undefined) {
      const url = `${path}/versions?limit=1`;
      const page = await transport.get<RemotePromptVersionList>(url, signal);
      const newest = page.items?.[0];
      if (newest === undefined) throw notFound("prompt_not_found", `Prompt ${String(promptId)} has no versions. Push one with prompts.push().`);
      return wrap(versionOf({ version: newest }, url));
    }
    if (typeof pin !== "number" || !Number.isSafeInteger(pin) || pin < 1) throw refuse("version is a version id, or a version number of at least 1.");
    let cursor: string | null = null;
    do {
      const page: RemotePromptVersionList = await transport.get(`${path}/versions?limit=200${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, signal);
      const found = page.items.find((item) => item.version === pin);
      if (found !== undefined) return wrap(found);
      cursor = page.nextCursor;
    } while (cursor !== null);
    throw notFound("version_not_found", `Prompt ${String(promptId)} has no version ${pin}. List its versions with prompts.versions().`);
  };

  const push = async (promptId: string, template: string, options?: RemotePromptPushOptions): Promise<RemotePrompt> => {
    const path = `${base(promptId)}/versions`;
    if (typeof template !== "string" || template.trim() === "") throw refuse("A prompt template is a nonblank string.");
    const given = optionsOf(options), signal = signalOf(given);
    const variables = own(given, "variables") ?? placeholders(template).map((name) => ({ name, type: "string", required: true }));
    // The server takes a push only on top of the newest version, so without `previousVersionId` the newest is read first.
    let previous = own(given, "previousVersionId");
    if (previous === undefined) {
      try {
        const page = await transport.get<RemotePromptVersionList>(`${path}?limit=1`, signal);
        previous = page.items[0]?.id;
      } catch (error) {
        if (!(error instanceof RemoteAgentError && error.status === 404 && error.code === "prompt_not_found")) throw error;
      }
    }
    const body: Record<string, unknown> = { name: own(given, "name") ?? promptId, role: own(given, "role") ?? "template", template, variables };
    for (const key of ["model", "label", "tags", "metadata"]) if (own(given, key) !== undefined) body[key] = own(given, key);
    if (previous !== undefined) body.previousVersionId = previous;
    let answer: { created?: boolean };
    try {
      answer = await transport.send<{ created?: boolean }>("POST", path, body, {}, signal);
    } catch (error) {
      if (error instanceof RemoteAgentError && error.status === 409 && error.code === "version_conflict") {
        const latest = own(error.details, "latestVersionId");
        throw new RemoteAgentError(409, "version_conflict",
          `Another push wrote a newer version of prompt ${promptId}${typeof latest === "string" ? ` (version id ${latest})` : ""} first. Read the newest with prompts.get(), apply your change to it, and push again.`,
          error.details, { cause: error });
      }
      throw error;
    }
    return wrap(versionOf(answer, path), own(answer, "created") === true);
  };

  return {
    list: (options) => {
      const given = optionsOf(options);
      return transport.get(`${root}${paging(given)}`, signalOf(given));
    },
    get,
    pull: get,
    push,
    create: push,
    versions: (promptId, options) => {
      const path = base(promptId), given = optionsOf(options);
      const { tag: _ignored, ...rest } = given;
      return transport.get(`${path}/versions${paging(rest)}`, signalOf(given));
    },
    tags: (promptId, options) => transport.get(`${base(promptId)}/tags`, signalOf(optionsOf(options))),
    tag: (promptId, tag, versionId, options) => {
      const path = `${base(promptId)}/tags/${tagSegment(tag)}`, id = segment(versionId, "A version id");
      return transport.send("PUT", path, { versionId: decodeURIComponent(id) }, {}, signalOf(optionsOf(options)));
    },
    untag: (promptId, tag, options) => {
      const path = `${base(promptId)}/tags/${tagSegment(tag)}`;
      return transport.send("DELETE", path, undefined, {}, signalOf(optionsOf(options)));
    }
  };
}
