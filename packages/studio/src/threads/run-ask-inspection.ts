import {
  collectedResult, isJsonObject, isStudioAskOutcome, type JsonObject, type JsonValue, type StudioAskCollectedBy, type StudioRunAskCall, type StudioRunPendingAsk, type StudioRunView
} from "@omega/studio-protocol";
import { askIdOf, askSettlements, scopedToolCallKey, settledAskCall, toolFinish } from "../calls/ask-collections.js";
import { readAskCollections } from "../calls/read-ask-collections.js";
import type { StudioServerState } from "../routes/route.js";
import type { StudioAskedRunRecord } from "../runs/asked-run-store.js";
import type { StudioLoggedEvent } from "../runs/event-log.js";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const askTool = (tool: unknown): tool is StudioRunAskCall["toolName"] => tool === "ask_agent" || tool === "ask_agent_result";
// Serialize strings individually so an inherited toJSON cannot collapse distinct scopes.
const resultKey = (nodeId: string, callId: string, tool: string, handle: string) =>
  `[${JSON.stringify(nodeId)},${JSON.stringify(callId)},${JSON.stringify(tool)},${JSON.stringify(handle)}]`;

function isRootEvent(event: JsonObject): boolean {
  const path = own(event, "path");
  return path === undefined || (Array.isArray(path) && path.length === 0);
}

interface PendingStart { readonly event: JsonObject; readonly callId: string; readonly at: number; readonly ambiguous: boolean }

function pendingStarts(events: readonly JsonObject[], executionId: string): readonly PendingStart[] {
  const starts = new Map<string, PendingStart>();
  const ambiguous = new Set<string>();
  for (const event of events) {
    if (own(event, "workflowRunId") !== executionId) continue;
    if (own(event, "kind") === "studio.tool.started") {
      const metadata = own(event, "metadata");
      const call = isObject(metadata) ? own(metadata, "toolCall") : undefined;
      if (!isObject(call) || own(call, "toolName") !== "ask_agent") continue;
      const callId = own(call, "callId"), at = own(event, "timestamp");
      if (typeof callId === "string" && callId !== "" && typeof at === "string") {
        const key = scopedToolCallKey(event, callId);
        if (starts.has(key)) ambiguous.add(key);
        starts.set(key, { event, callId, at: Date.parse(at), ambiguous: ambiguous.has(key) });
      }
    } else {
      const call = toolFinish(event);
      const callId = call === undefined || own(call, "toolName") !== "ask_agent" ? undefined : own(call, "callId");
      if (typeof callId === "string") starts.delete(scopedToolCallKey(event, callId));
    }
  }
  return [...starts.values()];
}

function runAskEvents(run: StudioRunView, events: readonly JsonObject[], local: boolean, activeExecutionId?: string) {
  // Queued runs and resumed attempts can have an execution id distinct from the durable id. The selected
  // log's top-level starts establish those scopes; child events and other runs' finishes do not.
  const executionIds = new Set([run.id, activeExecutionId]);
  let latestExecutionId = run.id;
  for (const event of events) {
    const id = own(event, "workflowRunId");
    if (own(event, "kind") === "workflow.started" && own(event, "workflowId") === run.workflowId && typeof id === "string" && isRootEvent(event)) {
      executionIds.add(id);
      latestExecutionId = id;
    }
  }
  const scoped = events.flatMap((event) => {
    const runId = own(event, "workflowRunId"), nodeId = own(event, "nodeId");
    if (typeof runId !== "string" || !executionIds.has(runId) || own(event, "workflowId") !== run.workflowId || typeof nodeId !== "string" || nodeId === "" || !isRootEvent(event)) return [];
    return [{ event, nodeId }];
  });
  const finishes = scoped.flatMap(({ event, nodeId }) => {
    const call = toolFinish(event);
    if (call === undefined || own(call, "ok") !== true || own(call, "ran") === false) return [];
    const callId = own(call, "callId"), toolName = own(call, "toolName"), ask = own(call, "ask"), result = own(call, "result");
    if (typeof callId !== "string" || callId === "" || !askTool(toolName) || !isStudioAskOutcome(ask)) return [];
    const recorded = askIdOf(call), embedded = askIdOf(result);
    if (recorded !== undefined && embedded !== undefined && recorded !== embedded) return [];
    const askId = local && toolName === "ask_agent" && ask.open && embedded === undefined ? recorded : undefined;
    const row: StudioRunAskCall = { callId, toolName, ask, ...(askId === undefined ? {} : { askId }), ...(local && isJsonObject(result) ? { result } : {}) };
    return [{ event, nodeId, row, handle: recorded ?? embedded }];
  });
  const starts = run.status === "running" ? pendingStarts(scoped.map(({ event }) => event), activeExecutionId ?? latestExecutionId) : [];
  return { finishes, starts };
}

