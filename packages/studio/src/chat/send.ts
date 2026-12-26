// Starting a chat turn: one concern. For Studio-built turns, the server builds history from the thread's runs (the
// transcript, chat/transcript.ts): a new message after a reply carries the conversation to that reply; an edit
// carries the conversation to the reply the edited message followed (a sibling turn, a new branch); a retry carries
// the retried reply's message, in its turn, with the conversation to the reply that turn followed. A client sends
// only its message: a body with a history is refused (400), and so is any other run start whose input reads as a
// chat turn (server-turns.ts). Each is one run on
// the thread through Studio's ordinary run start (stateful, 200 when the reply is done or 202 at its first
// event, Idempotency-Key honoured). One turn at a time: while any run of the thread executes or waits to start
// (`queued`: under `--max-concurrent-runs` a reply waits for a slot), or a send is being started, another send
// gets 409 `thread_busy` and starts nothing: a turn sent then would be given the conversation without the
// answer still to come.
//
// A LangGraph bridge entry whose input declares a `messages` channel (MessagesState) chats as LangGraph Studio's
// chat mode does: a send is one run on the thread whose input appends the message, as one LangChain human message,
// to `messages` (the graph's own reducer keeps the earlier ones). Chat only appends on these threads: edit and retry
// are refused, and a send may only follow the newest run. Clients can write graph state through state updates or run inputs.

import { createId, type JsonValue } from "@omega/core";
import { StudioProtocolError, type StudioChatHistoryMessage, type StudioChatImage, type StudioChatTurnInput, type StudioPresetRef, type StudioReasoningEffort } from "@omega/studio-protocol";
import { runRow, runRowSync } from "../runs/run-row.js";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { busyRunsOf } from "../runs/multitask.js";
import { rollbackOwed } from "../runs/owed-rollback.js";
import { studioRunOwnerAliveSync } from "../runs/interrupted-recovery.js";
import { existingStudioScheduler } from "../runs/schedule.js";
import { sqliteRunCore } from "../runs/sqlite-run-store.js";
import { sqliteTransaction } from "../store/sqlite.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { startStudioV1RunFromRequest, threadFromState } from "../threads/run-start.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import type { StudioThreadRow } from "../threads/thread-store.js";
import type { StudioProjectEntry } from "../project/types.js";
import { readChatAttempts } from "./attempts.js";
import { serverChatTurn } from "./server-turns.js";
import { StudioChatTree } from "./transcript.js";

/** What a write asks for, once its body has been parsed. */
export type StudioChatWrite = (
  | { readonly kind: "send"; readonly message: string; readonly after?: string | null; readonly images?: readonly StudioChatImage[]; readonly project?: string }
  | { readonly kind: "edit"; readonly turnId: string; readonly message: string }
  | { readonly kind: "retry"; readonly runId: string; readonly start?: (input: StudioChatTurnInput) => Promise<void> }
) & { readonly preset?: StudioPresetRef | null; readonly model?: string; readonly reasoningEffort?: StudioReasoningEffort };

export const THREAD_BUSY_MESSAGE = "Wait for the answer or stop it";

/**
 * Shared-store reservation: no expiry while its owner is alive, even across a long admission wait. With lease liveness
 * on, a reservation that names its serving incarnation is alive while that lease is (the shared decision); one without,
 * or without a lease row, is decided by the PID probe, as before.
 */
export function chatStartingOn(state: StudioServerState, threadId: string): boolean {
  const row = state.devStore.sqlite.prepare("SELECT pid, server, incarnation FROM studio_chat_starts WHERE thread_id = ?").get(threadId);
  if (row === undefined) return false;
  const incarnation = typeof row.incarnation === "string" ? (JSON.parse(row.incarnation) as RuntimeIdentity) : undefined;
  return studioRunOwnerAliveSync(state.devStore.index, { pid: Number(row.pid), server: String(row.server), ...(incarnation === undefined ? {} : { incarnation }) });
}

/**
 * A chat send, edit or retry reserves its turn before it starts the run, so two sends never both start a turn on an idle
 * thread. Without a run store URL the reservation is one SQLite transaction over studio_chat_starts and the local run
 * tables. With one it is the run store's own (runs/postgres-run-chat-starts.ts): one Postgres transaction over the
 * thread's reservation and its runs, under the revision gate when this server is a managed revision, so a send on another
 * server meets it. A refused reservation is 409 `thread_busy`, with nothing written.
 */
