// What the composer asks for (STUDIO-10X §6.4 Composer): one concern, pure. An agent whose input is one text (a schema
// with one required string, such as `message` or `question`) gets a message box: Enter sends, and the text becomes that
// field. A schema may add a `messages` array of `{ role, content }` beside it: the agent chats, and every later turn is
// sent with the conversation's earlier messages there (story/turn-history.ts); the box stays a message box. Any other declared schema gets its form. With no schema, a JSON box prefilled with the last input it was given
// (or `{}` the first time), never a blank one with a lecture. And how a turn's input reads in the story: the text as
// written, or `order_id A-1001 · amount 129.00 · country DE`.

import { chatTurnMessage } from "../chat/chat-turn.js";
import type { Json } from "../state/json-patch.js";
import type { FormField } from "./form-schema.js";
import { inputSketch, textPath } from "./form-value.js";
import { jsonProblem, jsonProblemWords } from "./json-problem.js";
import { isRecord } from "../util/shared-guards.js";

/** A declared JSON Schema, as the server serves it. */
export type InputSchema = { readonly [key: string]: unknown };

export type ComposerShape =
  | {
    readonly kind: "message"; readonly key: string; readonly title: string | undefined; readonly examples: readonly string[];
    /** The field that takes the conversation's earlier messages, when the agent declares one. */
    readonly history?: string;
    /** The graph takes a list of chat messages (`{ messages: [{ role, content }] }`) and nothing else: a message is sent as one more in that list. */
    readonly list?: true;
    /** The input is the message itself (an Agent entry's turn, sent as Chat sends it): no field around it. */
    readonly plain?: true;
  }
  | { readonly kind: "form" }
  | { readonly kind: "raw" };


/** The chat history field's name (§6.4 "Chat for workflows": a `messages` array of `{ role, content }`). */
export const HISTORY_KEY = "messages";

/** A declared property that holds chat messages: an array whose items are objects with `role` and `content`. */
function isHistoryField(field: unknown): boolean {
  if (!isRecord(field) || field.type !== "array" || !isRecord(field.items)) return false;
  const properties = isRecord(field.items.properties) ? field.items.properties : {};
  return "role" in properties && "content" in properties;
}

/** A value that is chat messages: an array of `{ role, content }` (empty included). */
export function isHistoryValue(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => isRecord(item) && typeof item.role === "string" && typeof item.content === "string");
}

/** The input without its chat history (what the person sent this turn). */
function withoutHistory(input: Record<string, unknown>): Record<string, unknown> {
  return isHistoryValue(input[HISTORY_KEY]) ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== HISTORY_KEY)) : input;
}

/** The last user message of a list of chat messages: what the person said this turn (undefined when there is none). */
export function lastUserMessage(messages: unknown): string | undefined {
  if (!isHistoryValue(messages)) return undefined;
  const said = [...(messages as Array<{ role: string; content: string }>)].reverse().find((item) => item.role === "user");
  return said?.content;
}

/** An Agent entry's composer (its Graph view): a message box whose input is the text itself, as Chat sends it. */
export const PLAIN_MESSAGE_SHAPE: ComposerShape = { kind: "message", key: "", title: undefined, examples: [], plain: true };

/** Whether a schema takes a text as the whole input beside something else (`oneOf: [string, array]`, as OpenAI Agents says it). */
function takesText(schema: InputSchema): boolean {
  if (Array.isArray(schema.type)) return schema.type.includes("string");
  const either = schema.oneOf ?? schema.anyOf;
  return Array.isArray(either) && either.length > 1 && either.some((item) => isRecord(item) && item.type === "string" && item.enum === undefined && item.const === undefined);
}

const LIST_SHAPE: ComposerShape = { kind: "message", key: HISTORY_KEY, title: undefined, examples: [], list: true };

/** An input that is a chat message list and nothing else: `{ "messages": [{ "role": "user", "content": "…" }] }`. */
function isMessageListInput(input: unknown): boolean {
  return isRecord(input) && Object.keys(input).length === 1 && HISTORY_KEY in input && isHistoryValue(input[HISTORY_KEY]);
}

/**
 * The composer for a declared input schema (null: the agent declares none). One that declares nothing but has been given a
 * chat message list or a text (its last input, `lastInput`) takes messages too: the box is a message box, not JSON.
 */
