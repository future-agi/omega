// A run started in Graph, as the chat reads it: one concern, pure. A run whose input is one message is a chat turn and
// shows as one; a run started with anything else is no message, so the transcript shows it as one compact row at its
// place in thread order, with a plain summary of what it was started with. The summary shows each field with a short
// value (a long one cut, a list or an object said in words), never an id or JSON.

import type { StudioChatMessage, StudioRunStarter, StudioRunView } from "@omega/studio-protocol/client";
import { waitingWords } from "../run/reader-words.js";

/** A Graph run that is no chat message: when it was made, and what it was started with in words. */
export interface GraphRun {
  readonly id: string;
  readonly createdAt: string;
  readonly summary: string;
  /** What came of it, in words: its output, the step it stopped at, or that it still runs. */
  readonly result: string;
  /** Who started it, from the run list's stamp; absent for a run with no stamp. */
  readonly startedBy?: StudioRunStarter;
}

/** One place in the transcript: a message (with its index among the messages) or a Graph run. */
export type ChatItem =
  | { readonly kind: "message"; readonly message: StudioChatMessage; readonly index: number }
  | { readonly kind: "graph"; readonly run: GraphRun };

const SHOWN_FIELDS = 3;
const SHOWN_TEXT = 60;
const SHOWN_VALUE = 24;

/** Chat's own turn (it names its turn), one message started outside Chat, or anything else. */
export function inputKind(input: unknown): "chat" | "message" | "other" {
  if (typeof input === "string") return input.trim() === "" ? "other" : "message";
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "other";
  const record = input as Record<string, unknown>;
  const chat = record.chat;
  if (typeof chat === "object" && chat !== null && typeof (chat as Record<string, unknown>).turn === "string" && typeof record.message === "string") return "chat";
  const keys = Object.keys(record);
  return keys.length === 1 && keys[0] === "message" && typeof record.message === "string" && record.message.trim() !== "" ? "message" : "other";
}

/** One field's value, short: text cut with an ellipsis, a number or flag as is, a list or object in words. */
function shortValue(value: unknown): string {
  if (typeof value === "string") return value.length > SHOWN_VALUE ? `${value.slice(0, SHOWN_VALUE - 1)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  return "{…}";
}

/** What an input is, in plain words: its fields with their short values, or what kind of thing it is. */
export function inputSummary(input: unknown): string {
  if (input === undefined || input === null) return "no input";
  if (typeof input === "string") return input.length > SHOWN_TEXT ? `“${input.slice(0, SHOWN_TEXT - 1)}…”` : `“${input}”`;
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  if (Array.isArray(input)) return `a list of ${input.length} ${input.length === 1 ? "item" : "items"}`;
  if (typeof input !== "object") return "no input";
  const entries = Object.entries(input);
  if (entries.length === 0) return "no fields";
  const shown = entries.slice(0, SHOWN_FIELDS).map(([key, value]) => `${key} ${shortValue(value)}`);
  const more = entries.length - SHOWN_FIELDS;
  return more > 0 ? `${shown.join(" · ")} · ${more} more` : shown.join(" · ");
}

const SHOWN_RESULT = 200;

/** A step id as words: "charge_card" reads "Charge card". */
function stepWords(nodeId: unknown): string {
  if (typeof nodeId !== "string") return "a step";
  const text = nodeId.replace(/[_-]+/g, " ").trim();
  return text === "" ? nodeId : text.charAt(0).toUpperCase() + text.slice(1);
}

/** Whether a run is over (its result will not change until it is started again), so it is read once. A paused or waiting run goes on when answered. */
export function runOver(status: string): boolean {
  return status !== "running" && status !== "queued" && status !== "waiting" && status !== "paused";
}

/**
 * What a run came to, in plain words: the output of a finished one (text as text, fields with short values), or the step a
 * failed, waiting, paused or stopped one stopped at; never an id or JSON.
 */
export function runResult(view: Pick<StudioRunView, "status" | "output" | "steps">): string {
  const { status, output } = view;
  // The input step is the run's start, not a step it stopped at.
  const steps = (view.steps as ReadonlyArray<{ readonly nodeId: string; readonly kind?: string; readonly status: string }>).filter((step) => step.kind !== "input");
  if (status === "running") return "Still running";
  if (status === "queued") return "Waiting for its turn to start";
  if (status === "succeeded") {
    if (output === undefined || output === null || (typeof output === "string" && output.trim() === "")) return "Finished with no output";
    if (typeof output === "string") return `Result: “${output.length > SHOWN_RESULT ? `${output.slice(0, SHOWN_RESULT - 1)}…` : output}”`;
    return `Result: ${inputSummary(output)}`;
  }
  const at = (wanted: string) => steps.filter((step) => step.status === wanted).at(-1);
  if (status === "failed") { const step = at("failed") ?? steps.at(-1); return step === undefined ? "Failed before its first step" : `Failed at ${stepWords(step.nodeId)}`; }
  if (status === "waiting") { const step = at("waiting") ?? steps.at(-1); return step === undefined ? waitingWords() : `${waitingWords()} at ${stepWords(step.nodeId)}`; }
  const last = steps.at(-1);
  if (last === undefined) return "Stopped before its first step";
  return status === "paused" ? `Paused after ${stepWords(last.nodeId)}` : `Stopped after ${stepWords(last.nodeId)}`;
}

const timeOf = (iso: string | undefined): number => {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
};

/**
 * The transcript's places in thread order. A Graph run goes before the first turn whose reply was made after it, so the
 * conversation reads in the order things happened; one made after every reply goes last. A reply not timed yet (still
 * being written) counts as the latest.
 */
export function chatItems(messages: readonly StudioChatMessage[], runTimes: ReadonlyMap<string, string>, graphRuns: readonly GraphRun[]): ChatItem[] {
  const pending = [...graphRuns].sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt));
  const items: ChatItem[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user") {
      const reply = messages[index + 1];
      const at = reply?.role === "agent" ? timeOf(runTimes.get(reply.runId)) : Number.POSITIVE_INFINITY;
      while (pending.length > 0 && timeOf(pending[0]!.createdAt) < at) items.push({ kind: "graph", run: pending.shift()! });
    }
    items.push({ kind: "message", message, index });
  });
  for (const run of pending) items.push({ kind: "graph", run });
  return items;
}