async function reserveOnRunStore(state: StudioServerState, threadId: string, execution: StudioExecutionContext): Promise<void> {
  const chatStarts = state.devStore.records.chatStarts;
  if (chatStarts === undefined) throw new StudioProtocolError("storage_unavailable", "The run store cannot reserve a chat turn", 501);
  const { server, runtime, incarnation } = execution;
  // As an attempt names its owner (run-execution.ts): a managed owner by its runtime, else a legacy one by its replica incarnation.
  const owner = runtime !== undefined ? { runtime } : incarnation !== undefined ? { incarnation } : {};
  const reserved = await chatStarts.reserve({ threadId, pid: process.pid, server, ...owner }, (runId) => runHeldHere(state, runId));
  if (!reserved) throw busy(threadId);
}

/** Frees this server's reservation on a run store URL. A failed release is reported, value-free: the reservation then ends with its holder. */
async function releaseOnRunStore(state: StudioServerState, threadId: string, execution: StudioExecutionContext): Promise<void> {
  try { await state.devStore.records.chatStarts?.release(threadId, execution.server, execution.runtime); }
  catch { process.emitWarning("A chat start release failed; the reservation stays until its holder is proven dead", { code: "OMEGA_CHAT_START_RELEASE" }); }
}

export async function startChatTurn(context: StudioRouteContext, threadId: string, write: StudioChatWrite, body: JsonValue): Promise<void> {
  const { state } = context;
  // On a run store URL the thread, its runs and the reservation are in the run store (Postgres); the local file holds none.
  const external = state.devStore.runStoreExternal;
  const thread = external ? await threadFromRecords(state, threadId) : threadFromState(state, threadId);
  const entryId = chatEntryOf(state, thread), execution = state.executions.get(entryId)!, { server, incarnation } = execution;
  const messagesGraph = state.entries.get(entryId)?.kind === "bridge";
  if (messagesGraph) await assertGraphAppends(state, threadId, write);
  else if (write.kind === "send" && write.images !== undefined) {
    throw new StudioProtocolError("invalid_request", "This agent's chat takes text only; send the message without images.", 400, { field: "images" });
  }
  if (external) await reserveOnRunStore(state, threadId, execution);
  else sqliteTransaction(state.devStore.sqlite, () => {
    if (chatStartingOn(state, threadId) || activeRunInWrite(state, threadId) !== null) throw busy(threadId);
    if (incarnation === undefined) {
      state.devStore.sqlite.prepare("INSERT OR REPLACE INTO studio_chat_starts (thread_id, pid, server) VALUES (?, ?, ?)")
        .run(threadId, process.pid, server);
    } else {
      state.devStore.sqlite.prepare("INSERT OR REPLACE INTO studio_chat_starts (thread_id, pid, server, incarnation) VALUES (?, ?, ?, ?)")
        .run(threadId, process.pid, server, runtimeKey(incarnation));
    }
  });
  // A message may name the tracing project its reply's run is recorded into (an unknown one is project_not_found, nothing starts).
  const project = write.kind === "send" && write.project !== undefined ? { project: write.project } : {};
  try {
    if (messagesGraph) {
      // The thread's newest run may have changed while the reservation was taken: check again under it. The reservation
      // fences only other sends, so a run another route started meanwhile still makes this thread busy.
      await assertGraphAppends(state, threadId, write);
      if ((await activeRunOf(state, threadId)) !== null) throw busy(threadId);
      const preset = write.preset === undefined ? {} : { preset: write.preset };
      const model = write.model === undefined ? {} : { model: write.model };
      const effort = write.reasoningEffort === undefined ? {} : { reasoningEffort: write.reasoningEffort };
      await startStudioV1RunFromRequest(context, threadId, { input: graphMessageInput(write.kind === "send" ? write.message : "", write.kind === "send" ? write.images : undefined), ...preset, ...model, ...effort, ...project }, body);
      return;
    }
    const tree = new StudioChatTree(await readChatAttempts(state, threadId));
    if (state.entries.get(thread.entryId!)?.kind === "omega-agent" && tree.attempt(tree.newest() ?? "")?.reply.status === "waiting") {
      throw new StudioProtocolError("thread_busy", "Resolve the pending harness approval before sending another message", 409, { threadId });
    }
    if (state.entries.get(thread.entryId!)?.kind === "omega-agent" &&
      (write.kind !== "send" || (write.after !== undefined && write.after !== tree.newest()))) {
      throw new StudioProtocolError("invalid_run", "Omega Agents sessions are append-only; start a new thread to branch", 409);
    }
    const input = turnInput(tree, write);
    // The tree read awaited: a run started meanwhile by another route still makes this thread busy.
    if ((await activeRunOf(state, threadId)) !== null) throw busy(threadId);
    // A run rerun keeps its own policy and lineage but starts with the same rebuilt input as a chat retry.
    if (write.kind === "retry" && write.start !== undefined) {
      await write.start(input);
      return;
    }
    // A turn may run under a run preset (W12): named, null (as written), or absent (the entry's default).
    const preset = write.preset === undefined ? {} : { preset: write.preset };
    const model = write.model === undefined ? {} : { model: write.model };
    const effort = write.reasoningEffort === undefined ? {} : { reasoningEffort: write.reasoningEffort };
    await startStudioV1RunFromRequest(context, threadId, { input: input as unknown as JsonValue, ...preset, ...model, ...effort, ...project }, body);
  } finally {
    if (external) await releaseOnRunStore(state, threadId, execution);
    else state.devStore.sqlite.prepare("DELETE FROM studio_chat_starts WHERE thread_id = ? AND server = ?").run(threadId, server);
  }
}

