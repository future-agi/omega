// What a LangGraph MessagesState entry's Chat view needs to take a message: whether the entry takes one, which run is
// answering (what Stop cancels), which run is paused (what refuses a send), and a refusal in plain words. The signal is the
// server's own (studio chat/send.ts isMessagesGraphEntry): bridge kind, framework "langgraph", and an input schema with an
// own `messages` array. Own fields only: both documents come from the bridge process.

import { StudioClientError, type StudioEntry, type StudioEntrySchemas, type StudioProjectState } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { own } from "../deployment/stop-words.js";
import { refusal } from "./useChat.js";

export const PAUSED_COPY = "Answer or continue the pause first, in the graph";

/** Whether a send to this entry's thread is accepted (the page shows the message box only then). */
export function takesSend(entry: StudioEntry | undefined, schemas: StudioEntrySchemas | undefined): boolean {
  if (entry === undefined || schemas === undefined) return false;
  if (own(entry, "kind") !== "bridge" || own(entry, "framework") !== "langgraph") return false;
  // The server refuses a send to an entry that cannot run here (it failed to load, or exports no app).
  if (own(entry, "runnable") !== true) return false;
  const properties = own(own(own(schemas, "input"), "schema"), "properties");
  const messages = own(properties, "messages");
  if (typeof messages !== "object" || messages === null || Array.isArray(messages)) return false;
  const type = own(messages, "type");
  return type === undefined || type === "array";
}

function newestRun(project: StudioProjectState, threadId: string): { readonly id: string; readonly status: string } | undefined {
  const id = own(own(project.threads, threadId), "lastRunId");
  if (typeof id !== "string") return undefined;
  const status = own(own(project.runs, id), "status");
  return typeof status === "string" ? { id, status } : undefined;
}

/** The thread's newest run while it executes or waits for a slot: the one Stop cancels. */
export function answeringRunOf(project: StudioProjectState, threadId: string): string | undefined {
  const run = newestRun(project, threadId);
  return run !== undefined && (run.status === "running" || run.status === "queued") ? run.id : undefined;
}

/** The thread's newest run while it waits at an interrupt or a breakpoint. */
export function pausedRunOf(project: StudioProjectState, threadId: string): string | undefined {
  const run = newestRun(project, threadId);
  return run !== undefined && (run.status === "waiting" || run.status === "paused") ? run.id : undefined;
}

/**
 * The paused run a refused send names: the server's pause refusal carries it (details.runId); its busy refusal does not.
 * Undefined for any other refusal. `known` (the page's own view of the thread) is the fallback when details are absent.
 */
export function pausedRunOfRefusal(error: unknown, known: string | undefined): string | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "thread_busy") return undefined;
  const runId = own(error.details, "runId");
  if (typeof runId === "string" && runId !== "") return runId;
  return own(error, "details") === undefined ? known : undefined;
}

/**
 * A refused send in words: the paused case says what to do; busy and stopped as Chat says them (useChat.ts refusal),
 * and a stopped deployment's refusal is noted, so the stopped notice shows.
 */
export function sendRefusal(error: unknown, paused: boolean): string {
  return paused && error instanceof StudioClientError && error.code === "thread_busy" ? PAUSED_COPY : refusal(error);
}

/** Where "Open the graph" goes: the paused run itself, in the graph, without a selection. */
export function pauseRoute(threadId: string, runId: string): GraphRoute {
  return { kind: "thread", threadId, runId, xray: 0 } as GraphRoute;
}
