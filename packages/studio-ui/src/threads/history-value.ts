import { isRecord } from "../util/shared-guards.js";
// How a saved state value reads in a checkpoint's Details: as words and labelled lines, not JSON. Pure.

/** Text longer than this is clamped until it is asked for. */
export const CLAMP_CHARACTERS = 160;
/** Nested fields deeper than this read as indented JSON. */
export const MAX_DEPTH = 4;
/** Indented JSON longer than this many lines is clamped until it is asked for. */
export const CLAMP_LINES = 12;
/**
 * Engine bookkeeping that is not the user's state: ids of the runtime and the channel barrier's merge record. Left out of the
 * readable first view at every depth, including the indented JSON past MAX_DEPTH. Display only: the page still receives them and Raw shows them.
 */
const INTERNAL_FIELDS: ReadonlySet<string> = new Set(["runtimeRunId", "runtimeTraceId", "stateBarrier"]);
export const isInternalField = (key: string): boolean => INTERNAL_FIELDS.has(key);
/** What a workflow's saved state holds of the agent's own: its input, each node's output and the shared state. */
const OWN_FIELDS = ["input", "nodes", "state"];
/**
 * The keys of a saved state that are the agent's own, and those that are the run's records, read under Raw. In a
 * workflow's state (a `nodes` record and a `steps` list) everything but OWN_FIELDS is the run's: its step list with child
 * runs, their checkpoints and graph fingerprints, loops, goto and command records. Any other state is all the agent's
 * own. Internal fields are in neither list: Raw shows them, nothing names them.
 */
export function stateKeys(state: unknown): { readonly own: string[]; readonly runtime: string[] } {
  const own: string[] = [], runtime: string[] = [];
  if (isRecord(state)) for (const key of Object.keys(state)) if (!isInternalField(key))
    (isRecord(state["nodes"]) && Array.isArray(state["steps"]) && !OWN_FIELDS.includes(key) ? runtime : own).push(key);
  return { own, runtime };
}
/** An id the runtime made (`tool_call_<uuid>`, `workflow_checkpoint_<uuid>`): left out of the readable view like the internal fields. */
const RUNTIME_ID = /^(tool_call|workflow_[a-z]+)_[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const hidden = (key: string, value: unknown): boolean => isInternalField(key) || typeof value == "string" && RUNTIME_ID.test(value);
/** A list of plain values at most this long reads on one line ("a, b, c"). */
const ONE_LINE = 80;

export type ReadableValue =
  | { readonly kind: "text"; readonly text: string; readonly quiet: boolean }
  | { readonly kind: "json"; readonly text: string }
  | { readonly kind: "fields"; readonly fields: readonly { readonly label: string; readonly value: unknown }[] };

const plain = (value: unknown): boolean => value === null || ["string", "number", "boolean"].includes(typeof value);

/** One plain value in words: text as it is, "None" for null, numbers and true/false as written. */
function plainWords(value: unknown): { readonly text: string; readonly quiet: boolean } {
  if (value === null || value === undefined) return { text: "None", quiet: true };
  if (typeof value === "string") return value === "" ? { text: "Empty text", quiet: true } : { text: value, quiet: false };
  return { text: String(value), quiet: false };
}

/** Indented JSON for a value too deep to lay out as fields, one key per line, without the internal fields of any record in it. */
function jsonText(value: unknown): string {
  const readable = (key: string, item: unknown) => hidden(key, item) ? undefined : item;
  try { return JSON.stringify(value, readable, 2) ?? String(value); } catch { return String(value); }
}

/** A state value as one text or as labelled fields (an object's keys, a list's items), `depth` levels in. */
export function readableValue(value: unknown, depth = 0): ReadableValue {
  if (plain(value) || value === undefined) return { kind: "text", ...plainWords(value) };
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: "text", text: "Empty list", quiet: true };
    const line = value.every(plain) ? value.map((item) => plainWords(item).text).join(", ") : undefined;
    if (line !== undefined && line.length <= ONE_LINE) return { kind: "text", text: line, quiet: false };
    if (depth >= MAX_DEPTH) return { kind: "json", text: jsonText(value) };
    return { kind: "fields", fields: value.map((item, index) => ({ label: `Item ${index + 1}`, value: item })) };
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => !hidden(key, value[key]));
    if (keys.length === 0) return { kind: "text", text: "Nothing", quiet: true };
    if (depth >= MAX_DEPTH) return { kind: "json", text: jsonText(value) };
    return { kind: "fields", fields: keys.map((key) => ({ label: key, value: value[key] })) };
  }
  return { kind: "text", text: jsonText(value), quiet: false };
}

/** Indented JSON cut after `limit` lines. */
export function clampLines(text: string, limit = CLAMP_LINES): { readonly head: string; readonly clamped: boolean } {
  const lines = text.split("\n");
  return lines.length <= limit ? { head: text, clamped: false } : { head: `${lines.slice(0, limit).join("\n")}\n…`, clamped: true };
}

/** Text cut at the clamp, on a word boundary when one is near. */
export function clampText(text: string, limit = CLAMP_CHARACTERS): { readonly head: string; readonly clamped: boolean } {
  if (text.length <= limit) return { head: text, clamped: false };
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return { head: `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`, clamped: true };
}
