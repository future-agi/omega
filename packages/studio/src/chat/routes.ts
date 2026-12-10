// `/studio/v1/threads/{threadId}/chat`: a thread's chat (the transcript to one reply, with its branches and
// attempts), a new message, an edit (a branch) and a retry (another attempt). Writes answer like a run start:
// 200 with the reply's run when it is done, or 202 at its first event with `Prefer: respond-async`; the
// reply streams on the run's own event stream, and Stop is the run's cancel.

import { reviewerNotesForThread, withReviewerNotesRead } from "../content-lane/reviewer-notes.js";
import type { JsonValue } from "@omega/core";
import {
  parseStudioChatEditRequest, parseStudioChatRetryRequest, parseStudioChatSendRequest, STUDIO_CHAT_PROTOCOL, STUDIO_CHAT_SEND_BODY_BYTES, StudioProtocolError,
  type StudioChatView
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { threadFromState } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { readChatAttempts } from "./attempts.js";
import { activeRunOf, startChatTurn } from "./send.js";
import { StudioChatTree, studioChatTranscriptHash } from "./transcript.js";
import { redactStudioValue } from "../http/redaction.js";

/** The thread's chat ending at `leaf` (default: its newest reply). */
export async function readChatView(state: StudioServerState, threadId: string, leaf?: string): Promise<StudioChatView> {
  // On a run store URL the thread is in the run store (Postgres); otherwise the SQLite file, read at once.
  const thread = state.devStore.runStoreExternal ? await threadFromRecords(state, threadId) : threadFromState(state, threadId);
  return withReviewerNotesRead(state, () => readTranscript(state, thread.id, thread.entryId, leaf));
}

async function readTranscript(state: StudioServerState, threadId: string, entryId: string | null, leaf?: string): Promise<StudioChatView> {
  const tree = new StudioChatTree(await readChatAttempts(state, threadId, { secrets: state.secrets }, leaf));
  if (leaf !== undefined && tree.attempt(leaf) === undefined) {
    throw new StudioProtocolError("not_found", `No reply has the run id ${JSON.stringify(leaf)} on this thread`, 404, { leaf });
  }
  const end = leaf ?? tree.newest();
  const { messages, navigation } = tree.transcript(end);
  // Hash the same masked transcript the client receives, not the raw finished outputs used by execution history.
  // Mask after assembling fallback deltas, so a note split across pieces is matched as one string.
  const notes = await reviewerNotesForThread(state, { threadId });
  const masked = notes === undefined ? messages : messages.map((message) => {
    const text = notes.redact(message.text);
    if (message.role === "user") return { ...message, text };
    return { ...message, text, error: notes.redact(message.error), toolCalls: message.toolCalls.map((call) => ({
      ...call, arguments: notes.redactContent(call.arguments), result: notes.redactContent(call.result), error: notes.redact(call.error)
    })) };
  });
  const transcript = redactStudioValue(masked, state.secrets);
  return {
    protocol: STUDIO_CHAT_PROTOCOL, threadId, entryId, leaf: end,
    transcript, transcriptHash: studioChatTranscriptHash(transcript), navigation, activeRunId: await activeRunOf(state, threadId)
  };
}

async function getChat(context: StudioRouteContext): Promise<void> {
  const unknown = [...context.url.searchParams.keys()].filter((key) => key !== "leaf");
  if (unknown.length > 0) throw new StudioProtocolError("invalid_request", `chat takes only \`leaf\`, not ${unknown.join(", ")}`, 400);
  const leaf = context.url.searchParams.get("leaf");
  if (leaf === "") throw new StudioProtocolError("invalid_request", "leaf must be a reply's run id", 400, { parameter: "leaf" });
  context.reply.json(200, await readChatView(context.state, threadIdOf(context), leaf ?? undefined));
}

async function bodyOf(context: StudioRouteContext, limit: number = context.state.maxBodyBytes): Promise<JsonValue> {
  return parseJsonBody(await readBody(context.req, limit)) as JsonValue;
}

async function sendMessage(context: StudioRouteContext): Promise<void> {
  const threadId = threadIdOf(context);
  // Before the body is read. On a run store URL the thread is in the run store (the local file holds none).
  if (context.state.devStore.runStoreExternal) await threadFromRecords(context.state, threadId);
  else threadFromState(context.state, threadId);
  const body = await bodyOf(context, Math.max(context.state.maxBodyBytes, STUDIO_CHAT_SEND_BODY_BYTES));
  await startChatTurn(context, threadId, { kind: "send", ...parseStudioChatSendRequest(body) }, body);
}

async function editMessage(context: StudioRouteContext): Promise<void> {
  const threadId = threadIdOf(context);
  // Before the body is read. On a run store URL the thread is in the run store (the local file holds none).
  if (context.state.devStore.runStoreExternal) await threadFromRecords(context.state, threadId);
  else threadFromState(context.state, threadId);
  const turnId = decodePathSegment(context.params.turnId ?? "", "turn id");
  const body = await bodyOf(context);
  await startChatTurn(context, threadId, { kind: "edit", turnId, ...parseStudioChatEditRequest(body) }, body);
}

async function retryReply(context: StudioRouteContext): Promise<void> {
  const threadId = threadIdOf(context);
  // Before the body is read. On a run store URL the thread is in the run store (the local file holds none).
  if (context.state.devStore.runStoreExternal) await threadFromRecords(context.state, threadId);
  else threadFromState(context.state, threadId);
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  const body = await bodyOf(context);
  await startChatTurn(context, threadId, { kind: "retry", runId, ...parseStudioChatRetryRequest(body) }, body);
}

export const chatRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/threads/{threadId}/chat", group: "api", operationId: "getChat", handle: getChat },
  { method: "POST", path: "/studio/v1/threads/{threadId}/chat/messages", group: "api", operationId: "sendChatMessage", handle: sendMessage },
  { method: "POST", path: "/studio/v1/threads/{threadId}/chat/turns/{turnId}/edit", group: "api", operationId: "editChatMessage", handle: editMessage },
  { method: "POST", path: "/studio/v1/threads/{threadId}/chat/replies/{runId}/retry", group: "api", operationId: "retryChatReply", handle: retryReply }
];
