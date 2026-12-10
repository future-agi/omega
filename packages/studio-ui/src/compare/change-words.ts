// What changed between two compared values, in a person's words: one concern, pure. A comparison of two checkpoints'
// state (`nodes.<step>.<key>`, `state.<key>`; `steps[n]` repeats the nodes and stays out of the words) or of two runs'
// steps (`<Step>.input|output.<key>`) reads as "Step 'Draft': answer changed from "no" to "yes"". Ids and traces are
// never said; a change to one counts as hidden, and the raw view still holds it. Own properties only.

import { diffFields, type FieldChange } from "./field-diff.js";
import { humanNode } from "../threads/history-words.js";
import { isRecord } from "../util/shared-guards.js";

export type WordsStyle = "checkpoint" | "runs";
export interface ChangeLine { readonly key: string; readonly text: string }
export interface ChangeWords {
  readonly lines: readonly ChangeLine[];
  /** Changes left out because only an id or a trace differs. */
  readonly hidden: number;
  /**
   * How many fields the lines are about, each once: a field a step wrote and a later step read ("content" in Research's
   * output, Final's input and the state) is one line and one field, so two runs and two saved points of the same pair count
   * alike. It is the number of lines unless one field changed two ways (a step's output and the state its reducer kept).
   */
  readonly fields: number;
  /** Changes to internal ids (a tool's idempotency key, a journal step id, a hash or fingerprint): folded under one line. */
  readonly ids: readonly ChangeLine[];
}

const INTERNAL = new Set(["id", "runid", "traceid", "sessionid", "threadid", "checkpointid", "agentid", "parentrunid", "spanid", "statebarrier"]);
/** A key that names something internal (an id, a trace), not something a person wrote. */
export function internalKey(key: string): boolean {
  const name = key.replace(/[_\-\s]/g, "").toLowerCase();
  return INTERNAL.has(name);
}

// Ids a tool or the journal makes for itself, by key: an idempotency key, a journal step or tool call id, a hash, a
// fingerprint, a digest. A person reads past them; they fold into one "internal ids changed (N)" line.
const OPAQUE_KEY = /(idempotencykey|journalstepid|toolcallid|fingerprint|hash|digest|checksum|nonce|etag)$/;
/** A key that names an id a tool or the journal made (not something a person wrote). */
export function opaqueKey(key: string): boolean {
  return OPAQUE_KEY.test(key.replace(/[_\-\s]/g, "").toLowerCase());
}
// A value that is only an id: hex of 16 or more, with an optional short prefix ("dtsk-", "tool-", "sha256:") and suffix.
const OPAQUE_VALUE = /^(?:[a-z][a-z0-9]{0,15}[-_:])?[0-9a-f]{16,}(?:-\d+)?$/i;
const opaqueValue = (value: unknown): boolean => typeof value === "string" && OPAQUE_VALUE.test(value);

const MAX = 80;
const clip = (text: string): string => text.length > MAX ? `${text.slice(0, MAX).trimEnd()}…` : text;
function visible(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(visible);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => !internalKey(key) && !opaqueKey(key)).map(([key, item]) => [key, visible(item)]));
  return value;
}
/** Text saved as JSON (an edit form's `"Order 77"` or `{"a":1}`) as the value it holds; other text as it is. */
function unwrapped(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!(text.startsWith("\"") && text.endsWith("\"") && text.length >= 2) && !(text.startsWith("{") && text.endsWith("}"))) return value;
  try { return JSON.parse(text) as unknown; } catch { return value; }
}
/** Text in quotes on one line, its own quotes kept and no escape sequences. */
const quoted = (text: string): string => `"${clip(text.replace(/\s+/g, " ").trim())}"`;
/** A value inside a list or an object, on one line. */
function inline(value: unknown): string {
  if (typeof value === "string") return quoted(value);
  if (Array.isArray(value)) {
    try { return clip(JSON.stringify(value) ?? String(value)); } catch { return clip(String(value)); }
  }
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return clip(entries.length === 0 ? "nothing" : entries.map(([key, item]) => `${key}: ${inline(item)}`).join(", "));
  }
  return value === null ? "nothing" : String(value);
}
const MAX_LINES = 8;
/**
 * One value as a person reads it: text in quotes, a number or a yes/no plainly, an object as its key: value lines (each
 * on a line of its own, after a line break), a list as compact JSON. No ids.
 */
