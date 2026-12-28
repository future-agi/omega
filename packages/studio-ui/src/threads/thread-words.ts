// How conversations read in the list (UX spec §4.9, §8.2): one concern, pure. A conversation is named "Conversation N"
// when it is made here, and shown as "Conversation" and a short mark when it carries no name of its own; its status (shown-thread.ts) is the word
// of the run that decides it, in the one status vocabulary; the filters are the server's status filter, held to what
// each thread shows now, a state key = value filter and a shown state field (the server's `values` and `extract`), and a
// recency window over the list it returned.

import type { StudioRunListQuery, StudioThread, StudioThreadStatus } from "@omega/studio-protocol/client";
import { conversationTitle } from "../home/conversation-title.js";
import { relativeTime } from "../home/home-model.js";
import { metadataQuery } from "./thread-metadata.js";
import { waitingWords } from "../run/reader-words.js";

export function threadName(thread: Pick<StudioThread, "id" | "name">): string {
  return thread.name === thread.id ? `Chat ${thread.id.replace(/^thread_/, "").slice(0, 6)}` : thread.name;
}

/** What a conversation with no name of its own is called while its first message is unread, or when it has none. */
export const NEW_CONVERSATION = "New conversation";

/**
 * The title the conversations list shows: a name of its own (or "Conversation N") as given; a conversation the server
 * names by its id, by its first message's words (`firstInput`, home/first-inputs.ts: undefined unread, null none), as
 * Home and the header title it, else "New conversation". Never a fragment of the id.
 */
export function threadTitle(thread: Pick<StudioThread, "id" | "name">, firstInput: string | null | undefined): string {
  if (thread.name !== thread.id) return threadName(thread);
  return conversationTitle(thread, firstInput ?? undefined) ?? NEW_CONVERSATION;
}

/** The run whose input titles a conversation the server names by its id (its first run), else undefined. */
export function threadTitleRun(thread: Pick<StudioThread, "id" | "name" | "runs">): string | undefined {
  return thread.name === thread.id ? thread.runs[0]?.id : undefined;
}

/** Past this many characters a name keeps its start and its tail ("Where is my order A-1042" ends in what tells it apart). */
export const THREAD_LABEL_LIMIT = 44;

/** A name cut to fit two lines: its start and its tail around an ellipsis, never only the start. */
export function cutThreadName(name: string): string {
  const text = name.replace(/\s+/g, " ").trim();
  return text.length <= THREAD_LABEL_LIMIT ? text : `${text.slice(0, 26).trimEnd()}… ${text.slice(-16).trimStart()}`;
}

export interface ThreadLabel {
  /** What the row reads: the name (cut to its start and tail when long), with the time added when two would read the same. */
  readonly label: string;
  /** How long ago it last changed ("4 min ago"), empty when the time is not known. */
  readonly when: string;
}

/**
 * The labels of a list of conversations: each one's name cut to start and tail, and, where two read the same, the time
 * each last changed (and, past that, a short mark of its id) so they are never twins on the screen. `titles` (threadTitle,
 * by thread id) names the ones it holds; the rest go by threadName.
 */
export function threadLabels(threads: readonly Pick<StudioThread, "id" | "name" | "updatedAt">[], now: number = Date.now(),
  titles?: ReadonlyMap<string, string>): Map<string, ThreadLabel> {
  const base = threads.map((thread) => ({ thread, text: cutThreadName(titles?.get(thread.id) ?? threadName(thread)) }));
  const counts = new Map<string, number>();
  for (const { text } of base) counts.set(text, (counts.get(text) ?? 0) + 1);
  // The time of day it last changed, to the second (twins started a moment apart); with the date when it was not today.
  const clock = (iso: string) => {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return "";
    const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    return new Date(at).toDateString() === new Date(now).toDateString() ? time : `${new Date(at).toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
  };
  const timed = base.map(({ thread, text }) => ({ thread, text: (counts.get(text) ?? 0) > 1 && clock(thread.updatedAt) !== "" ? `${text} · ${clock(thread.updatedAt)}` : text }));
  const again = new Map<string, number>();
  for (const { text } of timed) again.set(text, (again.get(text) ?? 0) + 1);
  const out = new Map<string, ThreadLabel>();
  const used = new Map<string, number>();
  for (const { thread, text } of timed) {
    const marked = (again.get(text) ?? 0) > 1 ? `${text} · #${thread.id.replace(/^thread_/, "").slice(-4)}` : text;
    // Past that, a count: no two conversations of a list are ever one label.
    let taken = used.get(marked) ?? 0;
    let label = marked;
    do { taken += 1; label = taken > 1 ? `${marked} (${taken})` : marked; } while (used.has(label));
    used.set(marked, taken);
    used.set(label, 1);
    out.set(thread.id, { label, when: Number.isFinite(Date.parse(thread.updatedAt)) ? relativeTime(thread.updatedAt, now) : "" });
  }
  return out;
}

