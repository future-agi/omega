// What a node card says after the node ran (STUDIO-10X §6.5 "Line 2 after the node ran"): one concern, pure. A
// one-line semantic preview of the step's own record, never a runtime record: an agent's JSON `content` as its first
// field (`route: "refund"`), plain text as its first 48 characters, a tool as "✓ <short result>" (its record's first two
// short words, `✓ A-1001 · Trail running shoes`; ✕ when it failed),
// a decision as "→ <the step it routed to>", an approval as what the person decided ("✓ Approved"), a wait as the
// answer given, the input as what was asked (every field of it). A wait or approval that still waits says what it asks (its declared
// reason), never the record it waits with. A record the runtime writes for a wait or an approval (`{ kind: "wait",
// value }`, `{ waiting: … }`) reads as its answer or decision wherever it travels, an output node included. The full
// text is kept for the card's title (calm rule 15: a cut label has its whole text one hover away). A failed step's
// first error line is its own line.

import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { nodeName } from "./node-words.js";
import { failureCause, failureDisplayText } from "../failure/failure-cause.js";
import { inputSummary } from "../input/composer-shape.js";
import { secretValue } from "../fork/fork-name.js";
import { isRecord } from "../util/shared-guards.js";

export type StepRecord = StudioRunView["steps"][number];

export const PREVIEW_LIMIT = 48;

export interface PreviewText {
  readonly full: string;
  /** What the card shows: at most PREVIEW_LIMIT characters, cut at a word when one ends near the limit. */
  readonly short: string;
  /** A line that shows a fork's edited field: the field's label ("name: "); the new value after it is highlighted. */
  readonly editLabel?: string;
}

/** Keys a runtime record carries that never preview a step (calm rules 9 and 12). */
const RUNTIME_KEYS: ReadonlySet<string> = new Set([
  "id", "agentId", "sessionId", "traceId", "runId", "threadId", "runtimeRunId", "runtimeTraceId", "toolResults", "toolResult",
  "learningItems", "memoriesWritten", "metadata", "usage", "callId", "checkpointId", "nodeId", "resumeKey", "approvalId"
]);
/** Keys whose string is the step's text, in the order they are looked for. */
const TEXT_KEYS = ["answer", "text", "content", "message", "output"] as const;


function parsedObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return isRecord(value) ? value : undefined;
  } catch { return undefined; }
}

const oneLine = (text: string) => plainWords(text).replace(/\s+/g, " ").trim();

/**
 * Markdown read as the words it shows, for a one-line preview (a card shows "Answer: Yes, Acme should…", never
 * "**Answer:** Yes…"): emphasis and code marks, heading and list markers, and a link's address are dropped.
 */
export function plainWords(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])([*_])(?=\S)([^*_\n]*?\S)\2(?!\w)/g, "$1$3")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}
const valueText = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

/** The first plain field of a record as `key: value` (a string value quoted, as the spec writes `route: "refund"`). */
function firstField(record: Record<string, unknown>): string | undefined {
  const entry = Object.entries(record).find(([key, value]) => !RUNTIME_KEYS.has(key) && value !== undefined && value !== null);
  return entry === undefined ? undefined : `${entry[0]}: ${valueText(entry[1])}`;
}

/** "✓ Approved" or "✕ Rejected", with the person's reason when they gave one. */
function decidedLine(approved: boolean, reason: unknown): string {
  const why = typeof reason === "string" && reason.trim() !== "" ? `: ${oneLine(reason)}` : "";
  return `${approved ? "✓ Approved" : "✕ Rejected"}${why}`;
}

/** What a wait or approval asks while it waits: its declared reason, when it has one. */
function askedLine(waiting: unknown): string | undefined {
  if (!isRecord(waiting) || typeof waiting.reason !== "string") return undefined;
  return oneLine(waiting.reason) === "" ? undefined : oneLine(waiting.reason);
}

/**
 * A record the runtime writes for a person's step, read as what it means: a wait's answer (`{ kind: "wait", value }`),
 * an approval's decision (`{ kind: "approval", approved }`), or what a step still waiting asks (`{ waiting: … }`).
 * `undefined` for any other value; `null` for a runtime record that holds nothing to show (never its fields).
 */
function personLine(record: Record<string, unknown>): string | undefined | null {
  if (isRecord(record.waiting) && typeof record.waiting.kind === "string") return askedLine(record.waiting) ?? null;
  if (typeof record.nodeId !== "string") return undefined;
  if (record.kind === "wait" && "value" in record) return answeredFields(record.value) ?? valueLine(record.value) ?? null;
  if (record.kind === "approval" && typeof record.approved === "boolean") return decidedLine(record.approved, record.reason);
  return undefined;
}

