// The response schema a waiting interrupt asks its answer in (a LangGraph interrupt's `response_schema`): one concern.
// Read from untyped data as the interrupt's own field; the field's name lives in one constant so a rename is one line.
// Studio's server checks every answer against the schema with the protocol's validator, which refuses (fails closed)
// any keyword outside STUDIO_JSON_SCHEMA_KEYWORDS (and a keyword value it cannot read): the page says so rather than
// offering an answer that cannot land.

import { uncheckedStudioJsonSchemaPart } from "@omega/studio-protocol/client";
import { formFromSchema, type FormSchema } from "../input/form-schema.js";

/** The interrupt field that carries the answer's JSON Schema. */
export const ANSWER_SCHEMA_FIELD = "answerSchema";
/** The most characters of a schema-derived reason the page echoes. */
export const MAX_REASON_CHARACTERS = 80;

function answerSchemaOf(interrupt: unknown): Record<string, unknown> | undefined {
  if (typeof interrupt !== "object" || interrupt === null || !Object.hasOwn(interrupt, ANSWER_SCHEMA_FIELD)) return undefined;
  const schema: unknown = Reflect.get(interrupt, ANSWER_SCHEMA_FIELD);
  return typeof schema === "object" && schema !== null && !Array.isArray(schema) ? schema as Record<string, unknown> : undefined;
}

/** The answer form for an interrupt: none when it declares no schema object, else the form or why it cannot be built. */
export function answerFormOf(interrupt: unknown): FormSchema | undefined {
  const schema = answerSchemaOf(interrupt);
  return schema === undefined ? undefined : formFromSchema(schema);
}

/**
 * What in the interrupt's answer schema Studio's server cannot check ("dependentSchemas", "$ref beside default"), so it
 * refuses every answer; none when it can check all of it. The protocol's own rule, shared with the server's validator.
 */
export function uncheckedAnswerKeywordOf(interrupt: unknown): string | undefined {
  const schema = answerSchemaOf(interrupt);
  return schema === undefined ? undefined : uncheckedStudioJsonSchemaPart(schema);
}

/** A schema-derived reason cut to MAX_REASON_CHARACTERS. */
export function boundedReason(text: string): string {
  const characters = Array.from(text);
  return characters.length <= MAX_REASON_CHARACTERS ? text : `${characters.slice(0, MAX_REASON_CHARACTERS - 1).join("")}…`;
}

/** The one line shown above the JSON box when the schema uses something the form cannot show (Studio still checks the answer). */
export const unbuiltFormWords = (reason: string) => `The answer form could not be built: the schema ${boundedReason(reason)}. Answer in JSON instead.`;

/** The one line shown when Studio's server cannot check answers to the schema, so it refuses every answer. */
export const uncheckedSchemaWords = (keyword: string) =>
  `Studio can't check answers to this schema (it uses ${boundedReason(keyword)}), so it refuses any answer. Change the schema, or answer from the run's own code.`;

/** The prefix of a LangGraph pause's row key (studio's langgraph-pause.ts makes it); the page reads the row's own `key`. */
const LANGGRAPH_KEY_PREFIX = "langgraph:";
/** The most characters of a graph's error the card repeats. */
export const MAX_GRAPH_ERROR_CHARACTERS = 200;

/**
 * Whether a wait is a LangGraph interrupt, as the server decides it: its row key is one a LangGraph pause made AND its
 * entry is a LangGraph bridge (`inLangGraphEntry`; undefined when the page does not know, then the key decides). The
 * graph, not Studio, checks the answer to such a wait (retryably), so the form's checks are guidance there and never
 * stop a send. A native wait keyed alike on another entry keeps the strict Omega checks.
 */
export function isLangGraphWait(interrupt: unknown, inLangGraphEntry?: boolean): boolean {
  if (inLangGraphEntry === false) return false;
  if (typeof interrupt !== "object" || interrupt === null || !Object.hasOwn(interrupt, "key")) return false;
  const key: unknown = Reflect.get(interrupt, "key");
  return typeof key === "string" && key.startsWith(LANGGRAPH_KEY_PREFIX);
}

/** The one line shown above the JSON box when a LangGraph wait's schema cannot be built into a form. */
export const graphChecksWords = "The answer form could not be built from this schema; answer in JSON. The graph checks the answer.";

/** "The graph rejected this answer: <error>", the error cut to its first line and MAX_GRAPH_ERROR_CHARACTERS; undefined when it has none. */
export function graphRejectionWords(error: string | undefined): string | undefined {
  const line = error?.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "");
  if (line === undefined) return undefined;
  const characters = Array.from(line);
  return `The graph rejected this answer: ${characters.length <= MAX_GRAPH_ERROR_CHARACTERS ? line : `${characters.slice(0, MAX_GRAPH_ERROR_CHARACTERS - 1).join("")}…`}`;
}

/** The line under the raw answer box: what plain text and JSON each send. */
export const rawAnswerWords = 'Plain text is sent as a string: yes sends "yes". For another kind of value write JSON, for example {"approved": true}.';

/** The placeholder of a tool step's empty answer box (workflowInterrupt), beside rawAnswerWords. */
export const rawAnswerPlaceholder = "Type an answer in words or as JSON.";

/**
 * The value a raw answer box holds. Valid JSON is the value it holds; text that does not start like JSON (not `{`, `[` or a
 * quote) is the string typed, so a bare `yes` answers "yes", as `omega workflow resume --value yes` does. Text that starts
 * like JSON but does not parse is refused, with the way to write a string.
 */
export function answerFromRawText(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, message: "Type an answer: plain text is sent as a string, or write JSON." };
  try { return { ok: true, value: JSON.parse(trimmed) as unknown }; } catch { /* not JSON: plain text unless it starts like JSON */ }
  if (/^[{["]/.test(trimmed)) return { ok: false, message: 'The answer is not valid JSON. To send text, type it without braces or quotes (yes), or quote it ("yes").' };
  return { ok: true, value: trimmed };
}
