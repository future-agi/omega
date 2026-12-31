// What Home lists (STUDIO-10X §6.2): one concern, pure. Agents that can run, in manifest order; Needs attention for
// any that did not load or cannot run here, with the server's own words and fix; the newest conversations; and what
// waits for a person. Every word is derived from a record the server sent: no id is shown (calm rule 9).

import type { StudioChangeRun, StudioEntry, StudioInterrupt, StudioRunStatus, StudioThread } from "@omega/studio-protocol/client";
import { runStatusLook, type StatusLook } from "../run/status.js";
import { threadCounts } from "../threads/rail-turns.js";
import { plural } from "../util/shared-guards.js";
export { plural };

export { titleOf } from "./title-words.js";

export type EntryDisplayMetadata = Readonly<Pick<StudioEntry, "framework" | "state" | "requiredEnv" | "optionalEnv" | "interrupts" | "streams" | "runtime">>;

export interface AttentionItem {
  readonly entryId: string;
  readonly label: string;
  /** What is wrong, in the server's words (first line). */
  readonly problem: string;
  /** The one step that fixes it, when the server names one. */
  readonly fix: string | undefined;
  readonly metadata?: EntryDisplayMetadata;
}

export interface HomeLists {
  readonly agents: readonly StudioEntry[];
  readonly attention: readonly AttentionItem[];
}

/**
 * An agent entry with no app beside it: it chats once its module exports one. The advice names the function form: an app that is a
 * plain object passes no question on, so a tool that needs a yes would be refused unasked (calls/CouldNotAsk.tsx).
 */
export const AGENTS_NOT_RUN_HERE = "Studio can show this agent but has nothing to chat with it on.";
export const AGENT_FIX = "Export app beside it: a function that passes what Studio gives it on to createOmega, so that Studio can ask you about its tools.";
/** A workflow or team with no app to run it on (its module exports no `app`). */
export const NO_APP_HERE = "Studio can show it but has nothing to run it on.";
export const NO_APP_FIX = "Export app from its module: a function that passes what Studio gives it on to createOmega, so that Studio can ask you about its tools.";

/** Agents with an ask box or Run (ready and runnable), and the rest under Needs attention. */
export function homeLists(entries: readonly StudioEntry[]): HomeLists {
  const agents: StudioEntry[] = [];
  const attention: AttentionItem[] = [];
  for (const entry of entries) {
    const { framework, state, requiredEnv, optionalEnv, interrupts, streams, runtime } = entry;
    const metadata = framework !== undefined || state !== undefined || requiredEnv !== undefined || optionalEnv !== undefined
      || interrupts !== undefined || streams !== undefined || runtime !== undefined ? {
      metadata: {
        ...(framework !== undefined ? { framework } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(requiredEnv !== undefined ? { requiredEnv } : {}),
        ...(optionalEnv !== undefined ? { optionalEnv } : {}),
        ...(interrupts !== undefined ? { interrupts } : {}),
        ...(streams !== undefined ? { streams } : {}),
        ...(runtime !== undefined ? { runtime } : {})
      }
    } : {};
    if (entry.loadError !== null) {
      attention.push({ ...metadata, entryId: entry.id, label: entry.label, problem: firstLine(entry.loadError.message), fix: entry.loadError.hint ?? undefined });
    } else if (!entry.runnable) {
      const agent = entry.kind === "agent";
      attention.push({ ...metadata, entryId: entry.id, label: entry.label, problem: agent ? AGENTS_NOT_RUN_HERE : NO_APP_HERE, fix: agent ? AGENT_FIX : NO_APP_FIX });
    } else agents.push(entry);
  }
  return { agents, attention };
}

export interface LastRun { readonly at: string; readonly status: StudioRunStatus }

/** Each agent's newest run (any thread, or none), from the project change stream. */
export function lastRuns(runs: Readonly<Record<string, StudioChangeRun>>): ReadonlyMap<string, LastRun> {
  const newest = new Map<string, LastRun>();
  for (const run of Object.values(runs)) {
    if (run.entryId === null) continue;
    const held = newest.get(run.entryId);
    if (held === undefined || Date.parse(run.updatedAt) > Date.parse(held.at)) newest.set(run.entryId, { at: run.updatedAt, status: run.status });
  }
  return newest;
}

export interface RecentRow {
  readonly threadId: string;
  readonly entryId: string;
  readonly agent: string;
  /** The conversation as conversation-title.ts names it: its own name, else its first input (its first run's). */
  readonly thread: Pick<StudioThread, "id" | "name" | "runs">;
  readonly look: StatusLook | undefined;
  readonly at: string;
  readonly turns: number;
  /** The runs of the turns that were branched (0 when none were): a branch is not a turn. */
  readonly branches?: number;
}

export const RECENT_LIMIT = 5;

/** The newest conversations that have run at least once, newest first. */
export function recentRows(threads: Readonly<Record<string, StudioThread>>, entries: readonly StudioEntry[], limit = RECENT_LIMIT): RecentRow[] {
  const labels = new Map(entries.map((entry) => [entry.id, entry.label]));
  return Object.values(threads)
    .filter((thread) => thread.entryId !== null && thread.runCount > 0)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, limit)
    .map((thread) => ({
      threadId: thread.id,
      entryId: thread.entryId!,
      agent: labels.get(thread.entryId!) ?? thread.entryId!,
      thread,
      look: threadLook(thread),
      at: thread.updatedAt,
      ...turnCounts(thread)
    }));
}