function matchAskedRuns(runId: string, { finishes, starts }: ReturnType<typeof runAskEvents>, allChildren: readonly StudioAskedRunRecord[]) {
  const children = allChildren.filter((child) => child.askedBy.runId === runId);
  const byHandle = new Map(children.map((child) => [child.askId, child] as const));
  const links = new Map<JsonObject, string>();
  const finishedIds = new Set<string>();
  for (const { event, row, handle } of finishes) {
    if (row.ask.runId !== null) finishedIds.add(row.ask.runId);
    if (row.toolName !== "ask_agent" || row.ask.runId !== null || row.ask.status === "refused" || row.ask.status === "not_sent" || handle === undefined) continue;
    // A call ID can be reused. Once a finish identifies its handle, use it to bind the link to that finish alone.
    const child = byHandle.get(handle);
    if (child?.askedBy.callId !== row.callId) continue;
    links.set(event, child.id);
    finishedIds.add(child.id);
  }
  const callCounts = new Map<string, number>();
  for (const { callId } of starts) callCounts.set(callId, (callCounts.get(callId) ?? 0) + 1);
  const pending = starts.map(({ event, callId, at, ambiguous }) => {
    // Before a finish carries the handle, join using the retained child's backlink to this run and call.
    // If multiple starts or children could match, show the sending call without assigning a child.
    const matches = !ambiguous && callCounts.get(callId) === 1 ? children.filter((child) => child.askedBy.callId === callId &&
      !finishedIds.has(child.id) && Date.parse(child.startedAt) >= at) : [];
    return { event, callId, child: matches.length === 1 ? matches[0] : undefined };
  });
  return { links, pending };
}

/** Retained children bound to exact pending start events, before a tool result identifies the handle. */
export function pendingAskedRuns(run: StudioRunView, logged: readonly StudioLoggedEvent[], children: readonly StudioAskedRunRecord[], activeExecutionId?: string): ReadonlyMap<number, StudioAskedRunRecord> {
  if (run.status !== "running" || children.length === 0) return new Map();
  const { pending } = matchAskedRuns(run.id, runAskEvents(run, logged.map(({ event }) => event), false, activeExecutionId), children);
  const byEvent = new Map(pending.map(({ event, child }) => [event, child]));
  return new Map(logged.flatMap(({ seq, event }) => {
    const child = byEvent.get(event);
    return child === undefined ? [] : [[seq, child]];
  }));
}

