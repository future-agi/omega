import { types as utilTypes } from "node:util";
import type { ContentPart, JsonObject, JsonValue, Message, ToolCall } from "./types.js";

/** Own data properties used to format a template; unused keys are never read. */
export type PromptTemplateValues = Readonly<Record<string, unknown>>;

/** An immutable, parsed f-string prompt. No expressions or format specifiers are evaluated. */
export interface PromptTemplate {
  /** Unbound variable names, unique and in first-occurrence order. */
  readonly inputVariables: readonly string[];
  /** Render string/number/boolean values; explicit values override partial bindings. */
  format(values: PromptTemplateValues): string;
  /** Snapshot supplied bindings into a new template, leaving this template unchanged. */
  partial(values: PromptTemplateValues): PromptTemplate;
}

/** A slot for an ordered array of complete Omega messages. Use {@link messagesPlaceholder}. */
export interface MessagesPlaceholder {
  /** Discriminates a placeholder from a role/template tuple. */
  readonly type: "messages";
  /** Variable name bound to the message array. */
  readonly name: string;
  /** When true, an absent binding contributes no messages. */
  readonly optional: boolean;
}

/** Controls whether an absent message-array binding contributes no messages. */
export interface MessagesPlaceholderOptions {
  /** Defaults to false. A present invalid value is always rejected, even when optional. */
  readonly optional?: boolean;
}

/** Roles a chat template tuple accepts: `human` reads as `user` and `ai` as `assistant`. */
export type ChatPromptTemplateRole = "system" | "user" | "assistant" | "human" | "ai";

/**
 * A tuple is `[role, text]`, `[role, contentParts]` or `["placeholder", "{name}"]` (an optional messages placeholder);
 * the text of a text part and the `url`, `data` and `filename` of a binary part are templates.
 * Placeholders built with {@link messagesPlaceholder} accept every Omega Message role.
 */
export type ChatPromptTemplatePart =
  | readonly [ChatPromptTemplateRole, string]
  | readonly [ChatPromptTemplateRole, readonly ContentPart[]]
  | readonly ["placeholder", string]
  | MessagesPlaceholder;

/** An immutable ordered chat template. */
export interface ChatPromptTemplate {
  /** Required names in first-occurrence order; optional-only placeholders and bound names are excluded. */
  readonly inputVariables: readonly string[];
  /** Render tuples and splice validated, copied message arrays at their placeholder positions. */
  formatMessages(values: PromptTemplateValues): Message[];
  /**
   * Snapshot supplied bindings into a new template, leaving this template unchanged. A text variable takes a
   * string, number or boolean; a placeholder name takes a message array. Names the template does not use are ignored,
   * and values passed to `formatMessages` override bound ones.
   */
  partial(values: PromptTemplateValues): ChatPromptTemplate;
}

type Token = string | { readonly name: string };
type ParsedText = { readonly tokens: readonly Token[]; readonly names: readonly string[] };
type TemplatedField = "text" | "url" | "data" | "filename";
type CompiledContent = { readonly base: Readonly<Record<string, unknown>>; readonly templates: ReadonlyArray<readonly [TemplatedField, PromptTemplate]> };
type CompiledPart =
  | { readonly type: "messages"; readonly name: string; readonly optional: boolean; readonly bound?: readonly Message[] }
  | { readonly type: "text"; readonly role: "system" | "user" | "assistant"; readonly prompt: PromptTemplate }
  | { readonly type: "parts"; readonly role: "system" | "user" | "assistant"; readonly parts: readonly CompiledContent[] };

