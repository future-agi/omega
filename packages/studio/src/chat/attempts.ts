// Reading a thread's chat turns from its runs: one concern. A run is a chat turn when its input names one
// (`chat.turn`), or when it was started outside Chat with one user message (studioChatGraphMessageOf); a native agent
// run started with a subagent model choice is a standalone turn, with no prior replies, only when Chat opens at it. Its reply is read from Studio's own records only: the run's merged view (status, and the
// agent step's output once it finished) and its durable event log (the text and tool calls streamed so far,
// with their arguments). A finished reply's text is the step's stored output, never the streamed copy.

import { askOutcome, type AgentWorkflowStepResult, type AgentWorkflowStreamEvent, type JsonObject, type JsonValue } from "@omega/core";
import {
  isStudioAskOutcome, isStudioAskWait, studioChatGraphMessageOf, studioChatStreamPieceOf, studioChatTurnOf, studioOutputTruncationOf, studioSubagentModelOf,
  type StudioAskCollectedBy, type StudioChatOutputTruncation, type StudioChatToolCall, type StudioRunView
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { StudioRunIndexEntry } from "../runs/run-index.js";
import { projectRunSteers } from "../threads/run-steer-inspection.js";
import { readPlanningRunView, readRunView } from "../threads/run-views.js";
import { StudioChatTree, type StudioChatAttempt } from "./transcript.js";
import { conversationOf } from "./chat-app.js";
import { isOmegaAgentWorkflow, omegaAgentSessionRuns } from "./omega-agent-admission.js";
import { redactStudioValue, type StudioSecretSet } from "../http/redaction.js";
import { createLaneRedaction } from "../stream/modes/lane-redaction.js";
import { askIdOf, askSettlements, openAskCallOf, settledAskCall, StudioAskCollections, toolFinish } from "../calls/ask-collections.js";
import { askSessionOf } from "../calls/read-ask-collections.js";
import { keptAskedRunIds } from "../runs/read-asked-run.js";

/**
 * The thread's Chat replies. Pass `served` for a display read with redaction and retained run links. `standalone` names
 * one native agent run started with a subagent model choice to read as its own reply, so Chat can open at that run; such
 * runs stay out of the default branch, sends and retries.
 */
export async function readChatAttempts(state: StudioServerState, threadId: string, served?: {
  /** The secret set used to mask the displayed reply. */
  readonly secrets: StudioSecretSet | undefined;
}, standalone?: string): Promise<StudioChatAttempt[]> {
  const secrets = served?.secrets;
  const attempts: StudioChatAttempt[] = [];
  const askHistories = new Map<string, StudioAskCollections>();
  const openAsks = new Map<string, { readonly history: StudioAskCollections; readonly finishes: ReadonlyMap<number, JsonObject> }>();
  const { threads, runStore: { index, events } } = state.devStore;
  const linked: ChatRow[] = [];
  // On a run store URL the thread and its links are in the run store; otherwise the SQLite file, read at once.
  const external = state.devStore.runStoreExternal;
  const runIds = external ? await state.devStore.records.threads.runsOf(threadId) : threads.runsOf(threadId);
  for (const id of runIds) { const row = await index.get(id) ?? await importedRow(state, id); if (row !== undefined) linked.push(row); }
  const entryId = (external ? await state.devStore.records.threads.get(threadId) : threads.get(threadId))?.entryId;
  // Stored workflow identity keeps history readable when the entry cannot currently load.
  const workflow = (entryId == null ? undefined : state.executions.get(entryId)?.fixture.workflow) ?? linked[0]?.workflow;
  const rows = workflow !== undefined && isOmegaAgentWorkflow(workflow)
    ? (await omegaAgentSessionRuns(index, events, workflow.id, threadId))
      // Admission requires the complete prior prefix. Its length strictly increases even after a failed
      // reply, so causal order is independent of enqueue timestamps, clock ties and historical run links.
      .sort((a, b) => (studioChatTurnOf(a.input.input)?.history.length ?? 0) - (studioChatTurnOf(b.input.input)?.history.length ?? 0))
    : linked;
  // Omega Agents sessions keep their own admission ledger, and a bridge thread is the graph's own state: neither shows plain runs as turns.
  const showsPlainRuns = rows === linked && state.entries.get(entryId ?? "")?.kind !== "bridge";
  const nativeAgent = entryId != null && state.entries.get(entryId)?.kind === "agent";
  for (const row of rows) {
    const runId = row.id;
    // A run started with a subagent model choice (subagentModelPolicy / subagentModelId) is not a Chat turn: a Chat send or
    // retry would drop that choice. The native agent entry executes its input as a message with no history (chat-app.ts),
    // so only the run Chat opens at is read, on its own branch: link order alone does not tell us that the model saw earlier runs.
    const pinsSubagentModel = studioSubagentModelOf(row.input.metadata) !== undefined;
    let turn = studioChatTurnOf(row.input.input) ?? (pinsSubagentModel && nativeAgent && runId === standalone ? {
      chat: { turn: runId, after: null }, message: conversationOf(row.input.input).message, history: []
    } : undefined);
    if (turn === undefined && !pinsSubagentModel && showsPlainRuns && (workflow === undefined || row.workflowId === workflow.id)) {
      // A run started in Graph with one user message is a turn that follows the run before it in thread order.
      const message = studioChatGraphMessageOf(row.input.input);
      if (message !== undefined) {
        const after = attempts.at(-1)?.runId ?? null;
        turn = { message, history: after === null ? [] : new StudioChatTree(attempts).historyAfter(after), chat: { turn: `graph:${runId}`, after } };
      }
    }
    if (turn === undefined) continue;
    let view: StudioRunView;
    // One attempt that could not be read (its run failed to finalize) is a failed reply, never a failed chat.
    // Execution builds its prompt history from raw saved replies, not from a served capture-off view.
    try { view = await (secrets === undefined ? readPlanningRunView : readRunView)(state, runId); }
    catch (error) {
      attempts.push({ runId, turn, reply: { status: "failed", text: "", error: error instanceof Error ? error.message : String(error), toolCalls: [] } });
      continue;
    }
    const historyText = historyTextOf(view);
    turn = editedTurnOf(view, turn);
    const logged = await eventsOf(state, runId);
    const askedRunIds = served === undefined ? undefined : await readKeptAskedRunIds(state, runId, logged);
    const folded = foldReply(view, logged, secrets, askedRunIds);
    const steers = secrets === undefined ? undefined : await projectRunSteers(state, view, logged);
    const reply = steers === undefined ? folded.reply : { ...folded.reply, steers };
    const { openFinishes } = folded;
    const session = await askSessionOf(state, row) ?? JSON.stringify([runId]);
    const history = askHistories.get(session) ?? new StudioAskCollections();
    askHistories.set(session, history);
    history.add(logged);
    if (openFinishes.size > 0) openAsks.set(runId, { history, finishes: openFinishes });
    attempts.push({ runId, turn, reply, ...(historyText === undefined ? {} : { historyText }) });
  }
  // A later turn can collect an ask or poll shown in an earlier reply. Keep only open-ask events between reads.
  return attempts.map((attempt) => {
    const open = openAsks.get(attempt.runId);
    if (open === undefined) return attempt;
    const settles = open.history.forRun([...open.finishes.values()]);
    return { ...attempt, reply: { ...attempt.reply, toolCalls: withCollects(attempt.reply.toolCalls, open.finishes, settles, secrets) } };
  });
}

type ChatRow = Pick<StudioRunIndexEntry, "id" | "workflow" | "workflowId" | "input">;

/** A run of an imported thread (fork/thread-import.ts) has no index row: its core record holds the turn. */
async function importedRow(state: StudioServerState, id: string): Promise<ChatRow | undefined> {
  const record = await state.devStore.runs.get(id);
  const from = record?.metadata !== undefined && Object.hasOwn(record.metadata, "importedFrom") ? record.metadata.importedFrom : undefined;
  return record?.workflow === undefined || !isObject(from) ? undefined : { id, workflow: record.workflow, workflowId: record.run.workflowId, input: record.input };
}

/**
 * The turn a fork ran with: a fork that edited the input step's message (Edit state, Fork from here) answers the message
 * as edited, so its user message reads as edited; its place in the chat (`chat`) and its history stay the turn's own.
 * Any other run, and an edit that left the message as it was, keeps the turn its input names.
 */
export function editedTurnOf(view: StudioRunView, turn: StudioChatAttempt["turn"]): StudioChatAttempt["turn"] {
  const edited = view.lineage?.editedNodeIds ?? [];
  if (edited.length === 0) return turn;
  const step = view.steps.find((item) => item.kind === "input" && edited.includes(item.nodeId) && item.status === "succeeded");
  const message = step === undefined ? undefined : studioChatTurnOf(step.output)?.message;
  return message === undefined || message === turn.message ? turn : { ...turn, message };
}

async function eventsOf(state: StudioServerState, runId: string): Promise<readonly JsonObject[]> {
  const active = state.reads.registry.active.get(runId);
  return active !== undefined ? active.events : (await state.devStore.runStore.events.list(runId)).map((item) => item.event);
}

/** Resolve retained child IDs by original finish position, before the reply is masked for display. */
async function readKeptAskedRunIds(state: StudioServerState, runId: string, events: readonly JsonObject[]): Promise<ReadonlyMap<number, string> | undefined> {
  const store = state.devStore.askedRuns;
  if (store === undefined || !events.some((event) => {
    const call = toolFinish(event);
    return call !== undefined && Object.hasOwn(call, "toolName") && call.toolName === "ask_agent" &&
      Object.hasOwn(call, "ask") && isStudioAskOutcome(call.ask) && call.ask.runId === null;
  })) return undefined;
  const children = (await store.children(runId)).filter((child) => child.askedBy.runId === runId);
  return keptAskedRunIds(events.map((event, seq) => ({ event, seq })), children);
}

/** Fold a reply; `askedRunIds` supplies retained child IDs indexed by finish position in `events`. */
export function replyOf(
  view: StudioRunView, events: readonly JsonObject[], secrets?: StudioSecretSet, askedRunIds?: ReadonlyMap<number, string>
): StudioChatAttempt["reply"] {
  return foldReply(view, events, secrets, askedRunIds).reply;
}

function foldReply(
  view: StudioRunView, events: readonly JsonObject[], secrets?: StudioSecretSet, askedRunIds?: ReadonlyMap<number, string>
): { reply: StudioChatAttempt["reply"]; openFinishes: ReadonlyMap<number, JsonObject> } {
  const agentSteps = view.steps.filter((item) => item.kind === "agent");
  const step = agentSteps.at(-1);
  const output = step?.status === "succeeded" && isObject(step.output) ? step.output : undefined;
  // Only a reply supplied by streamed text needs a lane replay to hold incomplete env values. Finished
  // replies use stored output (masked by the served projection); calls can be extracted from the raw events.
  // The run's tool call events take the same path, each value masked whole: a call's arguments and result are whole values.
  let replyEvents = events;
  if (output === undefined && secrets !== undefined) {
    const redactLane = createLaneRedaction(secrets);
    replyEvents = events.map((event) => {
      const laned = redactLane(event as unknown as AgentWorkflowStreamEvent) as unknown as JsonObject;
      return isToolCallEvent(laned) ? redactStudioValue(laned, secrets) : laned;
    });
  }
  const streamed = streamedReply(replyEvents, events, askedRunIds);
  // A turn can continue in another agent step after approval. Gather stored results from all its steps.
  const results = agentSteps.map((item) => isObject(item.output) && Array.isArray(item.output.toolResults) ? item.output.toolResults : []);
  const openFinishes = new Map<number, JsonObject>();
  for (const [index, { finish }] of streamed.calls.entries()) {
    if (finish !== undefined && openAskCallOf(finish) !== undefined) openFinishes.set(index, finish);
  }
  return {
    openFinishes,
    reply: {
      status: view.status,
      text: output === undefined ? streamed.text : textOf(output.content),
      error: errorOf(view, step),
      toolCalls: withCollects(toolCalls(streamed.calls, results), openFinishes, askSettlements(events), output === undefined ? secrets : undefined),
      // The run preset the reply ran with (W12); a reply of the agent as written has none.
      ...(view.preset === undefined ? {} : { preset: view.preset }),
      ...outputTruncationOf(step)
    }
  };
}

/** A reply's text for a later turn's history: only the last agent step's raw stored output (its content, or a
 * plain string output), never the streamed lane copy, which is stored masked for display (run-execution.ts). */
export function historyTextOf(view: StudioRunView): string | undefined {
  const step = view.steps.filter((item) => item.kind === "agent").at(-1);
  if (step?.status !== "succeeded") return undefined;
  if (typeof step.output === "string") return step.output;
  return isObject(step.output) ? textOf(step.output.content) : undefined;
}

const isToolCallEvent = (event: JsonObject): boolean => event.kind === "studio.tool.started" || event.kind === "studio.tool.finished";

interface ToolOccurrence {
  readonly id: string;
  readonly name: string;
  call: StudioChatToolCall;
  started?: true;
  finish?: JsonObject;
}

const callKey = (id: string, name: string) => `${id.length}:${id}${name}`;
// Length prefixes keep arbitrary IDs distinct; the missing-node marker cannot be a length.
function eventKey(event: JsonObject, id: string, name: string): string {
  const nodeId = Object.hasOwn(event, "nodeId") ? event.nodeId : undefined;
  const call = callKey(id, name);
  return typeof nodeId === "string" ? callKey(nodeId, call) : `-:${call}`;
}

/** Fold the last streamed model text and the tool occurrences, in plan/start order. */
function streamedReply(
  events: readonly JsonObject[], rawEvents: readonly JsonObject[], askedRunIds: ReadonlyMap<number, string> | undefined
): { readonly text: string; readonly calls: readonly ToolOccurrence[] } {
  let turn = -1;
  let text = "";
  const calls: ToolOccurrence[] = [];
  const byKey = new Map<string, ToolOccurrence[]>();
  const plans = new Map<string, ToolOccurrence>();
  function add(key: string, id: string, name: string, call: StudioChatToolCall): ToolOccurrence {
    const row = { id, name, call };
    calls.push(row);
    const group = byKey.get(key);
    if (group === undefined) byKey.set(key, [row]); else group.push(row);
    return row;
  }
  for (const [seq, event] of events.entries()) {
    const raw = rawEvents[seq]!;
    if (isToolCallEvent(raw)) { toolEventCall(raw, event, askedRunIds?.get(seq)); continue; }
    const piece = studioChatStreamPieceOf(event);
    if (piece === undefined) continue;
    if ("delta" in piece) {
      const at = typeof event.turn === "number" ? event.turn : turn;
      if (at !== turn) { turn = at; text = ""; }
      text += piece.delta;
    } else {
      const identity = studioChatStreamPieceOf(raw);
      if (identity === undefined || !("toolCall" in identity)) continue;
      const { id, name } = identity.toolCall;
      const key = eventKey(raw, id, name);
      const model = JSON.stringify([key, raw.runtimeRunId ?? null, raw.turn ?? null]);
      const known = typeof raw.turn === "number" ? plans.get(model) : undefined;
      if (known === undefined) {
        plans.set(model, add(key, id, name, { ...piece.toolCall, ok: null, result: null, error: null }));
      } else known.call = { ...known.call, arguments: piece.toolCall.arguments };
    }
  }
  return { text, calls };

  function toolEventCall(raw: JsonObject, event: JsonObject, askedRunId: string | undefined): void {
    const read = (value: JsonObject) => isObject(value.metadata) && isObject(value.metadata.toolCall) ? value.metadata.toolCall : undefined;
    const identity = read(raw);
    const call = read(event);
    if (call === undefined || identity === undefined || typeof identity.callId !== "string" || typeof identity.toolName !== "string" ||
        typeof call.callId !== "string" || typeof call.toolName !== "string") return;
    const key = eventKey(raw, identity.callId, identity.toolName);
    const group = byKey.get(key) ?? [];
    const starting = raw.kind === "studio.tool.started";
    const handle = askIdOf(identity) ?? askIdOf(identity.result);
    // Starts consume a plan; finishes consume a start (or an unstarted plan for a call that did not run).
    // A replayed sending finish with the same handle and no fresh start/plan is still the same ask.
    const known = (starting ? group.find((row) => !row.started && row.finish === undefined) :
      group.find((row) => row.started && row.finish === undefined) ?? group.find((row) => row.finish === undefined) ??
      (identity.toolName === "ask_agent" && handle !== undefined ? group.find((row) => row.finish !== undefined && openAskCallOf(row.finish)?.askId === handle) : undefined)) ??
      add(key, identity.callId, identity.toolName, { id: call.callId, name: call.toolName, arguments: null, ok: null, result: null, error: null });
    if (starting) {
      known.started = true;
      const args = Object.hasOwn(call, "arguments") && isObject(call.arguments) ? call.arguments : null;
      const wait: unknown = call.toolName === "ask_agent" && Object.hasOwn(call, "askWait") ? call.askWait : undefined;
      // The reply shows the call as the model made it; one a person changed when approving shows what it ran with.
      const edited = isObject(raw.metadata) && Object.hasOwn(raw.metadata, "argumentsEdited") && raw.metadata.argumentsEdited === true;
      known.call = { ...known.call, arguments: edited ? args ?? known.call.arguments : known.call.arguments ?? args, ...(isStudioAskWait(wait) ? { askWait: wait } : {}) };
    } else {
      known.finish = raw;
      const rawAsk: unknown = Object.hasOwn(call, "ask") ? call.ask : undefined;
      const outcome = isStudioAskOutcome(rawAsk) ? rawAsk : undefined;
      const ask = outcome?.runId === null && askedRunId !== undefined ? { ...outcome, runId: askedRunId } : outcome;
      const { ask: _earlier, askId: _earlierAskId, ...rest } = known.call;
      const askId = identity.toolName === "ask_agent" && ask?.open === true ? askIdOf(call) : undefined;
      const ok = toolCallOk(identity.toolName, call.ok === true,
        Object.hasOwn(identity, "result") ? identity.result : undefined, Object.hasOwn(identity, "ask") ? identity.ask : undefined);
      known.call = { ...rest, ok, result: Object.hasOwn(call, "result") ? call.result ?? null : null,
        error: typeof call.error === "string" ? call.error : null, ...(ask === undefined ? {} : { ask }), ...(askId === undefined ? {} : { askId }) };
    }
  }
}

/** Attach settlement to the row that owns the original, unmasked finish. */
function withCollects(
  calls: readonly StudioChatToolCall[], finishes: ReadonlyMap<number, JsonObject>,
  collects: ReadonlyMap<JsonObject, StudioAskCollectedBy>, secrets?: StudioSecretSet
): StudioChatToolCall[] {
  if (collects.size === 0) return [...calls];
  return calls.map((call, index) => {
    const finish = finishes.get(index);
    return finish === undefined ? call : settledAskCall(call, redactStudioValue(collects.get(finish), secrets));
  });
}

/** Pair stored results with the recorded occurrences in order for each tool and provider id. */
function toolCalls(streamed: readonly ToolOccurrence[], batches: readonly (readonly JsonValue[])[]): StudioChatToolCall[] {
  const calls = streamed.map(({ call }) => call);
  const byKey = new Map<string, { indexes: number[]; next: number }>();
  for (const [index, { id, name }] of streamed.entries()) {
    const key = callKey(id, name);
    const row = byKey.get(key);
    if (row === undefined) byKey.set(key, { indexes: [index], next: 0 }); else row.indexes.push(index);
  }
  for (const results of batches) {
    const seen = new Map<string, number>();
    for (const result of results) {
      if (!isObject(result) || typeof result.id !== "string" || typeof result.name !== "string") continue;
      const key = callKey(result.id, result.name);
      let group = byKey.get(key);
      if (group === undefined) byKey.set(key, group = { indexes: [], next: 0 });
      const occurrence = seen.get(key) ?? 0;
      seen.set(key, occurrence + 1);
      // One step's result batch can describe more calls than its events did. Across steps, a later result
      // can instead update the same recorded occurrence (for example after approval).
      if (occurrence >= group.indexes.length) group.indexes.push(calls.length);
      const index = group.indexes[Math.min(group.next++, group.indexes.length - 1)]!;
      const prior = calls[index];
      const call = prior ?? { id: result.id, name: result.name, arguments: null };
      const content = Object.hasOwn(result, "content") ? result.content ?? null : null;
      calls[index] = { ...call, ok: toolCallOk(result.name, result.ok === true, content, prior?.ask),
        result: content, error: typeof result.error === "string" ? result.error : null };
    }
  }
  return calls;
}

/** An ask may return a refusal or failure without a tool execution error. Use its recorded outcome if the result was omitted. */
function toolCallOk(name: string, ok: boolean, result: JsonValue | undefined, recordedAsk: unknown): boolean {
  if (!ok || (name !== "ask_agent" && name !== "ask_agent_result")) return ok;
  const status = askOutcome(name, result)?.status ?? (isStudioAskOutcome(recordedAsk) ? recordedAsk.status : undefined);
  return status !== "refused" && status !== "not_sent" && status !== "failed";
}

function outputTruncationOf(step: AgentWorkflowStepResult | undefined): { outputTruncation?: StudioChatOutputTruncation } {
  const output = step?.output;
  const marker = isObject(output) && Object.hasOwn(output, "outputTruncation") ? studioOutputTruncationOf(output.outputTruncation) : undefined;
  return marker === undefined ? {} : { outputTruncation: marker };
}

function errorOf(view: StudioRunView, step: AgentWorkflowStepResult | undefined): string | null {
  if (view.status !== "failed" && view.status !== "refused") return null;
  if (typeof step?.error === "string") return step.error;
  const output = view.output as { error?: unknown } | null;
  return typeof output?.error === "string" ? output.error : view.status === "refused" ? "The reply was refused." : "The reply failed.";
}

function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

function isObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