/** Ask facts for an inspection response, without changing the execution log, model history or planning state. */
export async function projectRunAsks(
  state: StudioServerState, run: StudioRunView, events: readonly JsonObject[], activeExecutionId?: string, givenChildren?: readonly StudioAskedRunRecord[]
): Promise<StudioRunView> {
  const facts = runAskEvents(run, events, state.calls.contentLane === "local", activeExecutionId);
  const { finishes, starts } = facts;
  if (finishes.length === 0 && starts.length === 0) return run;
  const children = givenChildren ?? await state.devStore.askedRuns?.children(run.id) ?? [];
  const { links, pending } = matchAskedRuns(run.id, facts, children);
  const pendingAsks: StudioRunPendingAsk[] = pending.map(({ callId, child }) => ({ callId, agentId: child?.agentId ?? null, runId: child?.id ?? null }));
  const view = pendingAsks.length === 0 ? run : { ...run, pendingAsks };
  if (finishes.length === 0) return view;

  const ownEvents = finishes.map(({ event }) => event);
  const history = await readAskCollections(state, run, ownEvents.map((event) => ({ event })));
  const settled = askSettlements(ownEvents, history);
  const senders = new Set<string>(), ambiguous = new Set<string>();
  for (const { row, handle } of finishes) {
    if (row.toolName !== "ask_agent" || handle === undefined) continue;
    if (senders.has(handle)) ambiguous.add(handle);
    senders.add(handle);
  }

  // Raw copies lack an execution id. Within the selected run, match by node, tool call, name and handle,
  // and only if there is one finish that could have produced that copy.
  const byResult = new Map<string, StudioAskCollectedBy | undefined>();
  const askCalls = finishes.map(({ event, nodeId, row, handle }) => {
    const by = handle !== undefined && ambiguous.has(handle) ? undefined : settled.get(event);
    if (handle !== undefined && own(event, "nodeKind") === "agent") {
      const key = resultKey(nodeId, row.callId, row.toolName, handle);
      byResult.set(key, byResult.has(key) ? undefined : by);
    }
    const settledRow = settledAskCall(row, by);
    const runId = handle !== undefined && ambiguous.has(handle) ? undefined : links.get(event);
    return runId === undefined ? settledRow : { ...settledRow, ask: { ...settledRow.ask, runId } };
  });
  if (![...byResult.values()].some((by) => by !== undefined)) return { ...view, askCalls };

  // These are the slots core fills with agent tool results, not arbitrary data that happens to look like a result.
  const outputOf = (output: unknown, nodeId: string): JsonObject | undefined => {
    if (!isObject(output)) return undefined;
    const tools = own(output, "toolResults");
    if (!Array.isArray(tools)) return undefined;
    const projected = tools.map((tool): JsonValue => {
      if (!isObject(tool) || own(tool, "ok") !== true) return tool;
      const callId = own(tool, "id"), toolName = own(tool, "name"), content = own(tool, "content"), handle = askIdOf(content);
      if (typeof callId !== "string" || !askTool(toolName) || content === undefined || handle === undefined) return tool;
      const result = collectedResult(content, byResult.get(resultKey(nodeId, callId, toolName, handle)));
      return result === content ? tool : { ...tool, content: result };
    });
    return projected.some((tool, i) => tool !== tools[i]) ? { ...output, toolResults: projected } : undefined;
  };
  const steps = run.steps.map((step) => {
    const output = step.kind === "agent" ? outputOf(step.output, step.nodeId) : undefined;
    return output === undefined ? step : { ...step, output };
  });
  const checkpoints = run.checkpoints.map((checkpoint) => {
    const { state: snapshot } = checkpoint, nodes = own(snapshot, "nodes"), recordedSteps = own(snapshot, "steps");
    let projectedNodes: Record<string, JsonValue> | undefined;
    if (isObject(nodes)) {
      for (const [nodeId, output] of Object.entries(nodes)) {
        const projected = outputOf(output, nodeId);
        if (projected !== undefined) { projectedNodes ??= { ...nodes }; projectedNodes[nodeId] = projected; }
      }
    }
    const projectedSteps = Array.isArray(recordedSteps) ? recordedSteps.map((step): JsonValue => {
      if (!isObject(step) || own(step, "kind") !== "agent") return step;
      const nodeId = own(step, "nodeId");
      const output = typeof nodeId === "string" ? outputOf(own(step, "output"), nodeId) : undefined;
      return output === undefined ? step : { ...step, output };
    }) : undefined;
    const changedSteps = projectedSteps !== undefined && Array.isArray(recordedSteps) && projectedSteps.some((step, i) => step !== recordedSteps[i]);
    if (projectedNodes === undefined && !changedSteps) return checkpoint;
    return { ...checkpoint, state: { ...snapshot, ...(projectedNodes === undefined ? {} : { nodes: projectedNodes }), ...(changedSteps ? { steps: projectedSteps } : {}) } };
  });
  return { ...view, steps, checkpoints, askCalls };
}
