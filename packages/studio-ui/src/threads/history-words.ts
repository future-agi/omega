// Plain words for the thread history: turns, node names, times and why an edit is unavailable. Pure; reads own properties only.
import { isInternalField } from "./history-value.js";

/** A node id said as a person would: "fetch_data" reads "Fetch data". */
export function humanNode(id: string): string {
  const words = id.replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  return words === "" ? id : words.charAt(0).toUpperCase() + words.slice(1);
}

/** "3:36 PM", in the reader's time zone unless one is named. */
export function clockTime(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...(timeZone === undefined ? {} : { timeZone }) }).format(ms);
}

/** When a checkpoint was saved, in house style: "11:04 AM" today, "Nov 20, 10:00 AM" on another day. */
export function savedAtWords(ms: number, now: number): string {
  if (new Date(ms).toDateString() === new Date(now).toDateString()) return clockTime(ms);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);
}

/** The exact time with its date, for a tooltip. */
export function exactTime(ms: number): string {
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "medium" }).format(ms);
}

/** "5 min ago", "3 hours ago", "2 days ago"; "just now" under a minute or in the future. */
export function relativeTime(ms: number, now: number): string {
  const seconds = Math.floor((now - ms) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

export interface Where { readonly superstep: number; readonly phase: string | undefined; readonly completedNodeIds: readonly string[] | undefined }

/** Where a checkpoint sits, by the nodes that just ran (`name` says a node as the map labels it): "after Route", "at the start", "finished". */
export function checkpointWords(where: Where, name: (id: string) => string = humanNode): string {
  const done = (where.completedNodeIds ?? []).map(name).join(", ");
  if (where.phase === "finished") return "finished";
  if (where.phase === "waiting") return "waiting";
  if (where.phase === "failed") return done === "" ? "failed" : `failed after ${done}`;
  if (where.superstep < 0) return "at the start";
  return done === "" ? "saved" : `after ${done}`;
}

/** A state value in a few words: text in quotes (cut at 40 characters), counts for lists and objects, "empty" for null. */
export function shortValue(value: unknown): string {
  if (typeof value === "string") return value.length > 40 ? `"${value.slice(0, 37)}…"` : `"${value}"`;
  if (value === null || value === undefined) return "empty";
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  if (typeof value === "object") { const count = Object.keys(value).length; return `${count} ${count === 1 ? "field" : "fields"}`; }
  return String(value);
}

/**
 * What a saved point holds, in a line: its step ("After Route", "Waiting") and a short value of the key its step changed
 * against the run's previous saved point (else the latest key): "After Route · answer: "Yes"". Keys starting with an
 * underscore are the engine's own and are left out; the engine's `nodes` (each step's output) reads "3 steps' outputs". The time and turn are said apart, after it.
 */
export function savedPointTitle(input: { readonly where: Where; readonly state: unknown; readonly previous: unknown; readonly name?: (id: string) => string }): string {
  const words = checkpointWords(input.where, input.name);
  const step = words === "saved" ? "Saved" : words.charAt(0).toUpperCase() + words.slice(1);
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const state = object(input.state);
  if (state === undefined) return step;
  const keys = Object.keys(state).filter((key) => !key.startsWith("_") && !isInternalField(key));
  const before = object(input.previous);
  const changed = before === undefined ? undefined : keys.find((key) => JSON.stringify(state[key]) !== JSON.stringify(Object.hasOwn(before, key) ? before[key] : undefined));
  const key = changed ?? keys[keys.length - 1];
  if (key === undefined) return step;
  // The engine's record of each step's output reads as what it is, not as its field name.
  const steps = key === "nodes" ? object(state[key]) : undefined;
  if (steps !== undefined) { const count = Object.keys(steps).length; return `${step} · ${count === 1 ? "1 step's output" : `${count} steps' outputs`}`; }
  return `${step} · ${key}: ${shortValue(state[key])}`;
}

/**
 * The nodes a checkpoint's own step finished: its completed nodes less those the run's previous checkpoint had already
 * finished, so a row reads "after Route", not "after Input, Route". All of them when there is no previous checkpoint or
 * nothing new.
 */
export function newlyCompleted(completed: readonly string[] | undefined, previous: readonly string[] | undefined): readonly string[] | undefined {
  if (completed === undefined || previous === undefined) return completed;
  const before = new Set(previous);
  const fresh = completed.filter((id) => !before.has(id));
  return fresh.length > 0 ? fresh : completed;
}

/** Turn numbers, oldest first, for run ids listed newest first. */
export function turnNumbers(runIdsNewestFirst: readonly string[]): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  for (const id of [...runIdsNewestFirst].reverse()) if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
  return numbers;
}

/** One short reason an edit is unavailable on a checkpoint. A waiting checkpoint's reason follows the state of its run. */
export function editReason(input: {
  readonly threadBusy: boolean; readonly phase: string | undefined; readonly next: readonly string[] | undefined; readonly runStatus?: string | undefined;
}): string {
  if (input.threadBusy) return "this thread is still running";
  if (input.phase === "waiting") {
    if (input.runStatus === "running" || input.runStatus === "queued") return "this run is still going";
    if (input.runStatus === "paused" || input.runStatus === "waiting" || input.runStatus === "interrupted") return "this run is paused here, so continue it first";
    return "the run moved past this pause, so edit the step before it";
  }
  if (input.phase === "finished") return "the run ended here, so edit the step before it";
  if (input.phase !== "after_superstep") return "edits start from a finished step";
  if (input.next !== undefined && input.next.length === 0) return "nothing runs after this step, so there is nothing to edit";
  return "this page cannot write state right now";
}