/** The thread's run that executes or waits to start (the reply the page follows and Stop cancels), or null. */
export async function activeRunOf(state: StudioServerState, threadId: string): Promise<string | null> {
  return (await busyRunsOf(state, threadId))[0] ?? null;
}

/** A run this server holds in memory: executing, being cancelled, or cancelled with a rollback still owed. No store says so. */
function runHeldHere(state: StudioServerState, runId: string): boolean {
  return state.reads.registry.active.has(runId) || existingStudioScheduler(state)?.isCancelling(runId) === true || rollbackOwed(state.reads.registry, runId);
}

/** activeRunOf inside the chat start's SQLite transaction: busyRunsOf's same reads, on the SQLite core. */
function activeRunInWrite(state: StudioServerState, threadId: string): string | null {
  // sync: runs inside startChatTurn's sqliteTransaction, which cannot await.
  const index = sqliteRunCore(state.devStore.runStore.index, state.devStore.runStore.events).index;
  return state.devStore.threads.runsOf(threadId).filter((runId) => {
    if (runHeldHere(state, runId)) return true;
    const status = runRowSync(index, runId)?.status;
    return status === "running" || status === "queued";
  })[0] ?? null;
}

/** The agent entry a chat thread runs; refused for a thread with none, another kind, or an agent that cannot run here. */
export function chatEntryOf(state: StudioServerState, thread: StudioThreadRow): string {
  if (thread.entryId === null) {
    throw new StudioProtocolError("invalid_request", `Thread ${thread.id} has no entry yet; create it with the agent entry's id (entryId)`, 400,
      { threadId: thread.id });
  }
  const entry = state.entries.get(thread.entryId);
  if (entry === undefined || (entry.kind !== "agent" && entry.kind !== "omega-agent" && !isMessagesGraphEntry(entry))) {
    const what = `Thread ${thread.id} runs ${entry?.kind ?? "an unknown"} entry ${thread.entryId}; chat is for agent entries`;
    throw new StudioProtocolError("entry_unavailable", what, 409, { threadId: thread.id, entryId: thread.entryId });
  }
  if (!state.executions.has(entry.id)) {
    const reason = entry.body === undefined
      ? `it failed to load: ${entry.loadError?.message ?? "unknown error"}`
      : `its module ${entry.source.module} exports no \`app\` (createOmega) to run the agent with`;
    throw new StudioProtocolError("entry_unavailable", `Agent ${entry.id} cannot chat here: ${reason}`, 409, { entryId: entry.id });
  }
  return entry.id;
}

/**
 * A LangGraph bridge entry whose described input schema has a `messages` property (a MessagesState graph). Own
 * fields only: the schema is the bridge process's JSON, never trusted to have a clean prototype chain.
 */
export function isMessagesGraphEntry(entry: StudioProjectEntry): boolean {
  if (entry.kind !== "bridge" || !Object.hasOwn(entry, "framework") || entry.framework !== "langgraph") return false;
  const schema = Object.hasOwn(entry, "inputSchema") ? entry.inputSchema : undefined;
  const properties = schema !== undefined && Object.hasOwn(schema, "properties") ? schema.properties : undefined;
  if (!isJsonObject(properties) || !Object.hasOwn(properties, "messages")) return false;
  const messages = properties.messages;
  return isJsonObject(messages) && (!Object.hasOwn(messages, "type") || messages.type === "array");
}