/** A wait's answer that is a record of plain fields, every field in one line (`plan: "pro" · seats: 3`); undefined for any other value. */
function answeredFields(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const fields = Object.entries(value).filter(([key, item]) => !RUNTIME_KEYS.has(key) && item !== undefined && item !== null && item !== "")
    .map(([key, item]) => `${key}: ${valueText(item)}`);
  return fields.length === 0 ? undefined : fields.join(" · ");
}

/**
 * What a tool returned, as one line: a record's first two short words (`A-1001 · Trail running shoes`), else the line
 * its value reads as. A short word is a string of at most 60 characters on one of the record's plain fields.
 */
export function resultLine(value: unknown): string | undefined {
  const record = typeof value === "string" ? parsedObject(value) : isRecord(value) ? value : undefined;
  if (record === undefined || TEXT_KEYS.some((key) => typeof record[key] === "string")) return valueLine(value);
  const words = Object.entries(record)
    .filter(([key, item]) => !RUNTIME_KEYS.has(key) && typeof item === "string" && item.trim() !== "" && item.length <= 60)
    .map(([, item]) => oneLine(item as string)).slice(0, 2);
  return words.length > 0 ? words.join(" · ") : valueLine(value);
}

/** A value as the one line it reads as: text, a JSON string's first field, a record's text key or first field. */
export function valueLine(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const parsed = parsedObject(value);
    if (parsed !== undefined) return recordLine(parsed);
    return oneLine(value) === "" ? undefined : oneLine(value);
  }
  if (Array.isArray(value)) {
    const texts = value.filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string").map((part) => (part as { text: string }).text);
    if (texts.length > 0) return oneLine(texts.join(" "));
    const last = [...value].reverse().find((item) => isRecord(item) && item.role === "assistant" && typeof item.content === "string") as { content: string } | undefined;
    return last === undefined ? (value.length === 0 ? undefined : oneLine(JSON.stringify(value))) : valueLine(last.content);
  }
  return isRecord(value) ? recordLine(value) : String(value);
}

/** A record as one line: a person's step as its answer or decision, a tool result as what it returned, else its text. */
function recordLine(value: Record<string, unknown>): string | undefined {
  const person = personLine(value);
  if (person !== undefined) return person ?? undefined;
  // A tool result record ({ name, ok, content }) reads as what the tool returned.
  if (typeof value.name === "string" && typeof value.ok === "boolean" && "content" in value) return valueLine(value.content);
  for (const key of TEXT_KEYS) if (typeof value[key] === "string") return valueLine(value[key]);
  return firstField(value);
}

/** Cut to PREVIEW_LIMIT characters, at the last word break in the final third when there is one. */
export function shorten(full: string, limit = PREVIEW_LIMIT): PreviewText {
  if (full.length <= limit) return { full, short: full };
  const head = full.slice(0, limit - 1);
  const space = head.lastIndexOf(" ");
  return { full, short: `${(space > (limit * 2) / 3 ? head.slice(0, space) : head).trimEnd()}…` };
}

/** "→ Fast lane": where a decision sent the run, from the edges it matched (undefined before it routed). */
function routedTo(graph: Pick<StudioGraphDocument, "nodes" | "edges">, nodeId: string, matched: ReadonlySet<string>): string | undefined {
  const names = graph.edges.filter((edge) => edge.source === nodeId && matched.has(edge.id))
    .map((edge) => graph.nodes.find((node) => node.id === edge.target))
    .filter((node) => node !== undefined).map((node) => nodeName(node));
  return names.length === 0 ? undefined : `→ ${names.join(", ")}`;
}

/** Line 2 once the node ran: its record read as one line; undefined when the record holds nothing to show. */
export function previewLine(
  record: StepRecord, graph: Pick<StudioGraphDocument, "nodes" | "edges">, matched: ReadonlySet<string>
): PreviewText | undefined {
  if (record.status === "failed") return undefined;
  if (record.status === "waiting") {
    // Still waiting: a wait or approval says what it asks (the reason its author declared); any other step waits for
    // something the conversation shows, so its card keeps saying what it is.
    if (record.kind !== "wait" && record.kind !== "approval") return undefined;
    const asked = askedLine(record.waiting ?? (isRecord(record.output) ? record.output.waiting : undefined));
    return asked === undefined ? undefined : shorten(asked);
  }
  if (record.kind === "decision") {
    const route = routedTo(graph, record.nodeId, matched);
    if (route !== undefined) return shorten(route);
  }
  if (record.kind === "approval" && isRecord(record.output) && typeof record.output.approved === "boolean") {
    // What the person decided, in words.
    return shorten(decidedLine(record.output.approved, record.output.reason));
  }
  if (record.kind === "wait" && isRecord(record.output) && "value" in record.output) {
    // The answer the person gave.
    const answer = answeredFields(record.output.value) ?? valueLine(record.output.value);
    return answer === undefined ? undefined : shorten(answer);
  }
  if (record.kind === "input") {
    // Every field of an input of several, as Chat's turn says it (`question slow please · priority high`), never its first.
    const given = record.output ?? record.input;
    const fields = typeof given === "string" ? parsedObject(given) : isRecord(given) ? given : undefined;
    const asked = fields === undefined ? valueLine(given) : oneLine(inputSummary(fields).text) || undefined;
    return asked === undefined ? undefined : shorten(asked);
  }
  if (record.kind === "tool") {
    const result = record.toolResult;
    const said = resultLine(result?.content ?? record.output);
    const mark = result?.ok === false ? "✕" : "✓";
    return said === undefined ? undefined : shorten(`${mark} ${said}`);
  }
  const said = valueLine(record.output);
  return said === undefined ? undefined : shorten(said);
}

