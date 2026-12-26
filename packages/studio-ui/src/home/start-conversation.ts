// A first message from Home (STUDIO-10X §6.2, §7 minute 0:15): one concern. A new conversation on the agent, named by
// what was asked, whole (up to the server's 200 characters), so Recent and the rail say it instead of "Thread N" and a
// view that shows it cut keeps every word one hover away (calm rule 15); and its first run started in the background so
// the workspace follows it live. Nothing is sent before Enter or a chip click.

import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import type { JsonValue } from "@omega/studio-protocol";
import { NotSentError } from "../connection/connection.js"; import { deploymentRefusal } from "../deployment/stop-words.js";
import { rememberCreatedThread } from "../threads/created-threads.js";
import { flatWords, THREAD_NAME_LIMIT, titleOf } from "./title-words.js";

export interface StartedConversation {
  readonly threadId: string;
  readonly runId: string;
}

/** One first-send intent, retained by Home until both writes are confirmed. */
export interface ConversationIntent {
  readonly threadKey: string;
  readonly runKey: string;
  /** Bound on the first attempt, before any await. Never move a retained request to a replacement client. */
  api?: StudioClient;
  firstAttemptAt?: number;
  firstAttemptTick?: number;
  retryDeadline?: number;
  request?: string;
  threadId?: string;
  started?: StartedConversation;
  /** Once a response is uncertain, a later refusal cannot prove that the earlier write was rejected. */
  uncertain?: boolean;
  /** The real model that this agent was switched to (null for none), read once: a repeated send is the same request. */
  model?: string | null;
}

/**
 * Only explicit refusals: client-request refusals and a stopped deployment's 503 `deployment_stopped` (refused before
 * admission, so nothing ran); not timeouts, conflicts, other server errors or unreadable responses.
 */
export function isSendRejection(error: unknown): boolean {
  if (error instanceof NotSentError) return !error.sent;
  return error instanceof StudioClientError && ([400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error.status) || deploymentRefusal(error) !== undefined);
}

export function createConversationIntent(): ConversationIntent {
  return { threadKey: crypto.randomUUID(), runKey: crypto.randomUUID() };
}

// Mirrors studio/src/threads/idempotency.ts; home-recovery.test.ts and studio's idempotency-retention.test.ts pin both at 24 h.
// The deadline starts BEFORE the first request (not its response) and is never extended by a retry.
// This is a client dispatch cutoff, not a promise about network delivery or a server-side replay-only operation.
const SEND_RETENTION_MS = 24 * 60 * 60 * 1000;
export const SEND_REVIEW = "Review the original conversation before sending again. Its delivery is not confirmed.";
export const SEND_CHANGED = "This send could not continue here. Review it in its original project before trying again.";

/** A backwards wall clock also fails closed; monotonic time catches wall-clock changes while this page is open. */
export function sendNeedsReview(intent: ConversationIntent): boolean {
  return intent.retryDeadline !== undefined && (Date.now() >= intent.retryDeadline || Date.now() < intent.firstAttemptAt!
    || performance.now() - intent.firstAttemptTick! >= SEND_RETENTION_MS);
}

export async function startConversation(api: StudioClient, entryId: string, input: JsonValue, asked: string | undefined, fallbackName: string,
  intent: ConversationIntent = createConversationIntent(), isCurrent: () => boolean = () => true): Promise<StartedConversation> {
  const current = () => {
    if (!isCurrent() || (intent.api !== undefined && intent.api !== api)) throw new Error(SEND_CHANGED);
  };
  current();
  intent.api = api;
  const name = asked === undefined || asked.trim() === "" ? fallbackName : conversationName(asked);
  const request = JSON.stringify({ entryId, name, input });
  if (intent.request !== undefined && intent.request !== request) throw new Error("Review the original send before starting another.");
  intent.request = request;
  if (intent.started !== undefined) return intent.started;
  if (intent.firstAttemptAt === undefined) {
    intent.firstAttemptAt = Date.now();
    intent.firstAttemptTick = performance.now();
    intent.retryDeadline = intent.firstAttemptAt + SEND_RETENTION_MS;
  }
  const beforeWrite = () => { current(); if (sendNeedsReview(intent)) throw new Error(SEND_REVIEW); };
  try {
    if (intent.threadId === undefined) {
      beforeWrite();
      const thread = await api.createThread({ entryId, name }, intent.threadKey);
      intent.threadId = thread.id; // Keep the original receipt even if identity changed while awaiting it.
      current();
      rememberCreatedThread(thread);
    }
    beforeWrite();
    const run = await api.runOnThread(intent.threadId, { input: input as never, ...(typeof intent.model === "string" ? { model: intent.model } : {}) }, { background: true, idempotencyKey: intent.runKey });
    intent.started = { threadId: intent.threadId, runId: run.id };
    current(); // An old success must not navigate a replacement project.
    return intent.started;
  } catch (error) {
    if (!isSendRejection(error)) intent.uncertain = true;
    throw error;
  }
}

/** What a conversation started from Home is named: what was asked, on one line, whole up to the server's limit. */
export function conversationName(asked: string): string {
  const flat = flatWords(asked);
  return flat.length <= THREAD_NAME_LIMIT ? flat : titleOf(flat, THREAD_NAME_LIMIT);
}
