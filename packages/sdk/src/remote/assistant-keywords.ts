// LangGraph's keyword form of assistants.create and assistants.update, mapped onto the preset requests this
// server takes. One concern: turning the keywords into a request body, or refusing a malformed one by name. No network here.
import type { JsonObject } from "@omega/core";

/** The options LangGraph's `assistants.create(graphId, options)` takes. An option it does not have is refused by name. */
export interface RemoteAssistantCreateKeywords {
  /** LangGraph's run config. Only `configurable` is supported; its `model`, `instructions`, `tools` and `nodes` keys set those assistant settings, and the other keys become the assistant's flat configurable settings. */
  readonly config?: { readonly configurable?: JsonObject };
  /** Descriptive metadata of the first version. */
  readonly metadata?: JsonObject;
  /** The assistant's name; the graph id when it is left out. */
  readonly name?: string;
  readonly description?: string;
  /** The run context of the first version (its `config.context`), checked against the entry's context schema. */
  readonly context?: JsonObject;
  /**
   * The new assistant's id: 1–128 of A-Z a-z 0-9 _ : . -, not starting with a dot or dash. The server makes one when it
   * is left out. A deleted assistant's id can be used again.
   */
  readonly assistantId?: string;
  /** When `assistantId` is taken: `"raise"` (the default) is a 409 `preset_exists`; `"do_nothing"` returns that assistant as it is. */
  readonly ifExists?: "raise" | "do_nothing";
}

/**
 * The options LangGraph's `assistants.update(assistantId, options)` takes. Each makes the next version: `config` is its
 * whole configuration (without it, the latest version's is kept), `context` and `metadata` set that configuration's own,
 * and `name`, `description` and `graphId` change the assistant with it.
 */
export interface RemoteAssistantUpdateKeywords {
  readonly config?: { readonly configurable?: JsonObject };
  /** The version's metadata (`config.metadata`), in place of the latest version's. */
  readonly metadata?: JsonObject;
  /** The assistant's new name. */
  readonly name?: string;
  /** The assistant's new description. */
  readonly description?: string;
  /** The entry the assistant moves to; its configuration is checked against that entry, and a missing entry is a 404. */
  readonly graphId?: string;
  /** The version's run context (`config.context`), checked against the entry's context schema. */
  readonly context?: JsonObject;
}