function invalid(path: string, expected: string): never {
  throw new TypeError(`Invalid ${path}: expected ${expected}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(path, "an object");
  return value as Record<string, unknown>;
}

// Deliberately stricter than ownField: no custom-prototype fields and no getter invocation.
function own(value: object, key: PropertyKey, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, "value")) invalid(path, "an own data property (not an accessor)");
  return descriptor.value as unknown;
}

function variableName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z_]/.test(value) || /[^A-Za-z0-9_]/.test(value)) {
    invalid("variable name", "[A-Za-z_][A-Za-z0-9_]*");
  }
  return value;
}

function parse(template: string): ParsedText {
  if (typeof template !== "string") invalid("template", "a string");
  const tokens: Token[] = [];
  const names = new Set<string>();
  let literal = "";
  for (let index = 0; index < template.length;) {
    const char = template[index]!;
    if (char !== "{" && char !== "}") {
      literal += char;
      index++;
    } else if (template[index + 1] === char) {
      literal += char;
      index += 2;
    } else if (char === "}") {
      invalid(`template at offset ${index}`, "an escaped closing brace");
    } else {
      const end = template.indexOf("}", index + 1);
      if (end === -1) invalid(`template at offset ${index}`, "a closing brace");
      const name = variableName(template.slice(index + 1, end));
      if (literal) tokens.push(literal);
      literal = "";
      tokens.push({ name });
      names.add(name);
      index = end + 1;
    }
  }
  if (literal) tokens.push(literal);
  return { tokens, names: [...names] };
}

function textValue(value: unknown, name: string): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    invalid(`variable "${name}"`, "a string, number or boolean");
  }
  return String(value);
}

function bind(parsed: ParsedText, bindings: ReadonlyMap<string, string>): PromptTemplate {
  return Object.freeze({
    inputVariables: Object.freeze(parsed.names.filter((name) => !bindings.has(name))),
    format(values: PromptTemplateValues): string {
      const source = record(values, "values");
      const rendered = new Map<string, string>();
      for (const name of parsed.names) {
        if (Object.hasOwn(source, name)) rendered.set(name, textValue(own(source, name, name), name));
        else if (bindings.has(name)) rendered.set(name, bindings.get(name)!);
        else throw new Error(`Missing variable "${name}"`);
      }
      return parsed.tokens.map((token) => typeof token === "string" ? token : rendered.get(token.name)!).join("");
    },
    partial(values: PromptTemplateValues): PromptTemplate {
      const source = record(values, "partial values");
      const next = new Map(bindings);
      for (const name of parsed.names) {
        if (Object.hasOwn(source, name)) next.set(name, textValue(own(source, name, name), name));
      }
      return bind(parsed, next);
    }
  });
}

/**
 * Parse `{name}` substitutions and `{{`/`}}` literal braces at construction time.
 * Names are ASCII identifiers only; unmatched braces and expressions throw immediately.
 * Values must be own data properties. Missing values throw with their name, unused keys
 * are ignored, and null/undefined/objects are never coerced. All numbers use String(),
 * including NaN and Infinity. Partial bindings are immutable snapshots, not lazy functions.
 * This is separate from the registry's existing `{{name}}` prompt-version syntax.
 *
 * @example
 * promptTemplate("Hello {name}, {{welcome}}!").partial({ name: "Ada" }).format({});
 */
export function promptTemplate(template: string): PromptTemplate {
  return bind(parse(template), new Map());
}

/**
 * Declare a message-array slot. Only an own boolean `optional` option is used;
 * inherited options are ignored and accessors are rejected without being invoked.
 * Optional means absent, not null or undefined. Names follow the text-template grammar.
 */
export function messagesPlaceholder(name: string, options: MessagesPlaceholderOptions = {}): MessagesPlaceholder {
  const source = record(options, "placeholder options");
  const optional = Object.hasOwn(source, "optional") ? own(source, "optional", "optional") : false;
  if (typeof optional !== "boolean") invalid("optional", "a boolean");
  return Object.freeze({ type: "messages", name: variableName(name), optional });
}

function arrayOf<T>(value: unknown, path: string, convert: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) invalid(path, "an array");
  const result: T[] = [];
  const length = own(value, "length", path) as number;
  for (let index = 0; index < length; index++) {
    const itemPath = `${path}[${index}]`;
    if (!Object.hasOwn(value, index)) invalid(itemPath, "an own array element");
    result.push(convert(own(value, index, itemPath), itemPath));
  }
  return result;
}

function stringValue(value: unknown, path: string): string {
  if (typeof value !== "string") invalid(path, "a string");
  return value;
}

function json(value: unknown, path: string, copies: Map<object, JsonValue>, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || value === null) invalid(path, "a JSON value");
  if (ancestors.has(value)) invalid(path, "acyclic JSON");
  if (ancestors.size >= 512) invalid(path, "JSON nesting of at most 512 containers");
  if (copies.has(value)) return copies.get(value)!;
  ancestors.add(value);
  try {
    let result: JsonObject | JsonValue[];
    if (Array.isArray(value)) {
      result = arrayOf(value, path, (item, itemPath) => json(item, itemPath, copies, ancestors));
    } else {
      // Internal brands work across realms without consulting caller prototypes.
      if (utilTypes.isDate(value) || utilTypes.isMap(value) || utilTypes.isSet(value)
        || utilTypes.isRegExp(value) || utilTypes.isAnyArrayBuffer(value) || utilTypes.isArrayBufferView(value)
        || utilTypes.isPromise(value) || utilTypes.isWeakMap(value) || utilTypes.isWeakSet(value)
        || utilTypes.isBoxedPrimitive(value) || utilTypes.isNativeError(value)) {
        invalid(path, "a JSON record, not a built-in instance");
      }
      result = Object.create(null) as JsonObject;
      for (const key of Object.keys(value)) result[key] = json(own(value, key, `${path}.${key}`), `${path}.${key}`, copies, ancestors);
    }
    // Only completed copies can be reused; active ancestors must still reject cycles.
    copies.set(value, result);
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function jsonObject(value: unknown, path: string, copies: Map<object, JsonValue>): JsonObject {
  record(value, path);
  return json(value, path, copies) as JsonObject;
}

function optionalFields(
  source: object,
  target: Record<string, unknown>,
  path: string,
  names: readonly string[],
  convert: (value: unknown, path: string) => unknown
): void {
  for (const name of names) {
    if (Object.hasOwn(source, name)) target[name] = convert(own(source, name, `${path}.${name}`), `${path}.${name}`);
  }
}

function contentPart(value: unknown, path: string, copies: Map<object, JsonValue>): ContentPart {
  const source = record(value, path);
  const type = own(source, "type", `${path}.type`);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  result.type = type;
  optionalFields(source, result, path, ["mimeType"], stringValue);
  optionalFields(source, result, path, ["metadata"], (value, fieldPath) => jsonObject(value, fieldPath, copies));
  switch (type) {
    case "text":
      result.text = stringValue(own(source, "text", `${path}.text`), `${path}.text`);
      break;
    case "image":
    case "audio":
    case "video":
    case "file":
      optionalFields(source, result, path, ["data", "url", "filename"], stringValue);
      optionalFields(source, result, path, ["imageDetail"], (detail, detailPath) => {
        if (detail !== "auto" && detail !== "low" && detail !== "high" && detail !== "original") invalid(detailPath, "an ImageDetail");
        return detail;
      });
      break;
    case "event":
      result.name = stringValue(own(source, "name", `${path}.name`), `${path}.name`);
      result.payload = jsonObject(own(source, "payload", `${path}.payload`), `${path}.payload`, copies);
      break;
    default:
      invalid(`${path}.type`, "a ContentPart modality");
  }
  // Every discriminant and declared field has been checked and copied above.
  return result as unknown as ContentPart;
}

function toolCall(value: unknown, path: string, copies: Map<object, JsonValue>): ToolCall {
  const source = record(value, path);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  result.id = stringValue(own(source, "id", `${path}.id`), `${path}.id`);
  result.name = stringValue(own(source, "name", `${path}.name`), `${path}.name`);
  result.arguments = jsonObject(own(source, "arguments", `${path}.arguments`), `${path}.arguments`, copies);
  optionalFields(source, result, path, ["argumentsError"], stringValue);
  optionalFields(source, result, path, ["providerMetadata"], (value, fieldPath) => json(value, fieldPath, copies));
  return result as unknown as ToolCall;
}

function message(value: unknown, path: string, copies: Map<object, JsonValue>): Message {
  const source = record(value, path);
  const role = own(source, "role", `${path}.role`);
  if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant" && role !== "tool") {
    invalid(`${path}.role`, "a Message role");
  }
  const content = own(source, "content", `${path}.content`);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  result.role = role;
  result.content = typeof content === "string" ? content : arrayOf(content, `${path}.content`, (part, partPath) => contentPart(part, partPath, copies));
  optionalFields(source, result, path, ["id", "name", "toolCallId", "createdAt"], stringValue);
  optionalFields(source, result, path, ["metadata"], (value, fieldPath) => jsonObject(value, fieldPath, copies));
  optionalFields(source, result, path, ["toolCalls"], (calls, callsPath) => arrayOf(calls, callsPath, (call, callPath) => toolCall(call, callPath, copies)));
  return result as unknown as Message;
}

const TEMPLATED_FIELDS: Readonly<Record<string, readonly TemplatedField[]>> = {
  text: ["text"], image: ["url", "data", "filename"], audio: ["url", "data", "filename"], video: ["url", "data", "filename"], file: ["url", "data", "filename"]
};

function chatRole(value: unknown, path: string): "system" | "user" | "assistant" {
  if (value === "system" || value === "user" || value === "assistant") return value;
  if (value === "human") return "user";
  if (value === "ai") return "assistant";
  return invalid(path, "system, user, assistant, human or ai");
}

function compileContent(value: unknown, path: string): CompiledContent {
  const part = contentPart(value, path, new Map()) as unknown as Record<string, unknown>;
  const base: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const templates: Array<readonly [TemplatedField, PromptTemplate]> = [];
  const templated = TEMPLATED_FIELDS[part.type as string] ?? [];
  for (const key of Object.keys(part)) {
    if ((templated as readonly string[]).includes(key)) templates.push([key as TemplatedField, promptTemplate(part[key] as string)]);
    else base[key] = part[key];
  }
  return { base, templates };
}

function messageList(value: unknown, path: string): Message[] {
  const copies = new Map<object, JsonValue>();
  return arrayOf(value, path, (entry, entryPath) => message(entry, entryPath, copies));
}

function buildChat(compiled: readonly CompiledPart[]): ChatPromptTemplate {
  const names = new Set<string>();
  const required = new Set<string>();
  for (const part of compiled) {
    if (part.type === "messages") {
      names.add(part.name);
      if (!part.optional && part.bound === undefined) required.add(part.name);
      continue;
    }
    const prompts = part.type === "text" ? [part.prompt] : part.parts.flatMap((content) => content.templates.map(([, prompt]) => prompt));
    for (const prompt of prompts) {
      for (const name of prompt.inputVariables) {
        names.add(name);
        required.add(name);
      }
    }
  }
  return Object.freeze({
    inputVariables: Object.freeze([...names].filter((name) => required.has(name))),
    formatMessages(values: PromptTemplateValues): Message[] {
      const source = record(values, "values");
      const result: Message[] = [];
      const copies = new Map<object, JsonValue>();
      for (const part of compiled) {
        if (part.type === "text") result.push({ role: part.role, content: part.prompt.format(source) });
        else if (part.type === "parts") {
          const content = part.parts.map((entry) => {
            const rendered: Record<string, unknown> = {};
            for (const key of Object.keys(entry.base)) {
              const field = entry.base[key];
              rendered[key] = typeof field === "object" && field !== null ? json(field, key, copies) : field;
            }
            for (const [field, prompt] of entry.templates) rendered[field] = prompt.format(source);
            return rendered as unknown as ContentPart;
          });
          result.push({ role: part.role, content });
        } else if (!Object.hasOwn(source, part.name)) {
          if (part.bound !== undefined) for (const entry of messageList(part.bound, part.name)) result.push(entry);
          else if (!part.optional) throw new Error(`Missing variable "${part.name}"`);
        } else {
          const history = arrayOf(own(source, part.name, part.name), part.name, (entry, entryPath) => message(entry, entryPath, copies));
          for (const entry of history) result.push(entry);
        }
      }
      return result;
    },
    partial(values: PromptTemplateValues): ChatPromptTemplate {
      const source = record(values, "partial values");
      return buildChat(compiled.map((part): CompiledPart => {
        if (part.type === "text") return { ...part, prompt: part.prompt.partial(source) };
        if (part.type === "parts") {
          return { ...part, parts: part.parts.map((entry) => ({ base: entry.base, templates: entry.templates.map(([field, prompt]) => [field, prompt.partial(source)] as const) })) };
        }
        if (!Object.hasOwn(source, part.name)) return part;
        return { ...part, bound: messageList(own(source, part.name, part.name), part.name) };
      }));
    }
  });
}

/**
 * Build a chat prompt from role tuples and message placeholders, snapshotting parts. A tuple body is a text template or a ContentPart list whose text, url, data and filename fields are templates; `human` and `ai` read as `user` and `assistant`, and `["placeholder", "{name}"]` is an optional placeholder.
 * Placeholder arrays validate the complete Message/ContentPart/ToolCall shape (including
 * developer/tool roles), not provider-specific media or tool-turn semantics. Declared
 * optional fields must have valid values when present. Unknown message fields are ignored.
 * JSON metadata/arguments must be acyclic records/arrays with finite numbers; branded
 * built-ins (such as Date, Map or Set) are rejected, but custom record prototypes are allowed.
 * Only own data properties are copied; inherited fields and getters never supply values.
 * JSON traversal is limited to 512 nested containers; completed copies are shared within
 * each format call. Returned placeholder records and JSON objects have null prototypes
 * and do not alias the supplied messages.
 *
 * @example
 * chatPromptTemplate([["system", "Be {style}"], messagesPlaceholder("history", { optional: true }), ["user", "{question}"]]).partial({ style: "brief" });
 */
export function chatPromptTemplate(parts: readonly ChatPromptTemplatePart[]): ChatPromptTemplate {
  return buildChat(arrayOf<CompiledPart>(parts, "parts", (part, path) => {
    if (Array.isArray(part)) {
      if (own(part, "length", path) !== 2) invalid(path, "a [role, template] tuple");
      const roleValue = own(part, 0, `${path}[0]`);
      const body = own(part, 1, `${path}[1]`);
      if (roleValue === "placeholder") {
        const parsed = parse(stringValue(body, `${path}[1]`));
        if (parsed.tokens.length !== 1 || typeof parsed.tokens[0] === "string") invalid(`${path}[1]`, "one {name} variable");
        return { type: "messages", name: parsed.names[0]!, optional: true };
      }
      const role = chatRole(roleValue, `${path}[0]`);
      if (Array.isArray(body)) return { type: "parts", role, parts: arrayOf(body, `${path}[1]`, compileContent) };
      return { type: "text", role, prompt: promptTemplate(stringValue(body, `${path}[1]`)) };
    }
    const source = record(part, path);
    if (own(source, "type", `${path}.type`) !== "messages") invalid(path, "a messagesPlaceholder");
    const name = variableName(own(source, "name", `${path}.name`));
    const optional = own(source, "optional", `${path}.optional`);
    if (typeof optional !== "boolean") invalid(`${path}.optional`, "a boolean");
    return { type: "messages", name, optional };
  }));
}