export function composerShape(schema: InputSchema | null | undefined, lastInput?: unknown): ComposerShape {
  if (schema === undefined) return { kind: "raw" };
  if (schema === null) return isMessageListInput(lastInput) ? LIST_SHAPE : typeof lastInput === "string" ? PLAIN_MESSAGE_SHAPE : { kind: "raw" };
  if (takesText(schema)) return PLAIN_MESSAGE_SHAPE;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  if (schema.type === "object" && Object.keys(properties).length === 1 && isHistoryField(properties[HISTORY_KEY])) return LIST_SHAPE;
  const required = Array.isArray(schema.required) ? schema.required.filter((item: unknown): item is string => typeof item === "string") : [];
  const history = HISTORY_KEY in properties && isHistoryField(properties[HISTORY_KEY]) && !required.includes(HISTORY_KEY) ? HISTORY_KEY : undefined;
  const keys = Object.keys(properties).filter((key) => key !== history);
  if (schema.type === "object" && keys.length === 1 && required.length === 1 && required[0] === keys[0]) {
    const field = properties[keys[0]!];
    if (isRecord(field) && field.type === "string" && field.enum === undefined) {
      const examples = Array.isArray(field.examples) ? field.examples.filter((item: unknown): item is string => typeof item === "string" && item.trim() !== "") : [];
      return {
        kind: "message", key: keys[0]!, title: typeof field.title === "string" ? field.title : undefined, examples: examples.slice(0, 3),
        ...(history === undefined ? {} : { history })
      };
    }
  }
  return { kind: "form" };
}

/** The input a message becomes. */
export function messageInput(shape: Extract<ComposerShape, { kind: "message" }>, text: string): string | Record<string, string | Array<{ role: "user"; content: string }>> {
  if (shape.plain === true) return text;
  return shape.list === true ? { [shape.key]: [{ role: "user", content: text }] } : { [shape.key]: text };
}

/** The text of a message-shaped input, if the input is one (`{ message: "…" }` with only that key, its history aside). */
export function messageOf(input: unknown, key: string): string | undefined {
  if (key === HISTORY_KEY && isMessageListInput(input)) return lastUserMessage((input as Record<string, unknown>)[HISTORY_KEY]);
  if (!isRecord(input)) return typeof input === "string" ? input : undefined;
  const own = withoutHistory(input);
  const keys = Object.keys(own);
  return keys.length === 1 && keys[0] === key && typeof own[key] === "string" ? own[key] as string : undefined;
}

/**
 * JSON that parses but is more than a message (`{"question": "…", "priority": "high"}`): the words Back to message
 * keeps (the message field's text, else none). `undefined` for a plain message or for text that is not JSON yet.
 */
export function messageBack(raw: string, key: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (messageOf(value, key) !== undefined) return undefined;
  return isRecord(value) && typeof value[key] === "string" ? value[key] as string : "";
}

function shortValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(2);
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

/**
 * A turn's input in one line: a single text as written; an object as `key value · key value` (strings unquoted, the
 * order the object has); anything else as JSON. The full input is in the Steps and Raw levels.
 */
export function inputSummary(input: unknown): { readonly kind: "text" | "fields"; readonly text: string } {
  if (typeof input === "string") return { kind: "text", text: input };
  // A turn an agent's Chat started (one build) is the message the person sent (chat/chat-turn.ts).
  const said = chatTurnMessage(input);
  if (said !== undefined) return { kind: "text", text: said };
  if (isRecord(input)) {
    // A chat turn's earlier messages are the conversation above it, not what was asked this turn.
    const entries = Object.entries(withoutHistory(input)).filter(([, value]) => value !== undefined && value !== null && value !== "");
    if (entries.length === 1 && typeof entries[0]![1] === "string") return { kind: "text", text: entries[0]![1] as string };
    return { kind: "fields", text: entries.map(([key, value]) => `${key} ${shortValue(value)}`).join(" · ") };
  }
  return { kind: "fields", text: shortValue(input) };
}

/**
 * The composer's folded line (§6.4: "collapsed to a one-line summary after the first send"): the input's one-line
 * summary with every line break and run of spaces made one space, so a multi-line note never adds lines. The line is
 * cut by the composer's width (CSS), not here, so the hover title and the copy hold every word.
 */
export function foldedSummary(input: unknown): string {
  return inputSummary(input).text.replace(/\s+/g, " ").trim();
}

/**
 * The words a conversation is named by, from its first input: the message as written; for fields, the first text value
 * in the input's own order, nested ones included (`{ customer: { name: "Ada Lovelace" } }` is "Ada Lovelace"), never
 * JSON; for an input with no text at all, its one-line summary.
 */
export function nameWords(input: unknown): string {
  const summary = inputSummary(input);
  if (summary.kind === "text") return summary.text;
  return firstText(input) ?? summary.text;
}

/**
 * The title of a conversation a run's input started: the input's first meaningful value (nameWords), or, when the input
 * holds nothing to read, "Run of <agent> at <time>".
 */