const CREATE_ONLY = ["metadata", "context", "assistantId", "ifExists"] as const;
const UPDATE_ONLY = ["graphId", "context", "metadata", "name", "description"] as const;
const LIFTED = ["model", "instructions", "tools", "nodes"] as const;
// Fields only the server's own bodies have, and the keys of the server's preset config: a request with one of those
// fields and a config the server takes (not LangGraph's `{ configurable }` alone) is sent as it is.
const PLAIN_CREATE = ["id", "note", "default"] as const;
const PLAIN_UPDATE = ["entryId", "note"] as const;
const PRESET_CONFIG_KEYS = ["model", "instructions", "tools", "nodes", "configurable", "context", "metadata"] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A field the caller gave: an own property that is neither undefined nor null (null is "not given", as Python's None is). */
const given = (value: Record<string, unknown>, key: string): unknown => {
  const field = Object.hasOwn(value, key) ? value[key] : undefined;
  return field === null ? undefined : field;
};
const has = (value: Record<string, unknown>, key: string): boolean => given(value, key) !== undefined;

/** True when `config` holds only `configurable`: the plain preset config has no such key, so this is LangGraph's form. */
function onlyConfigurable(request: Record<string, unknown>): boolean {
  const config = given(request, "config");
  const keys = isObject(config) ? Object.keys(config) : [];
  return keys.length === 1 && keys[0] === "configurable";
}

/** True when `config` is the server's preset config: one or more of its keys, and not `configurable` alone. */
function presetShapedConfig(request: Record<string, unknown>): boolean {
  const config = given(request, "config");
  const keys = isObject(config) ? Object.keys(config) : [];
  return keys.length > 0 && !onlyConfigurable(request) && keys.every(key => (PRESET_CONFIG_KEYS as readonly string[]).includes(key));
}

/**
 * True when a create request is LangGraph's keyword form. A request with one of the server's own fields (`id`,
 * `note`, `default`) and a config that is not `{ configurable }` alone is the server's plain body, sent as it is.
 * Otherwise it is the keyword form when it uses a LangGraph-only option, has no `config` (a plain body always has one),
 * or its `config` holds only `configurable`.
 */
export function isKeywordCreate(request: unknown): boolean {
  if (!isObject(request)) return false;
  if (PLAIN_CREATE.some(key => has(request, key)) && has(request, "config") && !onlyConfigurable(request)) return false;
  return CREATE_ONLY.some(key => has(request, key)) || !has(request, "config") || onlyConfigurable(request);
}

/**
 * True when an update request is LangGraph's keyword form. A request with one of the server's own fields (`entryId`,
 * `note`), a config of the server's own keys, or `description: null` (which clears it), and whose config is not
 * `{ configurable }` alone, is the server's plain body, sent as it is. Otherwise it is the keyword form when it uses a LangGraph-only option or its `config` holds only
 * `configurable`.
 */
export function isKeywordUpdate(request: unknown): boolean {
  if (!isObject(request)) return false;
  // `description: null` clears the description in the server's body; the keyword form would drop it as not given.
  const clears = Object.hasOwn(request, "description") && request.description === null;
  if ((PLAIN_UPDATE.some(key => has(request, key)) || presetShapedConfig(request) || clears) && !onlyConfigurable(request)) return false;
  return UPDATE_ONLY.some(key => has(request, key)) || onlyConfigurable(request);
}

/** The preset config for a LangGraph config and metadata, or the refusal text naming what is not supported. */
function presetConfig(config: unknown, metadata: unknown, context?: unknown): { config: JsonObject } | { refusal: string } {
  if (config !== undefined && !isObject(config)) return { refusal: "config is an object with an optional configurable." };
  const extra = Object.keys(config ?? {}).filter(key => key !== "configurable");
  if (extra.length > 0) return { refusal: `config.${extra[0]} is not supported by this server; only config.configurable is.` };
  const configurable = isObject(config) ? given(config, "configurable") : undefined;
  if (configurable !== undefined && !isObject(configurable)) return { refusal: "config.configurable is an object." };
  if (metadata !== undefined && !isObject(metadata)) return { refusal: "metadata is an object." };
  const result: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(configurable ?? {})) {
    if ((LIFTED as readonly string[]).includes(key)) result[key] = value; else rest[key] = value;
  }
  if (Object.keys(rest).length > 0) result.configurable = rest;
  if (metadata !== undefined) result.metadata = metadata;
  if (context !== undefined) result.context = context;
  return { config: result as JsonObject };
}

// The server's rules for a new preset's id (its thread id rule) and for an entry id, as plain character checks: the
// decision does not depend on the mutable RegExp.prototype.
const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const isPresetId = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 128
  && value[0] !== "." && value[0] !== "-" && Array.from(value).every(char => `${ID_CHARS}_:.-`.includes(char));
const isEntryId = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 64
  && Array.from(value).every((char, index) => (index === 0 ? ID_CHARS : `${ID_CHARS}_.-`).includes(char));

/** The refusal for a context that is not an object, if it is given. */
const badContext = (context: unknown): string | undefined =>
  context !== undefined && !isObject(context) ? "context is an object." : undefined;

/** The refusal for an option that is neither supported nor one of LangGraph's: a typo or a plain-body field is named, not dropped. */
function unknownOption(request: Record<string, unknown>, method: string, known: readonly string[]): string | undefined {
  const key = Object.keys(request).find(name => has(request, name) && !known.includes(name));
  return key === undefined ? undefined : `${key} is not an option of ${method} (${known.join(", ")}).`;
}

