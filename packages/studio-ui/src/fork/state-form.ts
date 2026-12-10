// A step's state keys as form fields: one concern, pure. Each key of the step's output becomes a field typed by its
// value (text, number, true/false, or JSON for a list or an object). Keys that name something internal (an id, a trace)
// are not fields: they travel with the edit unchanged. The form's value is the whole output, ready to write.

import { internalKey } from "../compare/change-words.js";
import { isRecord } from "../util/shared-guards.js";
import { AGENT_OUTPUT_LABELS, isAgentStepOutput } from "./agent-output-words.js";

export type FieldKind = "text" | "number" | "boolean" | "json";
export type JsonType = "text" | "number" | "boolean" | "list" | "object";
export interface FormField {
  readonly key: string; readonly kind: FieldKind; readonly text: string;
  /** The JSON type the step's value had, which an edit keeps (none for a null or a new key: those take anything). */
  readonly expect?: JsonType;
  /** The words the field goes by when its key has words of its own (an agent step's output); else its key names it. */
  readonly label?: string;
}
export interface StateForm {
  readonly fields: readonly FormField[];
  /** What the form does not show (ids, traces), written back as it was. */
  readonly kept: Readonly<Record<string, unknown>>;
}


function kindOf(value: unknown): FieldKind {
  if (typeof value === "string") return "text";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "json";
}

/** A value's JSON type, or undefined for null (no type to keep). */
export function jsonTypeOf(value: unknown): JsonType | undefined {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return "list";
  if (typeof value === "string") return "text";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "object") return typeof value as JsonType;
  return undefined;
}

const TYPE_WORDS: Record<JsonType, string> = { text: "text", number: "a number", boolean: "true or false", list: "a list", object: "an object" };

/** Why an edited value cannot take the place of a value of type `expect`: it has another JSON type (`key` names it). */
export function typeProblem(key: string, expect: JsonType | undefined, now: unknown): string | undefined {
  return expect === undefined || jsonTypeOf(now) === expect ? undefined : `${key} needs ${TYPE_WORDS[expect]}, like the value it had.`;
}

/** The first key of an edited output whose value has another JSON type than the step's value for that key had. */
export function valuesProblem(original: unknown, edited: unknown): string | undefined {
  if (!isRecord(original) || !isRecord(edited)) return undefined;
  for (const [key, value] of Object.entries(edited)) {
    const found = Object.hasOwn(original, key) ? typeProblem(key, jsonTypeOf(original[key]), value) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The form for a step's output, or undefined when it is not an object (only JSON can edit it). Each field keeps the
 * JSON type its key had in `baseline` (the step's own values), so an edit cannot quietly change it.
 */
export function formFor(output: unknown, baseline: unknown = output): StateForm | undefined {
  if (!isRecord(output)) return undefined;
  const fields: FormField[] = [];
  const kept: Record<string, unknown> = {};
  const agent = isAgentStepOutput(output);
  for (const [key, value] of Object.entries(output)) {
    if (internalKey(key)) { Object.defineProperty(kept, key, { value, enumerable: true, writable: true, configurable: true }); continue; }
    const kind = kindOf(value);
    const was = isRecord(baseline) && Object.hasOwn(baseline, key) ? jsonTypeOf(baseline[key]) : undefined;
    const label = agent && Object.hasOwn(AGENT_OUTPUT_LABELS, key) ? AGENT_OUTPUT_LABELS[key] : undefined;
    fields.push({ key, kind, ...(was === undefined ? {} : { expect: was }), ...(label === undefined ? {} : { label }), text: kind === "text" ? String(value) : kind === "json" ? JSON.stringify(value, null, 2) ?? "null" : String(value) });
  }
  return { fields, kept };
}

/** Whether a field's text can be read as its kind; the words say what is wrong when it cannot, naming the field as the form does. */
export function fieldProblem(field: FormField): string | undefined {
  const name = field.label ?? field.key;
  if (field.kind === "number") return field.text.trim() !== "" && Number.isFinite(Number(field.text)) ? undefined : `${name} needs a number.`;
  if (field.kind === "json") {
    let value: unknown;
    try { value = JSON.parse(field.text); } catch { return `${name} isn't valid JSON yet.`; }
    return typeProblem(name, field.expect, value);
  }
  return undefined;
}

/** The step's whole output from the form's fields, in the order the output had them (kept keys first-seen order is not significant). */
export function formValue(form: StateForm, fields: readonly FormField[]): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  const put = (key: string, item: unknown) => { Object.defineProperty(value, key, { value: item, enumerable: true, writable: true, configurable: true }); };
  for (const [key, item] of Object.entries(form.kept)) put(key, item);
  for (const field of fields) {
    if (fieldProblem(field) !== undefined) continue;
    put(field.key, field.kind === "text" ? field.text : field.kind === "number" ? Number(field.text) : field.kind === "boolean" ? field.text === "true" : JSON.parse(field.text));
  }
  return value;
}
