// A tool call's decision, the pure part: one concern. What changed between the model's arguments and the person's
// (the edits that go with Approve, and which fields to mark "edited"), the words for a tool's tag, and the field
// problems a 422 `invalid_tool_arguments` names.

import { StudioClientError, type StudioAnswerProblem, type StudioToolTag } from "@omega/studio-protocol/client";
import type { Json } from "../state/json-patch.js";
import { pointerOfPath } from "../interrupts/decision-words.js";

export type JsonRecord = { readonly [key: string]: Json };

/** The tag as a word with what it means (never colour alone). */
export const TAG_WORDS: Readonly<Record<StudioToolTag, { readonly word: string; readonly about: string }>> = {
  destructive: { word: "destructive", about: "This tool changes or deletes things." },
  writes: { word: "writes", about: "This tool changes something outside the run." },
  "read-only": { word: "read-only", about: "This tool only reads." }
};

/** The top-level fields whose value the person changed (in the model's order, then any added). */
export function editedKeys(original: JsonRecord, edited: JsonRecord): string[] {
  const keys = [...Object.keys(original), ...Object.keys(edited).filter((key) => !Object.hasOwn(original, key))];
  return keys.filter((key) => canonical(original[key]) !== canonical(edited[key]));
}

/** The arguments to send with Approve: the person's, when they differ from the model's; otherwise none. */
export function toolEdits(original: JsonRecord, edited: JsonRecord | undefined): JsonRecord | undefined {
  if (edited === undefined) return undefined;
  return editedKeys(original, edited).length === 0 ? undefined : edited;
}

/** The problems a 422 `invalid_tool_arguments` names, by field pointer. */
export function toolProblemsOf(error: unknown): ReadonlyMap<string, string> | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "invalid_tool_arguments") return undefined;
  const problems = (error.details?.problems ?? []) as StudioAnswerProblem[];
  return new Map(problems.map((problem) => [pointerOfPath(problem.path), `${problem.path} ${problem.message}`]));
}

/** A value as one line for a tooltip ("was: …"). */
export function shortValue(value: Json | undefined): string {
  const text = value === undefined ? "nothing" : typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonical(value: Json | undefined): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
}