const CREATE_OPTIONS = ["name", "description", "metadata", "config", "context", "assistantId", "ifExists"] as const;
const UPDATE_OPTIONS = ["config", "metadata", "name", "description", "graphId", "context"] as const;

/** The `{ graphId, body }` of a keyword create, or a refusal. Nothing is sent when it refuses. */
export function createKeywordBody(graphId: unknown, request: Record<string, unknown>):
  { graphId: string; body: JsonObject } | { refusal: string } {
  if (typeof graphId !== "string" || graphId === "") return { refusal: "graphId is an entry id: a non-empty string." };
  const refused = unknownOption(request, "assistants.create", CREATE_OPTIONS);
  if (refused !== undefined) return { refusal: refused };
  const assistantId = given(request, "assistantId"), ifExists = given(request, "ifExists"), context = given(request, "context");
  if (assistantId !== undefined && !isPresetId(assistantId)) {
    return { refusal: "assistantId must be 1–128 ASCII id characters, without a leading dot or dash." };
  }
  if (ifExists !== undefined && ifExists !== "raise" && ifExists !== "do_nothing") return { refusal: "ifExists is raise or do_nothing." };
  const name = given(request, "name") ?? graphId;
  if (typeof name !== "string" || name === "") return { refusal: "name is a non-empty string." };
  const description = given(request, "description");
  if (description !== undefined && typeof description !== "string") return { refusal: "description is a string." };
  const contextRefusal = badContext(context);
  if (contextRefusal !== undefined) return { refusal: contextRefusal };
  const mapped = presetConfig(given(request, "config"), given(request, "metadata"), context);
  if ("refusal" in mapped) return mapped;
  // Without an id there is nothing to clash with: the server makes the id, so ifExists is not sent.
  const id = assistantId === undefined ? {} : { id: assistantId, ...(ifExists === undefined ? {} : { ifExists: ifExists as string }) };
  return { graphId, body: { ...id, name, ...(description === undefined ? {} : { description }), config: mapped.config } };
}

/**
 * The body of a keyword update (the next version), or a refusal. With `config`, it is the whole configuration and
 * `metadata` goes into it; without, the server keeps the latest version's and sets `metadata` on it. `context` sets the
 * configuration's context; `graphId` is sent as `entryId`.
 */
export function updateKeywordBody(request: Record<string, unknown>): { body: JsonObject } | { refusal: string } {
  const refused = unknownOption(request, "assistants.update", UPDATE_OPTIONS);
  if (refused !== undefined) return { refusal: refused };
  const name = given(request, "name"), description = given(request, "description"), graphId = given(request, "graphId");
  const context = given(request, "context"), metadata = given(request, "metadata");
  if (graphId !== undefined && !isEntryId(graphId)) {
    return { refusal: "graphId is the entry id: 1–64 ASCII letters, digits, _, . or -, starting with a letter or digit." };
  }
  if (name !== undefined && (typeof name !== "string" || name === "")) return { refusal: "name is a non-empty string." };
  if (description !== undefined && typeof description !== "string") return { refusal: "description is a string." };
  const contextRefusal = badContext(context);
  if (contextRefusal !== undefined) return { refusal: contextRefusal };
  let config: JsonObject | undefined;
  if (has(request, "config")) {
    const mapped = presetConfig(given(request, "config"), metadata);
    if ("refusal" in mapped) return mapped;
    config = mapped.config;
  } else if (metadata !== undefined && !isObject(metadata)) return { refusal: "metadata is an object." };
  return { body: {
    ...(config === undefined ? {} : { config }), ...(config !== undefined || metadata === undefined ? {} : { metadata: metadata as JsonObject }),
    ...(context === undefined ? {} : { context: context as JsonObject }), ...(name === undefined ? {} : { name: name as string }),
    ...(description === undefined ? {} : { description: description as string }), ...(graphId === undefined ? {} : { entryId: graphId })
  } };
}