/** A graph turn's input: the message appended to `messages` as one human message, in LangChain's serialized form. */
export function graphMessageInput(message: string, images?: readonly StudioChatImage[]): JsonValue {
  if (images === undefined || images.length === 0) return { messages: [{ type: "human", content: message }] };
  const blocks = images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } }));
  return { messages: [{ type: "human", content: [{ type: "text", text: message }, ...blocks] }] };
}

/**
 * A MessagesState thread is the graph's native state: only a new message after its newest run, never a branch, and
 * never while that run is paused waiting for an answer.
 */
async function assertGraphAppends(state: StudioServerState, threadId: string, write: StudioChatWrite): Promise<void> {
  if (write.kind !== "send") {
    const what = write.kind === "edit" ? "edit a message" : "retry a reply";
    throw new StudioProtocolError("invalid_run", `LangGraph threads are append-only; send a new message or start a new thread instead of trying to ${what}`, 409,
      { threadId });
  }
  const external = state.devStore.runStoreExternal;
  const newest = external ? await newestRunOnRunStore(state, threadId) : newestRunOf(state, threadId);
  // A graph paused at an interrupt or breakpoint waits for its answer: a new message would start over and drop the pause.
  const status = newest === null ? undefined : (await runRow(state.devStore.runStore.index, newest))?.status;
  // A run linked while the status was read is the newest now: check it instead.
  if ((external ? await newestRunOnRunStore(state, threadId) : newestRunOf(state, threadId)) !== newest) return assertGraphAppends(state, threadId, write);
  if (status === "waiting" || status === "paused") {
    throw new StudioProtocolError("thread_busy", "Answer or continue the graph's pending pause before sending another message", 409,
      { threadId, runId: newest });
  }
  if (write.after === undefined) return;
  if (write.after !== newest) {
    throw new StudioProtocolError("invalid_run", "LangGraph threads are append-only; a message can only follow the thread's newest run", 409,
      { threadId, after: write.after, newest });
  }
}

/** The thread's most recently started run, or null for a thread with none (links are kept in start order). */
function newestRunOf(state: StudioServerState, threadId: string): string | null {
  return state.devStore.threads.runsOf(threadId).at(-1) ?? null;
}

/** newestRunOf on a run store URL, where the thread's links are in the run store. */
async function newestRunOnRunStore(state: StudioServerState, threadId: string): Promise<string | null> {
  return (await state.devStore.records.threads.runsOf(threadId)).at(-1) ?? null;
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function turnInput(tree: StudioChatTree, write: StudioChatWrite): StudioChatTurnInput {
  if (write.kind === "retry") {
    const attempt = tree.attempt(write.runId);
    if (attempt === undefined) throw missing(`No reply has the run id ${JSON.stringify(write.runId)} on this thread`, { runId: write.runId });
    // The same turn and message again, given the conversation as the thread's runs hold it, not the copy the turn stored.
    const { message, chat } = attempt.turn;
    return serverChatTurn({ message, history: tree.historyAfter(chat.after), chat: { turn: chat.turn, after: chat.after } });
  }
  if (write.kind === "edit") {
    const turn = tree.turnOf(write.turnId);
    if (turn === undefined) throw missing(`No message has the turn id ${JSON.stringify(write.turnId)} on this thread`, { turnId: write.turnId });
    return turnAt(write.message, turn.after, tree.historyAfter(turn.after));
  }
  const after = write.after === undefined ? tree.newest() : write.after;
  if (after !== null && tree.attempt(after) === undefined) {
    throw missing(`No reply has the run id ${JSON.stringify(after)} on this thread`, { after });
  }
  return turnAt(write.message, after, tree.historyAfter(after));
}

function turnAt(message: string, after: string | null, history: readonly StudioChatHistoryMessage[]): StudioChatTurnInput {
  return serverChatTurn({ message, history: [...history], chat: { turn: createId("chat_turn"), after } });
}

function busy(threadId: string): StudioProtocolError {
  return new StudioProtocolError("thread_busy", `${THREAD_BUSY_MESSAGE}: thread ${threadId} is answering a message`, 409, { threadId });
}

function missing(message: string, details: Record<string, unknown>): StudioProtocolError {
  return new StudioProtocolError("not_found", message, 404, details);
}
