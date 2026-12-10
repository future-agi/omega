// What an agent card asks for (STUDIO-10X §6.2): one concern, pure. A text-shaped input (a messages array, a plain
// string, a single string field, or a schema whose only required field is a string) gets an ask box, and what is
// typed becomes the run's input; anything else shows its required fields and opens the workspace with the form.
// With nothing declared, the entry's kind decides (entryInput): an agent opens in Chat, so its card takes a message that
// starts a chat; an `omega init` project's JSON workflow takes text, as `omega workflow run --input "hello"` gives it.
// Example chips come only from what the project declares: the manifest's `examples`, else the input schema's
// `examples` or the text field's `examples` or `default`. Studio never invents one.

import type { StudioEntry, StudioEntrySchemas } from "@omega/studio-protocol/client";
import type { JsonValue } from "@omega/studio-protocol";

export type AgentInput =
  /**
   * Typed text is the input (`field` absent), the value of `field`, or one user message in `field`. `chat`: the text is
   * the first message of a new chat with an agent that declares no input of its own (Chat sends only a message).
   */
  | { readonly kind: "text"; readonly field?: string; readonly messages?: boolean; readonly chat?: boolean }
  /** A form: the required fields by name (every field when none is required). */
  | { readonly kind: "structured"; readonly fields: readonly string[] }
  /** Nothing declared: the workspace takes any JSON. */
  | { readonly kind: "free" };

type Schema = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const typeOf = (schema: unknown) => (isObject(schema) ? schema.type : undefined);

/** The card's input from the entry's declared input schema (null when none was declared). */
export function agentInput(schema: unknown): AgentInput {
  if (!isObject(schema)) return { kind: "free" };
  if (schema.type === "string") return { kind: "text" };
  const properties = isObject(schema.properties) ? schema.properties : {};
  const names = Object.keys(properties);
  const required = Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : [];
  const messages = properties.messages;
  if (isObject(messages) && messages.type === "array" && required.every((name) => name === "messages")) {
    return { kind: "text", field: "messages", messages: true };
  }
  if (names.length === 1 && typeOf(properties[names[0]!]) === "string") return { kind: "text", field: names[0]! };
  if (required.length === 1 && typeOf(properties[required[0]!]) === "string") return { kind: "text", field: required[0]! };
  if (schema.type !== "object" && names.length === 0) return { kind: "free" };
  return { kind: "structured", fields: required.length > 0 ? required : names };
}

/** Entry kinds that open in Chat (app/registry.ts): what is typed on Home is their first message. */
const CHAT_KINDS: ReadonlySet<string> = new Set(["agent", "omega-agent"]);

/**
 * The card's input for an entry, from its declared input schema (null when none was declared). A text or form schema
 * decides, as agentInput reads it. Where that leaves "any JSON", a chat agent takes a message instead (its Chat sends
 * nothing else), and an `omega init` project's workflow, served from omega.workflow.json with no schema to declare,
 * takes text. Every other entry keeps its workspace's any-JSON input.
 */
export function entryInput(entry: Pick<StudioEntry, "kind" | "source">, schema: unknown): AgentInput {
  const declared = agentInput(schema);
  if (declared.kind !== "free") return declared;
  if (CHAT_KINDS.has(entry.kind)) return { kind: "text", chat: true };
  // An entry read from a JSON file names no export (studio routes/entries.ts); a module entry always names one.
  const jsonFile = entry.source?.export === null && entry.source.module.endsWith(".json");
  return jsonFile && entry.kind === "workflow" && !isObject(schema) ? { kind: "text" } : declared;
}

/** The run's input for what was typed in a text-shaped card. */
export function textInput(shape: Extract<AgentInput, { kind: "text" }>, text: string): JsonValue {
  if (shape.field === undefined) return text;
  if (shape.messages === true) return { [shape.field]: [{ role: "user", content: text }] };
  return { [shape.field]: text };
}

/** The text a run's input asked, for titles: the plain string, the text field, or the last user message. */
export function askedText(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() === "" ? undefined : input;
  if (!isObject(input)) return undefined;
  if (Array.isArray(input.messages)) {
    const user = [...input.messages].reverse().find((item) => isObject(item) && item.role === "user" && typeof item.content === "string");
    if (isObject(user)) return user.content as string;
  }
  const texts = Object.values(input).filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return texts[0];
}

/** What a run was given: its first step's input (the entry node receives the run's input as it was sent). */
export function runInput(run: { readonly steps?: readonly unknown[] }): unknown {
  const first = run.steps?.[0];
  return isObject(first) ? first.input : undefined;
}

/** At most three distinct example texts the project declares for a text-shaped card, in the order of §6.2. */
export function exampleTexts(entry: StudioEntry, schemas: StudioEntrySchemas | undefined, shape: AgentInput): string[] {
  if (shape.kind !== "text") return [];
  const schema = schemas?.input?.schema;
  const field = shape.field !== undefined && isObject(schema) && isObject(schema.properties) ? schema.properties[shape.field] : undefined;
  const sources: unknown[] = [
    ...listOf(entryExtra(entry, "examples")),
    ...listOf(isObject(schema) ? schema.examples : undefined).map((item) => (shape.field === undefined ? item : askedText(item))),
    ...(shape.messages === true ? [] : listOf(isObject(field) ? field.examples : undefined)),
    ...(shape.messages === true || !isObject(field) ? [] : [field.default])
  ];
  const texts = sources.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
  return [...new Set(texts)].slice(0, 3);
}

/** The entry's purpose line: the manifest `description` when the server sends one; nothing otherwise. */
export function agentPurpose(entry: StudioEntry): string | undefined {
  const value = entryExtra(entry, "description");
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * A field the protocol adds for Home (lane L1: manifest `description` and `examples`). Read only when the server sends
 * it, so this page works on servers from before and after.
 */
function entryExtra(entry: StudioEntry, name: "description" | "examples"): unknown {
  return (entry as unknown as Readonly<Record<string, unknown>>)[name];
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