export function runTitle(input: unknown, agent: string, at: Date): string {
  const words = conversationName(nameWords(input));
  if (words !== "" && !/^(\[\]|\{\}|null|undefined)$/.test(words)) return words;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Run of ${agent} at ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function firstText(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    const found = firstText(item, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A conversation's name from its first message: one line, at most 60 characters, cut at a word. */
export function conversationName(text: string, limit = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  const cut = flat.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The composer's JSON box fits what it holds, 3 to 8 lines: a short last input never takes half a phone's screen. */
export function jsonRows(text: string): number {
  return Math.min(8, Math.max(3, text.split("\n").length));
}

// Plain text in a JSON box: a sentence typed where the input's JSON goes is named at the box, with that sentence written
// as this entry's JSON for an example, and Run says the same instead of sending. When the entry takes text (a message,
// or a form whose one text field is a whole input), Message or Form takes the sentence as it is.

/** Where plain text goes in an entry's input: under one field (`{"question": "…"}`), as the whole input (`"…"`), or nowhere, the input being fields (one example of them). */
export type TextHome =
  | { readonly kind: "field"; readonly key: string }
  | { readonly kind: "whole" }
  | { readonly kind: "fields"; readonly example: string };

/**
 * The words in a JSON box when they are plain text (a sentence, a word), not JSON; undefined for JSON, for an empty box,
 * and for a start that is JSON's own (`{`, `[`, `"`). While it is typed (`settled` false), a start that may still become
 * JSON (a number, true, false, null) is not called plain text either, so writing JSON never flickers a problem.
 */
export function plainText(text: string, settled = false): string | undefined {
  const said = text.trim();
  if (said === "" || /^[[{"]/.test(said)) return undefined;
  if (!settled && (/^[-\d]/.test(said) || ["true", "false", "null"].some((word) => word.startsWith(said)))) return undefined;
  try { JSON.parse(said); return undefined; } catch { return said; }
}

/** The key of an input that is one text (`{ "question": "…" }`, its chat history aside), if it is one. */
function textKeyOf(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const own = Object.entries(withoutHistory(input));
  return own.length === 1 && typeof own[0]![1] === "string" ? own[0]![0] : undefined;
}

/**
 * Where plain text goes in an entry's input. A message agent takes it as its message (`messageKey`). A form takes it in
 * its one text field when that alone is a whole input (form-value.ts textPath), else its input is fields, shown by its
 * first example (or a sketch of what it asks for). With no form, the last input it was given says the field when it was
 * one text; otherwise the text is written as a JSON text.
 */
export function textHome(messageKey: string | undefined, field: FormField | undefined, example: Json | undefined, lastInput: unknown): TextHome {
  if (messageKey !== undefined) return { kind: "field", key: messageKey };
  if (field !== undefined) {
    const path = textPath(field);
    if (path === "") return { kind: "whole" };
    if (path !== undefined) return { kind: "field", key: path.slice(1).replace(/~1/g, "/").replace(/~0/g, "~") };
    return { kind: "fields", example: oneLine(example ?? inputSketch(field)) };
  }
  if (example !== undefined) return { kind: "fields", example: oneLine(example) };
  const key = textKeyOf(lastInput);
  return key === undefined ? { kind: "whole" } : { kind: "field", key };
}

/** A value as one line of JSON, spaced like the examples written here: `{"order_id": "A-2210", "amount": 49}`. */
function oneLine(value: Json): string {
  if (!isRecord(value)) return JSON.stringify(value);
  return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`).join(", ")}}`;
}

/** The example keeps a long sentence to its first words, cut at a word: it shows how the text is written, not all of it. */
const EXAMPLE_TEXT = 40;
const exampleText = (said: string) => conversationName(said, EXAMPLE_TEXT);

/** How plain text is written as this entry's JSON, with one example. No closing period: it would read as part of the JSON. */
export function plainTextHow(said: string, home: TextHome): string {
  switch (home.kind) {
    case "field": return `put it in double quotes under a field name, for example ${oneLine({ [home.key]: exampleText(said) })}`;
    case "whole": return `put it in double quotes, for example ${JSON.stringify(exampleText(said))}`;
    case "fields": return `the input takes JSON fields, for example ${home.example}`;
  }
}

/** Said at the box while it holds plain text, before anything is pressed. */
export function plainTextHint(said: string, home: TextHome): string {
  return `This is plain text, not JSON: ${plainTextHow(said, home)}`;
}

/** Why a JSON box's text did not parse, said after "That is not JSON yet: ": an empty box; plain text and how it is written; else the parser's words. */
export function notJsonWhy(text: string, home: TextHome, error: unknown): string {
  if (text.trim() === "") return "the box is empty";
  const said = plainText(text, true);
  if (said !== undefined) return `this is plain text; ${plainTextHow(said, home)}`;
  const problem = jsonProblem(text);
  if (problem !== undefined) return jsonProblemWords(problem).replace(/^Line/, "line");
  return error instanceof Error ? error.message : String(error);
}

/** What Run says when the JSON box's text did not parse: the words the box shows while typing when it has a line to name, else "That is not JSON yet: ..." (an empty box, plain text). */
export function notJsonMessage(text: string, home: TextHome, error: unknown): string {
  const problem = plainText(text, true) === undefined ? jsonProblem(text) : undefined;
  return problem !== undefined ? jsonProblemWords(problem) : `That is not JSON yet: ${notJsonWhy(text, home, error)}`;
}