function said(value: unknown): string {
  if (value === undefined) return "nothing";
  const shown = visible(unwrapped(value));
  if (isRecord(shown)) {
    const entries = Object.entries(shown);
    if (entries.length === 0) return "nothing";
    const lines = entries.slice(0, MAX_LINES).map(([key, item]) => `${key}: ${inline(item)}`);
    if (entries.length > MAX_LINES) lines.push(`and ${entries.length - MAX_LINES} more`);
    return `\n${lines.join("\n")}`;
  }
  return inline(shown);
}
/** "from <value> to <value>": a value said over lines starts on the next line ("to\ncity: …"). */
const joined = (word: string, value: string): string => value.startsWith("\n") ? `${word}${value}` : `${word} ${value}`;

function segments(path: string): readonly string[] {
  return path.split(/\.|\[(\d+)\]/).filter((part): part is string => part !== undefined && part !== "");
}
const isIndex = (part: string) => /^\d+$/.test(part);
const subject = (parts: readonly string[]): string => parts.map((part) => isIndex(part) ? `item ${Number(part) + 1}` : part).join(" ");

interface Place { readonly stepId?: string; readonly step: string | undefined; readonly part: string | undefined; readonly field: readonly string[] }

function place(change: FieldChange, style: WordsStyle, stepName: (id: string) => string): Place | undefined {
  const parts = segments(change.path);
  if (style === "checkpoint") {
    if (parts[0] === "steps") return undefined;
    if (parts[0] === "nodes" && parts.length >= 2) return { stepId: parts[1]!, step: stepName(parts[1]!), part: undefined, field: parts.slice(2) };
    if (parts[0] === "state" && parts.length >= 2) return { step: undefined, part: undefined, field: parts.slice(1) };
    return { step: undefined, part: undefined, field: parts };
  }
  if (parts.length === 0) return { step: undefined, part: undefined, field: [] };
  const part = parts[1] === "input" || parts[1] === "output" ? parts[1] : undefined;
  return { stepId: parts[0]!, step: parts[0]!, part, field: parts.slice(part === undefined ? 1 : 2) };
}

/** A change's values as one comparable text: the same change seen twice (in a step and in the state) reads alike. */
function signature(value: unknown): string {
  if (value === undefined) return "";
  try { return JSON.stringify(visible(value)) ?? String(value); } catch { return String(value); }
}

/**
 * A line before it is said: the field and the value it ends on (`same`), the value alone (`value`, absent for a removal),
 * the field it is about, whether it is a step's whole input (`whole`), and its words with and without "ran". A step's write
 * is said each time a step makes it; a read (a run's step input) or the state repeating a write is said only when no step's
 * write says it: a step's whole input has no field of its own, so it is said only when no write ends on its value.
 */
interface Candidate {
  readonly key: string; readonly same: string; readonly value?: string; readonly field: string; readonly role: "write" | "read" | "state";
  readonly whole: boolean; readonly ran?: string; readonly text: (ran: boolean) => string;
}

/**
 * Every change a person would read, once each, in the order the values hold them: a change seen in a step and again in the
 * state, or written by one step and read by the next with the same value, is one line, said with the step that made it. A
 * saved point's step is said by `stepName` (the map's label for its id, "Output" for `final`), else by its id in words.
 */