export const STATUS_FILTERS: ReadonlyArray<{ readonly value: StudioThreadStatus | ""; readonly label: string }> = [
  { value: "", label: "Any status" },
  { value: "busy", label: "Running" },
  { value: "waiting", get label() { return waitingWords(); } },
  { value: "paused", label: "Paused" },
  { value: "interrupted", label: "Interrupted" },
  { value: "error", label: "Failed" },
  { value: "idle", label: "Idle" }
];

export type Recency = "any" | "hour" | "day" | "week";
export const RECENCY_FILTERS: ReadonlyArray<{ readonly value: Recency; readonly label: string; readonly ms: number }> = [
  { value: "any", label: "Any time", ms: Number.POSITIVE_INFINITY },
  { value: "hour", label: "Last hour", ms: 60 * 60 * 1000 },
  { value: "day", label: "Last 24 hours", ms: 24 * 60 * 60 * 1000 },
  { value: "week", label: "Last 7 days", ms: 7 * 24 * 60 * 60 * 1000 }
];

/** Threads changed within the window, newest first as the server sorted them. */
export function withinRecency<T extends Pick<StudioThread, "updatedAt">>(threads: readonly T[], recency: Recency, now: number): T[] {
  const window = RECENCY_FILTERS.find((item) => item.value === recency)?.ms ?? Number.POSITIVE_INFINITY;
  return threads.filter((thread) => now - Date.parse(thread.updatedAt) <= window);
}

export type EntryScope = "entry" | "all";

export interface ThreadFilters {
  readonly search: string;
  readonly status: StudioThreadStatus | "";
  readonly scope: EntryScope;
  readonly recency: Recency;
  /** One metadata key = value pair; without a key nothing is filtered. */
  readonly metadataKey: string;
  readonly metadataValue: string;
  /** One state key = value pair, matched against each conversation's current state; without a key nothing is filtered. */
  readonly stateKey: string;
  readonly stateValue: string;
  /** A state field (dot path) shown under each conversation: a display choice, not a filter. */
  readonly shownField: string;
  /** Turns that have this feedback key (and, when given, this value as text); without a key nothing is filtered. */
  readonly feedbackKey: string;
  readonly feedbackValue: string;
}

export const NO_FILTERS: ThreadFilters = { search: "", status: "", scope: "entry", recency: "any", metadataKey: "", metadataValue: "", stateKey: "", stateValue: "", shownField: "", feedbackKey: "", feedbackValue: "" };

export function filtersActive(filters: ThreadFilters): boolean {
  return filters.search.trim() !== "" || filters.status !== "" || filters.scope !== "entry" || filters.recency !== "any" || filters.metadataKey.trim() !== ""
    || filters.stateKey.trim() !== "" || filters.feedbackKey.trim() !== "";
}

/** A path the server accepts for `extract`: 1-256 characters, at most 32 dot-separated parts, none empty. */
export function validShownField(path: string): boolean {
  const text = path.trim();
  if (text === "" || text.length > 256) return false;
  const parts = text.split(".");
  return parts.length <= 32 && parts.every((part) => part !== "");
}

