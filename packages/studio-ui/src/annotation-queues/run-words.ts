// Plain words for a run in a list: a relative time, and the first line of a run's input.
import { channelRoleWords } from "../story/channel-role.js";

import { own } from "../util/shared-guards.js";
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const MAX_TITLE = 90;

/** "3 min ago", "2 hours ago", "yesterday"; older times become a short date. The exact time belongs in a title attribute. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "Unknown time";
  const diff = Math.max(0, now - then);
  if (diff < MINUTE) return "a few seconds ago";
  if (diff < HOUR) { const n = Math.floor(diff / MINUTE); return `${n} min ago`; }
  if (diff < DAY) { const n = Math.floor(diff / HOUR); return `${n} ${n === 1 ? "hour" : "hours"} ago`; }
  if (diff < 2 * DAY) return "yesterday";
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} days ago`;
  const date = new Date(then);
  const sameYear = date.getUTCFullYear() === new Date(now).getUTCFullYear();
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

const KEYS = ["message", "input", "question", "text", "prompt", "query", "content"] as const;

function lineOf(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.length <= MAX_TITLE) return line;
    // A code point above U+FFFF starting in the last slot would lose its second UTF-16 unit.
    const end = (line.codePointAt(MAX_TITLE - 1) ?? 0) > 0xffff ? MAX_TITLE - 1 : MAX_TITLE;
    return `${line.slice(0, end).trimEnd()}…`;
  }
  return undefined;
}

function textOf(input: unknown, depth: number): string | undefined {
  if (typeof input === "string") return lineOf(input);
  if (depth > 2 || typeof input !== "object" || input === null) return undefined;
  if (Array.isArray(input)) {
    for (let i = input.length - 1; i >= 0; i--) { const found = textOf(input[i], depth + 1); if (found !== undefined) return found; }
    return undefined;
  }
  const messages = own(input, "messages");
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message: unknown = messages[i];
      if (typeof message !== "object" || message === null) continue;
      const found = textOf(own(message, "content"), depth + 1);
      if (found !== undefined) return found;
    }
  }
  for (const key of KEYS) {
    const value = own(input, key);
    if (typeof value === "string") { const found = lineOf(value); if (found !== undefined) return found; }
  }
  for (const key of Object.keys(input)) {
    const value = own(input, key);
    if (typeof value === "string") { const found = lineOf(value); if (found !== undefined) return found; }
  }
  for (const key of KEYS) {
    const value = own(input, key);
    if (typeof value === "object" && value !== null) { const found = textOf(value, depth + 1); if (found !== undefined) return found; }
  }
  return undefined;
}

/** The first non-empty line of a run's input, shortened; undefined when it has no text. */
export function firstLine(input: unknown): string | undefined { return textOf(input, 0); }

/** Where a run came from, read with its title: the run it was forked, replayed or copied from, or null for an original. */
export type RunOrigin = { readonly relation: "fork" | "replay" | "copy"; readonly parentRunId: string } | null;
const origins = new Map<string, RunOrigin>();

export function originOf(view: unknown): RunOrigin {
  const lineage = typeof view === "object" && view !== null ? own(view, "lineage") : undefined;
  if (typeof lineage !== "object" || lineage === null) return null;
  const relation = own(lineage, "relation"), parentRunId = own(lineage, "parentRunId");
  return (relation === "fork" || relation === "replay" || relation === "copy") && typeof parentRunId === "string" ? { relation, parentRunId } : null;
}

/** A run's origin once its title was read; undefined until then. */
export function runOrigin(runId: string): RunOrigin | undefined { return origins.get(runId); }

/** Records a run's origin from its record, read for its title. */
export function noteOrigin(runId: string, view: unknown): void { origins.set(runId, originOf(view)); roles.set(runId, channelRoleWords(view)); }

const roles = new Map<string, string>();
/** What a channel run was (a Slack retry, one that dropped duplicates, a held one), once its record was read. */
export function runRole(runId: string): string { return roles.get(runId) ?? ""; }

/** The input of a run view: its "input" step, else the first step that has one. */
export function inputOf(view: unknown): unknown {
  if (typeof view !== "object" || view === null) return undefined;
  const steps = own(view, "steps");
  if (!Array.isArray(steps)) return undefined;
  let fallback: unknown;
  for (const step of steps as unknown[]) {
    if (typeof step !== "object" || step === null) continue;
    const input = own(step, "input");
    if (input === undefined) continue;
    if (own(step, "nodeId") === "input") return input;
    fallback ??= input;
  }
  return fallback;
}