export function changeLines(before: unknown, after: unknown, style: WordsStyle, stepName: (id: string) => string = humanNode): ChangeWords {
  const found: Candidate[] = [];
  const ids: ChangeLine[] = [];
  let hidden = 0;
  // The field a line is about, without the step or the side (input or output) it was seen in; a whole step by its id
  // where it has one: two steps the map labels alike are two steps.
  const fieldOf = (at: Place, more: readonly string[] = []) => {
    const field = [...at.field, ...more];
    return field.length === 0 ? `step\u0000${at.stepId ?? at.step ?? ""}` : JSON.stringify(field);
  };
  const add = (key: string, at: Place, more: readonly string[], same: string, text: (ran: boolean) => string, ran?: string, read = at.part === "input") => {
    const field = fieldOf(at, more);
    const role = at.step === undefined ? "state" : read ? "read" : "write";
    const whole = role === "read" && at.part === "input" && at.field.length === 0;
    found.push({ key, same: `${field}\u0000${same}`, ...(same.startsWith("=") ? { value: same } : {}), field, role, whole, ...(ran === undefined ? {} : { ran }), text });
  };
  for (const change of diffFields(before, after)) {
    if (change.kind === "Unchanged") continue;
    const at = place(change, style, stepName);
    if (at === undefined) continue;
    const last = at.field.at(-1);
    if (at.field.some((part) => internalKey(part)) || at.stepId !== undefined && internalKey(at.stepId)) { hidden += 1; continue; }
    // An id a tool or the journal made: said under the one "internal ids changed" line, not as a field a person changed.
    const opaque = at.field.some((part) => opaqueKey(part))
      || change.kind === "Changed" && opaqueValue(change.before) && opaqueValue(change.after);
    const lead = at.step === undefined ? "" : `Step '${at.step}'`;
    const what = [at.part, subject(at.field)].filter((part): part is string => part !== undefined && part !== "").join(" ");
    const same = change.kind === "Removed" ? "Removed" : `=${signature(change.after)}`;
    const say = (words: string) => {
      const text = lead === "" ? `${what === "" ? "Value" : what} ${words}` : what === "" ? `${lead} ${words}` : `${lead}: ${what} ${words}`;
      if (opaque) { ids.push({ key: `id:${ids.length}:${change.path}`, text }); return; }
      add(change.path, at, [], same, () => text);
    };
    if (change.kind === "Changed") {
      const from = said(change.before);
      say(`${joined("changed from", from)}${from.startsWith("\n") ? "\n" : " "}${joined("to", said(change.after))}`);
      continue;
    }
    if (change.kind === "Removed") { say(`was removed (it was ${said(change.before).replace(/^\n/, "").replace(/\n/g, ", ")})`); continue; }
    // Added: a whole step arriving reads as the fields it brought; a field as its value.
    if (at.step !== undefined && at.field.length === 0 && at.part === undefined) {
      // A step of a run arrives as its input and output: what it wrote is its output's fields, as a saved point holds them.
      const wrote = style === "runs" && isRecord(change.after) && Object.hasOwn(change.after, "output") && isRecord(change.after["output"]) ? change.after["output"] : change.after;
      const fields = isRecord(wrote) ? Object.entries(wrote).filter(([key]) => !internalKey(key) && !opaqueKey(key)) : [];
      const meaningful = fields.filter(([, value]) => !(Array.isArray(value) && value.length === 0) && value !== 0 && value !== null && value !== "");
      const group = change.path;
      // What a run's new step read: each input field, said when no step's write says that value.
      const input = wrote !== change.after && isRecord(change.after) ? change.after["input"] : undefined;
      const read = isRecord(input) ? Object.entries(input)
        .filter(([key, value]) => !internalKey(key) && !opaqueKey(key) && !(Array.isArray(value) && value.length === 0) && value !== null && value !== "") : [];
      if (meaningful.length === 0 && read.length === 0) { add(change.path, at, [], "ran", () => `${lead} ran`); continue; }
      // The step's first line said says it ran; a state line it repeats is said once, with the step.
      for (const [key, value] of meaningful) add(`${change.path}.${key}`, at, [key], `=${signature(value)}`,
        (ran) => joined(ran ? `${lead} ran: ${key} is` : `${lead}: ${key} is`, said(value)), group);
      for (const [key, value] of read) add(`${change.path}.input.${key}`, at, [key], `=${signature(value)}`,
        (ran) => joined(ran ? `${lead} ran: input ${key} is` : `${lead}: input ${key} is`, said(value)), group, true);
      continue;
    }
    if (last === undefined) { say(joined("was added:", said(change.after))); continue; }
    say(joined("added:", said(change.after)));
  }
  // Each step's write once per step; a read or a state line only where no write ends the field on that value, then the
  // first of them (a step's read before the state). A step's whole input is said only where no write ends on its value
  // (Support given the question Input wrote is Input's line). Each said where its value is first seen.
  const written = new Set(found.flatMap((candidate) => candidate.role === "write" && candidate.value !== undefined ? [candidate.value] : []));
  const groups = new Map<string, Candidate[]>();
  for (const candidate of found) groups.set(candidate.same, [...groups.get(candidate.same) ?? [], candidate]);
  const chosen = new Map<string, readonly Candidate[]>();
  for (const [same, group] of groups) {
    const writes = group.filter((candidate) => candidate.role === "write");
    const one = writes.length > 0 ? writes : [group.find((candidate) => candidate.role === "read") ?? group[0]!];
    chosen.set(same, one.filter((candidate) => !(candidate.whole && candidate.value !== undefined && written.has(candidate.value))));
  }
  const order: Candidate[] = [];
  for (const candidate of found) if (order.every((had) => had.same !== candidate.same)) order.push(...chosen.get(candidate.same)!);
  const ranSaid = new Set<string>();
  const lines: ChangeLine[] = order.map((candidate, index) => {
    const ran = candidate.ran !== undefined && !ranSaid.has(candidate.ran);
    if (candidate.ran !== undefined) ranSaid.add(candidate.ran);
    return { key: `${index}:${candidate.key}`, text: candidate.text(ran) };
  });
  return { lines, hidden, fields: new Set(order.map((candidate) => candidate.field)).size, ids };
}