/** The server's `values` query for a state key = value pair: a dot path (`state.title`) reaches a value inside another. */
function stateQuery(key: string, value: string): string | undefined {
  const [first, ...rest] = validShownField(key) ? key.trim().split(".") : [key];
  const query = metadataQuery(first!, value);
  if (query === undefined || rest.length === 0) return query;
  const matched = Object.values(JSON.parse(query) as Record<string, unknown>)[0];
  return JSON.stringify({ [first!]: rest.reduceRight<unknown>((inner, part) => ({ [part]: inner }), matched) });
}

/** The thread list query the server answers (`GET /studio/v1/threads`). */
export function threadQuery(entryId: string, filters: ThreadFilters, limit = 100, offset = 0): Record<string, string> {
  const metadata = metadataQuery(filters.metadataKey, filters.metadataValue);
  const values = stateQuery(filters.stateKey, filters.stateValue);
  return {
    ...(filters.scope === "entry" ? { entry: entryId } : {}),
    ...(filters.status === "" ? {} : { status: filters.status }),
    ...(filters.search.trim() === "" ? {} : { search: filters.search.trim() }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(values === undefined ? {} : { values }),
    ...(validShownField(filters.shownField) ? { extract: JSON.stringify({ shown: filters.shownField.trim() }) } : {}),
    sort: "updatedAt", order: "desc", limit: String(limit), offset: String(offset)
  };
}

/** The run list query (`GET /studio/v1/runs`) for the feedback filter, or undefined when no feedback key is given. */
export function feedbackRunQuery(filters: ThreadFilters, limit = 100, offset = 0): StudioRunListQuery | undefined {
  const key = filters.feedbackKey.trim(), value = filters.feedbackValue.trim();
  if (key === "") return undefined;
  return { feedbackKey: key, ...(value === "" ? {} : { feedbackValue: value }), limit, offset };
}

/** An empty result names what is in use: the search, the filters (as their chips say them), or both. */
export function noMatchWords(filters: ThreadFilters): string {
  const search = filters.search.trim();
  const used = filterChips(filters).map((chip) => chip.label).join("; ");
  if (search !== "" && used !== "") return `No chats match “${search}” with the filters in use: ${used}.`;
  if (search !== "") return `No chats match “${search}”.`;
  return used !== "" ? `No chats match the filters in use: ${used}.` : "No chats match these filters.";
}

export interface FilterChip {
  readonly id: string;
  /** What the chip says ("Status: Running"). */
  readonly label: string;
  /** The filters with this one taken off. */
  readonly remove: (filters: ThreadFilters) => ThreadFilters;
}

/** The filters in use, one chip each (the search has its own field), each with the way to take it off. */
export function filterChips(filters: ThreadFilters): FilterChip[] {
  const chips: FilterChip[] = [];
  if (filters.status !== "") {
    chips.push({ id: "status", label: `Status: ${STATUS_FILTERS.find((item) => item.value === filters.status)?.label ?? filters.status}`, remove: (now) => ({ ...now, status: "" }) });
  }
  if (filters.scope !== "entry") chips.push({ id: "scope", label: "All agents", remove: (now) => ({ ...now, scope: "entry" }) });
  if (filters.recency !== "any") {
    chips.push({ id: "recency", label: `Changed: ${RECENCY_FILTERS.find((item) => item.value === filters.recency)?.label ?? filters.recency}`, remove: (now) => ({ ...now, recency: "any" }) });
  }
  const pair = (key: string, value: string) => (value.trim() === "" ? key.trim() : `${key.trim()} = ${value.trim()}`);
  if (filters.metadataKey.trim() !== "") chips.push({ id: "metadata", label: `Metadata: ${pair(filters.metadataKey, filters.metadataValue)}`, remove: (now) => ({ ...now, metadataKey: "", metadataValue: "" }) });
  if (filters.stateKey.trim() !== "") chips.push({ id: "state", label: `State: ${pair(filters.stateKey, filters.stateValue)}`, remove: (now) => ({ ...now, stateKey: "", stateValue: "" }) });
  if (filters.feedbackKey.trim() !== "") chips.push({ id: "feedback", label: `Feedback: ${pair(filters.feedbackKey, filters.feedbackValue)}`, remove: (now) => ({ ...now, feedbackKey: "", feedbackValue: "" }) });
  return chips;
}