/** How many turns and branches the conversation has; the server's run count when the list carries no runs. */
function turnCounts(thread: StudioThread): { readonly turns: number; readonly branches: number } {
  const runs = Object.hasOwn(thread, "runs") ? thread.runs : [];
  return runs.length === 0 || runs.length < thread.runCount ? { turns: thread.runCount, branches: 0 } : threadCounts(runs);
}

/** A conversation's status as every view words it: from its derived status, else from its newest run. */
export function threadLook(thread: Pick<StudioThread, "status" | "lastRunStatus">): StatusLook | undefined {
  switch (thread.status) {
    case "busy": return runStatusLook("running");
    case "waiting": return runStatusLook("waiting");
    case "paused": return runStatusLook("paused");
    case "interrupted": return runStatusLook("interrupted");
    case "error": return runStatusLook("failed");
    case "idle": return thread.lastRunStatus === null ? undefined : runStatusLook(thread.lastRunStatus);
  }
}

const KIND_WORDS = { approval: "needs your approval", wait: "needs an answer", breakpoint: "is paused", tool: "wants to run" } as const;

/**
 * What a waiting decision asks, in words: "Review gate needs your approval", "Support tools wants to run write_file". Who opened a
 * shared link (`shared`) looks on, so there it "needs an approval".
 */
export function waitingWhat(item: StudioInterrupt, agent: string, shared = false): string {
  if (item.kind === "tool" && item.tool !== undefined && item.tool !== null) return `${agent} wants to run ${item.tool.toolName}`;
  return `${agent} ${shared && item.kind === "approval" ? "needs an approval" : KIND_WORDS[item.kind]}`;
}

const WITHDRAWN_WORDS = { approval: "had asked for your approval", wait: "had asked for an answer", breakpoint: "was paused", tool: "had asked to use a tool" } as const;

/** What a question that was withdrawn had asked: "Support tools had asked to run write_file". */
export function withdrawnWhat(item: StudioInterrupt, agent: string): string {
  if (item.kind === "tool" && item.tool !== undefined && item.tool !== null) return `${agent} had asked to run ${item.tool.toolName}`;
  return `${agent} ${WITHDRAWN_WORDS[item.kind]}`;
}

/** "just now", "4 min ago", "2 h ago", "3 days ago". */
export function relativeTime(at: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 45) return "just now";
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}



/** The error's first line, without the server's `Entry "id":` prefix: the agent's name is beside it, in words. */
const firstLine = (text: string) => text.split("\n")[0]!.replace(/^Entry "[^"]*"(?::\s*|\s+)/, "").trim();