/**
 * A failed step's error as the failure card says it (failure-cause.ts: a provider's refusal of the model's credentials is
 * one sentence, never its raw response; `model` is the one the step's node declares): `short` is its first line (cut to
 * 96 characters), shown under the card and never only in a tooltip; `full` is the whole error, every line of it, which
 * is the card's title and what Show all opens. A step a cancel or omega dev's stop cut off shows none (card-look.ts).
 */
export function errorLine(record: StepRecord | undefined, model?: string): PreviewText | undefined {
  if (record?.status !== "failed" || record.error === undefined) return undefined;
  const shown = failureDisplayText(record.error, failureCause(record.error, record.kind, model));
  const first = shown.split("\n").map((line) => line.trim()).find((line) => line !== "");
  return first === undefined ? undefined : { full: shown.trim(), short: shorten(first, 96).short };
}

/** A value a fork's edit changed (fork/StateChanged.ts): "<step id>.<field>" for a step's output, else a shared channel. */
export interface EditChange { readonly key: string; readonly value: unknown }
/** One field an edit set, by its path under the changed key's last name (`content.name`), with its new value. */
export type EditedField = readonly [path: string, value: unknown];

const plainRecord = (value: unknown): value is Record<string, unknown> => (value as object | null | undefined)?.constructor === Object;

/** Each field `after` sets that `before` does not hold, by its path under `path`, with its new value; a list counts whole. */
function leaves(path: string, before: unknown, after: unknown): EditedField[] {
  return plainRecord(before) && plainRecord(after)
    ? Object.keys({ ...before, ...after }).flatMap((key) => leaves(`${path}.${key}`, before[key], after[key]))
    : JSON.stringify(before) === JSON.stringify(after) ? [] : [[path, after]];
}

/**
 * The fields an edit's change set, each by its path from the changed key's last name with its new value: `before` is the
 * state of the saved point the fork started from (each step's output under `nodes`, the shared channels under `state`).
 */
export function changedFields(change: EditChange, before: unknown, editedNodeIds: readonly string[]): EditedField[] {
  const step = editedNodeIds.find((id) => change.key.startsWith(`${id}.`));
  const saved = isRecord(before) ? before : {};
  const old = step === undefined ? (isRecord(saved.state) ? saved.state[change.key] : undefined)
    : isRecord(saved.nodes) && isRecord(saved.nodes[step]) ? saved.nodes[step][change.key.slice(step.length + 1)] : undefined;
  // A field the edit removed (no new value) comes after the ones it set, so a line that shows one field shows a set one.
  const fields = leaves(change.key.slice(change.key.lastIndexOf(".") + 1), old, change.value);
  return [...fields.filter((field) => field[1] !== undefined), ...fields.filter((field) => field[1] === undefined)];
}

/**
 * The changed fields a step's output shows: none unless its output holds the changed key's last name with the new value,
 * and only the fields the edit set (a removed field is not something the output returned).
 */
export function shownEdit(output: unknown, change: EditChange, before: unknown, editedNodeIds: readonly string[]): EditedField[] {
  const record = typeof output === "string" ? parsedObject(output) : isRecord(output) ? output : undefined;
  const name = change.key.slice(change.key.lastIndexOf(".") + 1);
  return change.value === undefined || record === undefined || !Object.hasOwn(record, name) || JSON.stringify(record[name]) !== JSON.stringify(change.value)
    ? [] : changedFields(change, before, editedNodeIds).filter((field) => field[1] !== undefined);
}

/** An edited field's new value in words (`quoted`: a string as JSON), a secret-named or credential-shaped one "hidden", a removed one "removed". */
export function editedValue([path, value]: EditedField, quoted = false): string {
  if (value === undefined) return "removed";
  return secretValue(path, value) ? "hidden" : typeof value === "string" && !quoted ? value : valueText(value);
}

/** Line 2 of a step that shows an edit's fields: `name: "echo_env_EDITED"`, each field in the title. */
export function editedPreview(fields: readonly EditedField[]): PreviewText | undefined {
  if (fields.length === 0) return undefined;
  const line = (field: EditedField) => `${field[0]}: ${editedValue(field, true)}`;
  return { ...shorten(line(fields[0]!)), full: fields.map(line).join(" · "), editLabel: `${fields[0]![0]}: ` };
}
