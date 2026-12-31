import type { JsonObject } from "@omega/core";
import { isStudioAskOutcome, StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { StudioRunIndexEntry } from "../runs/run-index.js";
import { StudioCallSteps } from "../summary/call-steps.js";
import { askIdOf, openAskCallOf, scopedToolCallKey, StudioAskCollections, toolFinish } from "./ask-collections.js";
import type { LoggedEvent } from "./node-calls.js";
import type { StudioEarlierAskSends } from "./trace-tree.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { recordedStudioAskPrincipal } from "../runs/ask-handle-scope.js";

/** Group runs already linked to one recorded thread. Native collection evidence uses the server binding. */
export async function askSessionOf(state: StudioServerState, row: Pick<StudioRunIndexEntry, "id" | "workflow" | "workflowId" | "input">): Promise<string | undefined> {
  if (!isOmegaAgentWorkflow(row.workflow)) {
    const principal = await recordedStudioAskPrincipal(state, row.id);
    return principal === undefined ? undefined : JSON.stringify([row.workflowId, principal]);
  }
  const { input } = row;
  const scope = (key: "sessionId" | "userId" | "orgId" | "workspaceId") => Object.hasOwn(input, key) ? input[key] : undefined;
  const session = scope("sessionId");
  return session === undefined ? undefined : JSON.stringify([row.workflowId, session, scope("userId"), scope("orgId"), scope("workspaceId")]);
}

// At most 20 peer event logs per view read, even for a handle left open in a long thread.
const MAX_PEER_LOGS = 20;

/** Read collection evidence from local events and later runs in the same thread and session. */
export async function readAskCollections(state: StudioServerState, run: StudioRunView, logged: readonly Pick<LoggedEvent, "event">[]): Promise<StudioAskCollections | undefined> {
  const own = logged.map(({ event }) => event);
  if (!own.some((event) => openAskCallOf(event) !== undefined)) return undefined;
  const history = new StudioAskCollections();
  history.add(own);
  if (run.threadId === null) return history;
  const local = history.forRun(own);
  const unresolved = new Set<string>();
  for (const event of own) {
    const id = openAskCallOf(event)?.askId;
    if (id !== undefined && !local.has(event)) unresolved.add(id);
  }
  if (unresolved.size === 0) return history;

  const { runStore: { index, events }, threads, records, runStoreExternal } = state.devStore;
  const row = await index.get(run.id);
  if (row === undefined) return history;
  const session = await askSessionOf(state, row);
  const started = Date.parse(row.startedAt);
  if (session === undefined || !Number.isFinite(started)) return history;
  const related = runStoreExternal ? await records.threads.runsOf(run.threadId) : threads.runsOf(run.threadId);
  const asking = related.indexOf(run.id);
  if (asking < 0) return history;
  let read = 0;
  for (let i = asking + 1; i < related.length && read < MAX_PEER_LOGS; i++) {
    const id = related[i]!;
    const other = await index.get(id);
    if (other === undefined || other.workflowId !== row.workflowId || await askSessionOf(state, other) !== session) continue;
    const peerStarted = Date.parse(other.startedAt);
    if (!(peerStarted > started)) continue;
    // Check overlapping runs: their collections can finish before those in an earlier-starting run.
    if ([...unresolved].every((handle) => history.settledBy(handle, peerStarted))) break;
    if (!await readable(state, id)) continue;
    read++;
    history.add((await events.list(id)).map(({ event }) => event), unresolved);
  }
  return history;
}

/** Whether a peer run's events may be read: a run whose storage is unavailable (409) is skipped, any other error thrown. */
async function readable(state: StudioServerState, id: string): Promise<boolean> {
  try { await state.masks?.checkRun(id, state.reads.registry.active.has(id)); }
  catch (error) {
    if (error instanceof StudioProtocolError && error.code === "storage_unavailable" && error.status === 409) return false;
    throw error;
  }
  return true;
}

/** Read the send of each handle a run collects but did not send, from the nearest earlier run in the same thread and session. */
export async function readEarlierAskSends(state: StudioServerState, run: StudioRunView, logged: readonly Pick<LoggedEvent, "event">[]): Promise<StudioEarlierAskSends | undefined> {
  const wanted = collectedNotSent(logged.map(({ event }) => event));
  if (wanted.size === 0 || run.threadId === null) return undefined;

  const { runStore: { index, events }, threads, records, runStoreExternal } = state.devStore;
  const row = await index.get(run.id);
  if (row === undefined) return undefined;
  const session = await askSessionOf(state, row);
  const started = Date.parse(row.startedAt);
  if (session === undefined || !Number.isFinite(started)) return undefined;
  const related = runStoreExternal ? await records.threads.runsOf(run.threadId) : threads.runsOf(run.threadId);
  const collecting = related.indexOf(run.id);
  if (collecting < 0) return undefined;
  const sends = new Map<string, EarlierSend | null>();
  let read = 0;
  for (let i = collecting - 1; i >= 0 && read < MAX_PEER_LOGS && sends.size < wanted.size; i--) {
    const id = related[i]!;
    const other = await index.get(id);
    if (other === undefined || other.workflowId !== row.workflowId || await askSessionOf(state, other) !== session) continue;
    if (!(Date.parse(other.startedAt) < started)) continue;
    if (!await readable(state, id)) continue;
    read++;
    // The nearest earlier run that sent a handle decides it; farther runs are not consulted for that handle.
    for (const [handle, send] of sendsIn((await events.list(id)).map(({ event }) => event), wanted, sends)) sends.set(handle, send);
  }
  return sends;
}

type EarlierSend = NonNullable<ReturnType<StudioEarlierAskSends["get"]>>;

function fieldOf(value: JsonObject, field: string): unknown {
  return Object.hasOwn(value, field) ? value[field] : undefined;
}

function toolStart(event: JsonObject): JsonObject | undefined {
  if (fieldOf(event, "kind") !== "studio.tool.started") return undefined;
  const metadata = fieldOf(event, "metadata");
  const call = isObject(metadata) ? fieldOf(metadata, "toolCall") : undefined;
  return isObject(call) ? call : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An event is at the top level of its run's log by the rule the turn's calls are placed with (summary/call-steps.ts). */
function topLevelOf(events: readonly JsonObject[]): (event: JsonObject) => boolean {
  const steps = new StudioCallSteps<never>();
  for (const event of events) steps.see(event);
  return (event) => !steps.nested(event);
}

/** The handles a run's top-level calls collect, less every handle an open send of this run carries. */
function collectedNotSent(events: readonly JsonObject[]): Set<string> {
  const topLevel = topLevelOf(events);
  const wanted = new Set<string>();
  const sent = new Set<string>();
  for (const event of events) {
    const open = openAskCallOf(event);
    if (open?.tool === "ask_agent" && open.askId !== undefined) sent.add(open.askId);
    if (!topLevel(event)) continue;
    const finished = toolFinish(event);
    const begun = toolStart(event);
    const handle = finished !== undefined
      ? fieldOf(finished, "toolName") === "ask_agent_result" && isStudioAskOutcome(fieldOf(finished, "ask")) ? askIdOf(finished) ?? askIdOf(fieldOf(finished, "result")) : undefined
      : begun !== undefined && fieldOf(begun, "toolName") === "ask_agent_result" ? askIdOf(begun) ?? askIdOf(fieldOf(begun, "arguments")) : undefined;
    if (handle !== undefined) wanted.add(handle);
  }
  for (const handle of sent) wanted.delete(handle);
  return wanted;
}

/** The top-level sends of still-undecided wanted handles in one run's log; a handle sent more than once there is null. */
function sendsIn(events: readonly JsonObject[], wanted: ReadonlySet<string>, decided: ReadonlyMap<string, unknown>): Map<string, EarlierSend | null> {
  const topLevel = topLevelOf(events);
  const candidates = new Map<string, JsonObject[]>();
  for (const event of events) {
    const open = openAskCallOf(event);
    if (open?.tool !== "ask_agent" || open.askId === undefined || !wanted.has(open.askId) || decided.has(open.askId) || !topLevel(event)) continue;
    candidates.set(open.askId, [...(candidates.get(open.askId) ?? []), event]);
  }
  const found = new Map<string, EarlierSend | null>();
  // As the trace tree does for sends in one run: a second send of a handle leaves it unmatched, even under the same call id.
  for (const [handle, [send, ...more]] of candidates) found.set(handle, more.length > 0 ? null : sendOf(events, send!));
  return found;
}

function sendOf(events: readonly JsonObject[], send: JsonObject): EarlierSend {
  const call = toolFinish(send)!;
  const callId = fieldOf(call, "callId") as string;
  const ask = fieldOf(call, "ask");
  const agentName = isStudioAskOutcome(ask) ? ask.agentName ?? ask.agentId ?? null : null;
  const key = scopedToolCallKey(send, callId);
  let startedAt = NaN;
  for (const event of events) {
    if (event === send) break;
    const begun = toolStart(event);
    const timestamp = fieldOf(event, "timestamp");
    const begunAt = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
    // As the trace tree does, a start whose time cannot be read is passed over.
    if (begun !== undefined && fieldOf(begun, "callId") === callId && scopedToolCallKey(event, callId) === key && Number.isFinite(begunAt)) startedAt = begunAt;
  }
  if (Number.isFinite(startedAt)) return { callId, agentName, began: startedAt };
  const timestamp = fieldOf(send, "timestamp");
  const finishedAt = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const durationMs = fieldOf(call, "durationMs");
  // A missing duration is not taken as zero: the start is then unknown.
  const began = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 && Number.isFinite(finishedAt) ? finishedAt - durationMs : null;
  return { callId, agentName, began };
}
