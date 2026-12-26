// A turn's trace tree: one concern, pure. The run's event log (in seq order) folded into the tree protocol
// trace-tree.ts describes: each execution of a step, the model and tool calls made inside it, and each wait for a
// person. Steps are the run totals' rows (summary/run-totals.ts), in the same order, and a call is placed by the same
// one path (summary/call-steps.ts): under the execution of the step that made it (a call made inside a child workflow
// under the step at this level that ran the child, keeping its own node), never under a step made up for it; a call no
// step of this turn made sits at the turn's level. So each step's tokens and cost here are its totals row's and the tree
// adds up to the run line exactly. A step's input, output and error are its
// run record's; a call is whole as the Calls list folds it (node-calls.ts), content only on the local lane. Times are
// what was recorded: a step from its start to its end, a model call from when it was sent to when its answer was in, a
// tool call from its start for as long as it ran; while the run is live an open node runs to `now`. Nothing is inferred
// about liveness: an open node of a run that is not live is `interrupted`, as the totals say. A tool call a person must
// decide on has no events until it runs, so its pending interrupt stands for it under its step, `waiting` and not
// started (as the Calls list shows it, node-calls.ts), with its tag; the wait itself is the person's time. The
// turn's subagent sessions (its `studio.subagent` events, subagents/subagent-tap.ts) are folded into their own tree, with the ends that came after the attempt settled.

import type { StudioAskedBy } from "@omega/studio-protocol";
import type { AgentWorkflowStepResult, JsonObject, JsonValue } from "@omega/core";
import {
  isStudioCancelledStep, STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_SUBAGENT_EVENT_KIND, studioGeneratedTokens, studioSubagentTree,
  type StudioContentLane, type StudioCostTotals, type StudioInterruptDecision, type StudioInterruptKind, type StudioModelCall,
  type StudioNodeToolCall, type StudioRunTotals, type StudioSubagentEvent, type StudioStepTotals, type StudioTokenTotals, type StudioToolCall, type StudioTraceModelCall,
  type StudioTraceNode, type StudioTraceNodeStatus, type StudioTraceStep, type StudioTraceToolCall, type StudioTraceTree, type StudioTraceWait, type StudioAskedRun
} from "@omega/studio-protocol";
import { StudioCallSteps } from "../summary/call-steps.js";
import { graphValueOf, stepErrorOf, StudioStepMarks, wholeGraphKey } from "../summary/step-marks.js";
import { askIdOf, askSettlements, scopedToolCallKey, settledAskCall, type StudioAskCollections } from "./ask-collections.js";
import { endedToolRow, startedToolRow, type LoggedEvent } from "./node-calls.js";

/** A wait for a person as the tree reads it (an interrupt row of the run). */
export interface StudioTraceWaitInput {
  readonly id: string;
  readonly kind: StudioInterruptKind;
  readonly nodeId: string;
  readonly label: string | null;
  /** When the run began waiting. */
  readonly since: string;
  /** When it was decided or withdrawn; null while it waits. */
  readonly until: string | null;
  readonly decision: StudioInterruptDecision | null;
  readonly withdrawn: boolean;
  /** The tool call a `tool` wait asks about (its interrupt's key, tool and tag; arguments only on the local lane). */
  readonly tool?: { readonly callId: string; readonly toolName: string; readonly tag: StudioNodeToolCall["tag"]; readonly arguments: JsonObject | null };
}

export interface StudioTraceTreeInput {
  readonly runId: string;
  readonly askedBy?: StudioAskedBy;
  readonly contentLane: StudioContentLane;
  readonly events: readonly LoggedEvent[];
  /** The run record's steps (input, output, error per execution). */
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly waits: readonly StudioTraceWaitInput[];
  /** The run's totals from the same events and waits: the header and every step row. */
  readonly totals: StudioRunTotals;
  readonly now: number;
  /** Whether the price table has a price for a model now. */
  readonly pricedNow: (model: string) => boolean;
  /** Terminal subagent events that came after the attempt settled (subagents/late-events.ts), folded in after the log's. */
  readonly lateSubagents?: readonly JsonObject[];
  readonly askHistory?: StudioAskCollections;
  readonly askedRunIds?: ReadonlyMap<number, string>;
  /** Retained children bound to their pending start sequence. */
  readonly pendingAsks?: ReadonlyMap<number, NonNullable<Parameters<typeof startedToolRow>[2]>>;
  readonly earlierSends?: StudioEarlierAskSends;
  /** False: the runs of a graph's nodes come without what they were given, returned and failed with. */
  readonly graphValues?: boolean;
}

/** The send of each handle a run collects but did not send, from the nearest earlier run of the same thread and session; null when that run sent it twice. */
export type StudioEarlierAskSends = ReadonlyMap<string, { readonly callId: string; readonly agentName: string | null; readonly began: number | null } | null>;

interface Row {
  readonly nodeId: string;
  readonly unrecorded?: true;
  /** What a run of a graph's node was given, returned and failed with, from its events. */
  told?: { input?: JsonValue; output?: JsonValue; error?: string };
  readonly children: Array<{ readonly order: number; readonly node: StudioTraceNode; readonly parentOrder?: number }>;
}

const time = (iso: string | null | undefined): number => (typeof iso === "string" ? Date.parse(iso) : Number.NaN);
const iso = (ms: number): string => new Date(ms).toISOString();

export function studioTraceTree(input: StudioTraceTreeInput): StudioTraceTree {
  const { totals } = input;
  const start = time(totals.startedAt);
  const live = totals.live;
  const offset = (at: number) => (Number.isFinite(at) && Number.isFinite(start) ? Math.max(0, at - start) : null);
  const span = (from: number, to: number | null) => {
    const end = to ?? (live ? input.now : Number.NaN);
    return Number.isFinite(from) && Number.isFinite(end) ? Math.max(0, end - from) : null;
  };
  // The same rows as the totals, in the same order, each call placed by the same path (summary/call-steps.ts).
  const rows: Row[] = [];
  const placed = new StudioCallSteps<Row>();
  const marks = new StudioStepMarks();
  /** The latest run under each task of a graph: its values come beside its start and after its end. */
  const graphRows = new Map<string, Row>();
  // The calls no step of this turn made: at the turn's level.
  const loose: Row = { nodeId: "", children: [] };
  const rowFor = (event: JsonObject): Row => placed.ownerOf(event) ?? loose;
  type Collection = NonNullable<StudioTraceToolCall["collection"]>;
  const tools = new Map<string, { row: Row; index: number; call: StudioNodeToolCall; child: string | undefined; handle?: string }>();
  const sentAsks = new Map<string, { source: Collection; began: number } | null>();
  const handleKey = (run: unknown, handle: string) => `[${JSON.stringify(typeof run === "string" ? run : null)},${JSON.stringify(handle)}]`;
  const toolsByNode = new Set<string>();
  const nodeToolKey = (nodeId: string, callId: string) => `[${JSON.stringify(nodeId)},${JSON.stringify(callId)}]`;
  const settlements = askSettlements(input.events.map(({ event }) => event), input.askHistory);
  let throughSeq = 0;
  const subagentEvents: StudioSubagentEvent[] = [];
  for (const { seq, event } of input.events) {
    throughSeq = Math.max(throughSeq, seq);
    placed.see(event);
    const kind = String(event.kind);
    if (kind === STUDIO_SUBAGENT_EVENT_KIND) {
      const metadata = Object.hasOwn(event, "metadata") ? event.metadata : undefined;
      if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) subagentEvents.push(metadata as unknown as StudioSubagentEvent);
      continue;
    }
    if (!Number.isFinite(time(event.timestamp as string))) continue;
    for (const { mark, nodeId: stepNode, key } of marks.of(event)) {
      if (mark === "ended") {
        const row = graphRows.get(key), error = stepErrorOf(event);
        if (row !== undefined && error !== undefined) row.told = { ...row.told, error };
        placed.ended(key);
        continue;
      }
      // A run of a graph's node has no record of its own: Studio's record holds the graph as one step.
      const row: Row = { nodeId: stepNode, children: [], ...(key === stepNode || key === wholeGraphKey(stepNode) ? {} : { unrecorded: true as const }) };
      rows.push(row);
      placed.started(stepNode, row, key);
      if (row.unrecorded === true && input.graphValues !== false) graphRows.set(key, row);
    }
    const value = graphValueOf(event), told = value === undefined ? undefined : graphRows.get(value.key);
    if (value !== undefined && told !== undefined) {
      const { key: _key, ...values } = value;
      told.told = { ...told.told, ...values };
    }
    const nodeId = typeof event.nodeId === "string" && event.nodeId !== "" ? event.nodeId : undefined;
    if (nodeId === undefined) continue;
    const at = String(event.timestamp);
    // A call a child workflow's run made says which run (its node may share the id of the step that ran the child).
    const child = placed.nested(event) && typeof event.workflowRunId === "string" ? event.workflowRunId : undefined;
    if (kind === STUDIO_MODEL_CALL_EVENT_KIND) {
      const metadata = event.metadata as { modelCall?: StudioModelCall; parentToolCallId?: string } | undefined;
      const call = metadata?.modelCall;
      if (call === undefined) continue;
      const row = rowFor(event);
      const parentCallId = metadata !== undefined && Object.hasOwn(metadata, "parentToolCallId") ? metadata.parentToolCallId : undefined;
      const parent = typeof parentCallId === "string" ? tools.get(parentCallId) : undefined;
      const node = modelNode(call, nodeId, at, child);
      const owner = parent?.row === row ? row.children[parent.index] : undefined;
      row.children.push(owner === undefined ? { order: seq, node }
        : { order: seq, node: { ...node, parentId: owner.node.id }, parentOrder: owner.order });
    } else if (kind.startsWith("studio.tool.")) {
      const call = (event.metadata as { toolCall?: StudioToolCall } | undefined)?.toolCall;
      if (call === undefined) continue;
      const key = scopedToolCallKey(event, call.callId);
      const known = tools.get(key);
      if (kind === "studio.tool.started") {
        const row = rowFor(event);
        const folded = startedToolRow(call, at, input.pendingAsks?.get(seq));
        toolsByNode.add(nodeToolKey(nodeId, call.callId));
        const handle = call.toolName === "ask_agent_result" ? askIdOf(call) ?? askIdOf(folded.arguments) : undefined;
        tools.set(key, { row, index: row.children.length, call: folded, child, ...(handle === undefined ? {} : { handle }) });
        row.children.push({ order: seq, node: toolNode(folded, nodeId, child, collectionOf(event, handle)) });
      } else if (kind === "studio.tool.progress" && known !== undefined && call.progress !== undefined) {
        known.call = { ...known.call, progress: [...known.call.progress, call.progress as JsonValue] };
        known.row.children[known.index] = { order: known.row.children[known.index]!.order,
          node: toolNode(known.call, nodeId, known.child, collectionOf(event, known.handle)) };
      } else if (kind === "studio.tool.finished") {
        const ended = settledAskCall(endedToolRow(known?.call ?? startedToolRow(call, at), call, input.askedRunIds?.get(seq), input.contentLane === "local"), settlements.get(event));
        const handle = askIdOf(call) ?? askIdOf(call.result);
        if (call.toolName === "ask_agent" && call.ok === true && handle !== undefined && call.ask?.open === true) {
          const id = handleKey(event.workflowRunId, handle);
          const began = known === undefined ? (ended.durationMs === null ? NaN : time(at) - ended.durationMs) : time(known.call.startedAt);
          // Conflicting sends must not identify the collector's target, even if they reused the same call id.
          sentAsks.set(id, sentAsks.has(id) ? null : { source: { callId: call.callId, agentName: call.ask.agentName ?? call.ask.agentId }, began });
        }
        const startedHandle = known?.handle;
        const collection = call.toolName !== "ask_agent_result" || (startedHandle !== undefined && handle !== undefined && startedHandle !== handle)
          ? undefined : collectionOf(event, handle ?? startedHandle, call.ask?.status === "done" ? time(at) : undefined);
        if (known === undefined) {
          const row = rowFor(event);
          toolsByNode.add(nodeToolKey(nodeId, call.callId));
          tools.set(key, { row, index: row.children.length, call: ended, child });
          row.children.push({ order: seq, node: toolNode(ended, nodeId, child, collection) });
        } else {
          known.call = ended;
          known.row.children[known.index] = { order: known.row.children[known.index]!.order, node: toolNode(ended, nodeId, known.child, collection) };
        }
      }
    }
  }
  // A tool call still waiting for a person, which has not run (no event yet): under its step, after the call that asked.
  for (const wait of input.waits) {
    if (wait.kind !== "tool" || wait.until !== null || wait.tool === undefined || toolsByNode.has(nodeToolKey(wait.nodeId, wait.tool.callId))) continue;
    const pending: StudioNodeToolCall = {
      callId: wait.tool.callId, toolName: wait.tool.toolName, source: "model", tag: wait.tool.tag, status: "waiting", startedAt: null,
      durationMs: null, progress: [], error: null, arguments: wait.tool.arguments
    };
    // Only under a step that ran (a wait always follows its step's start; never a step made up for it).
    const row = placed.stepOf(wait.nodeId);
    if (row === undefined) continue;
    toolsByNode.add(nodeToolKey(wait.nodeId, pending.callId));
    row.children.push({ order: throughSeq + 1, node: { ...toolNode(pending, wait.nodeId), status: live ? "waiting" : "interrupted" } });
  }

  function modelNode(call: StudioModelCall, nodeId: string, at: string, child: string | undefined): StudioTraceModelCall {
    const from = time(call.startedAt);
    const to = time(at);
    return {
      kind: "model", id: call.callId, parentId: null, nodeId, occurrence: 1,
      status: Object.hasOwn(call, "status") && call.status === "failed" ? "failed" : "succeeded",
      startedAt: call.startedAt, endedAt: at, offsetMs: offset(from),
      durationMs: call.durationMs ?? (Number.isFinite(from) ? Math.max(0, to - from) : null),
      call, tokens: callTokens(call), cost: callCost(call, input.pricedNow), ...(child === undefined ? {} : { childRunId: child })
    };
  }
  function collectionOf(event: JsonObject, handle: string | undefined, answeredAt?: number): Collection | undefined {
    if (handle === undefined) return undefined;
    const key = handleKey(event.workflowRunId, handle);
    // A send in this run decides (a conflict included); a top-level collect of a handle this run did not send takes the earlier run's send.
    const sent = sentAsks.has(key) ? sentAsks.get(key) : placed.nested(event) ? undefined : earlier(handle);
    if (sent == null) return undefined;
    const elapsed = answeredAt === undefined ? NaN : answeredAt - sent.began;
    return Number.isFinite(elapsed) && elapsed >= 0 ? { ...sent.source, afterMs: elapsed } : sent.source;
  }

  function earlier(handle: string): { source: Collection; began: number } | null | undefined {
    const sent = input.earlierSends?.get(handle);
    return sent == null ? sent : { source: { callId: sent.callId, agentName: sent.agentName }, began: sent.began ?? NaN };
  }

  function toolNode(call: StudioNodeToolCall, nodeId: string, child?: string | undefined, collection?: Collection): StudioTraceToolCall {
    const from = time(call.startedAt);
    const ended = call.status !== "running" && call.durationMs !== null && Number.isFinite(from) ? from + call.durationMs : null;
    const status: StudioTraceNodeStatus = call.status === "running" && !live ? "interrupted" : call.status;
    return {
      kind: "tool", id: `tool:${call.callId}`, parentId: null, nodeId, occurrence: 1, status,
      startedAt: call.startedAt, endedAt: ended === null ? null : iso(ended), offsetMs: offset(from),
      durationMs: call.durationMs ?? (status === "running" ? span(from, null) : null), call,
      ...(child === undefined ? {} : { childRunId: child }), ...(collection === undefined ? {} : { collection })
    };
  }

  const records = recordsByNode(input.steps);
  const used = new Set<AgentWorkflowStepResult>();
  const nodes: StudioTraceNode[] = [];
  const top: Array<{ readonly at: number; readonly order: number; readonly nodes: StudioTraceNode[] }> = [];
  rows.forEach((row, index) => {
    const totalsRow = alignedRow(totals.steps, index, row.nodeId);
    const step = stepNode(totalsRow, row.nodeId, row.unrecorded === true ? NO_RECORDS : records, used, offset, span, row.told);
    top.push({ at: startOf(step), order: index, nodes: [step, ...orderedCalls(row, step)] });
  });
  // A call no step of this turn made: its own node at the turn's level, in the order it began.
  for (const [index, group] of orderedCallGroups(loose).entries()) {
    top.push({ at: startOf(group[0]!), order: rows.length + input.waits.length + index, nodes: group });
  }
  input.waits.forEach((wait, index) => {
    const from = time(wait.since);
    const to = wait.until === null ? null : time(wait.until);
    const node: StudioTraceWait = {
      kind: "wait", id: `wait:${wait.id}`, parentId: null, nodeId: wait.nodeId, occurrence: 1,
      status: wait.until === null ? (live ? "waiting" : "interrupted") : "waited",
      startedAt: Number.isFinite(from) ? wait.since : null, endedAt: wait.until, offsetMs: offset(from), durationMs: span(from, to),
      waitKind: wait.kind, label: wait.label, decision: wait.decision, withdrawn: wait.withdrawn, ...(wait.tool === undefined ? {} : { callId: wait.tool.callId })
    };
    top.push({ at: startOf(node), order: rows.length + index, nodes: [node] });
  });
  top.sort((a, b) => (a.at - b.at) || (a.order - b.order));
  for (const group of top) nodes.push(...group.nodes);
  disambiguateToolIds(nodes);
  return {
    runId: input.runId, status: totals.status, live, contentLane: input.contentLane, throughSeq,
    startedAt: totals.startedAt, endedAt: totals.endedAt, wallMs: totals.wallMs, agentMs: totals.agentMs, humanWaitMs: totals.humanWaitMs,
    idleMs: totals.idleMs, modelCalls: totals.modelCalls, toolCalls: totals.toolCalls, tokens: totals.tokens, cost: totals.cost, nodes,
    subagents: studioSubagentTree([...subagentEvents, ...(input.lateSubagents ?? []) as unknown as StudioSubagentEvent[]], live),
    askedRuns: askedRuns(nodes), ...(input.askedBy === undefined ? {} : { askedBy: input.askedBy })
  };
}

/** Calls sort by start within their parent; an agent tool is followed by its child model calls. */
function orderedCallGroups(row: Row): StudioTraceNode[][] {
  const ordered = [...row.children].sort((a, b) => (startOf(a.node) - startOf(b.node)) || (a.order - b.order));
  const children = new Map<number, StudioTraceNode[]>();
  for (const { node, parentOrder } of ordered) {
    if (parentOrder === undefined) continue;
    const group = children.get(parentOrder) ?? [];
    group.push(node);
    children.set(parentOrder, group);
  }
  return ordered.flatMap(({ node, order, parentOrder }) => parentOrder === undefined ? [[node, ...(children.get(order) ?? [])]] : []);
}

function orderedCalls(row: Row, step: StudioTraceStep): StudioTraceNode[] {
  return orderedCallGroups(row).flatMap((group) => group.map((node) => ({
    ...node, parentId: node.parentId ?? step.id, occurrence: step.occurrence
  })));
}

// Preserve ordinary trace IDs; disambiguate rows when distinct tool calls share a model call ID.
function disambiguateToolIds(nodes: StudioTraceNode[]): void {
  const used = new Set(nodes.filter((node) => node.kind !== "tool").map(({ id }) => id));
  const reserved = new Set(nodes.map(({ id }) => id));
  for (const [index, node] of nodes.entries()) {
    if (node.kind !== "tool") continue;
    if (!used.has(node.id)) { used.add(node.id); continue; }
    let suffix = index;
    let id: string;
    do { id = `${node.id}:${suffix++}`; } while (reserved.has(id));
    reserved.add(id);
    nodes[index] = { ...node, id };
  }
}

/**
 * A collector can update an ask outcome, but the link belongs to the call that sent the ask.
 */
function askedRuns(nodes: readonly StudioTraceNode[]): StudioAskedRun[] {
  const sent = new Map<string, StudioAskedRun>();
  for (const node of nodes) {
    if (node.kind !== "tool" || node.call.toolName !== "ask_agent") continue;
    const { call } = node;
    const ask = Object.hasOwn(call, "ask") ? call.ask : undefined;
    const runId = ask?.runId ?? (Object.hasOwn(call, "askedRunId") ? call.askedRunId : undefined);
    if (ask?.status === "refused") {
      const refId = typeof runId === "string" && runId !== "" ? runId : `refused:${call.callId}`;
      sent.set(refId, {
        callId: call.callId, askCallId: call.callId, toolName: call.toolName, runId: refId, toRunId: refId,
        agentId: ask.agentId ?? null, agentName: ask.agentName ?? null, status: "refused"
      });
      continue;
    }
    if (typeof runId !== "string" || runId === "" || ask?.status === "not_sent") continue;
    const pendingAgent = Object.hasOwn(call, "askedAgentId") ? call.askedAgentId : undefined;
    if (ask === undefined && (node.status !== "running" || pendingAgent === undefined)) continue;
    const by = ask !== undefined && Object.hasOwn(ask, "collectedBy") ? ask.collectedBy : undefined;
    const collectedStatus = by !== undefined && Object.hasOwn(by, "status") ? by.status : undefined;
    sent.set(runId, { callId: call.callId, askCallId: call.callId, toolName: call.toolName, runId, toRunId: runId,
      agentId: ask?.agentId ?? pendingAgent ?? null, agentName: ask?.agentName ?? null, status: collectedStatus ?? ask?.status ?? "running" });
  }
  return [...sent.values()];
}

/** Sort untimed model calls by their recorded completion, without inventing a start time. */
function startOf(node: StudioTraceNode): number {
  const at = time(node.startedAt ?? (node.kind === "model" ? node.endedAt : null));
  return Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
}

/** The totals row at `index`, which the same fold made for the same node; by node and position when it is not. */
function alignedRow(steps: readonly StudioStepTotals[], index: number, nodeId: string): StudioStepTotals | undefined {
  const at = steps[index];
  return at !== undefined && at.nodeId === nodeId ? at : undefined;
}

function recordsByNode(steps: readonly AgentWorkflowStepResult[]): Map<string, AgentWorkflowStepResult[]> {
  const byNode = new Map<string, AgentWorkflowStepResult[]>();
  for (const step of steps) byNode.set(step.nodeId, [...(byNode.get(step.nodeId) ?? []), step]);
  return byNode;
}

/** The record of a step's execution: the node's record that started when it did (within 50 ms), else its next unused one. */
function recordOf(
  nodeId: string, startedAt: string | null, records: ReadonlyMap<string, AgentWorkflowStepResult[]>, used: Set<AgentWorkflowStepResult>
): AgentWorkflowStepResult | undefined {
  const mine = (records.get(nodeId) ?? []).filter((record) => !used.has(record));
  const at = time(startedAt);
  const match = (Number.isFinite(at) ? mine.find((record) => Math.abs(time(record.startedAt) - at) <= 50) : undefined) ?? mine[0];
  if (match !== undefined) used.add(match);
  return match;
}

const NO_RECORDS: ReadonlyMap<string, AgentWorkflowStepResult[]> = new Map();

const STEP_STATUS: Readonly<Record<StudioStepTotals["status"], StudioTraceNodeStatus>> = {
  running: "running", succeeded: "succeeded", failed: "failed", waiting: "waiting", interrupted: "interrupted"
};

function stepNode(
  row: StudioStepTotals | undefined, nodeId: string, records: ReadonlyMap<string, AgentWorkflowStepResult[]>, used: Set<AgentWorkflowStepResult>,
  offset: (at: number) => number | null, span: (from: number, to: number | null) => number | null,
  told: Row["told"] = {}
): StudioTraceStep {
  const occurrence = row?.occurrence ?? 1;
  const startedAt = row?.startedAt ?? null;
  const record = recordOf(nodeId, startedAt, records, used);
  const from = time(startedAt);
  const status: StudioTraceNodeStatus = isStudioCancelledStep(record) ? "cancelled" : STEP_STATUS[row?.status ?? "interrupted"];
  return {
    kind: "step", id: `step:${nodeId}:${occurrence}`, parentId: null, nodeId, occurrence, status,
    startedAt, endedAt: row?.endedAt ?? null, offsetMs: offset(from), durationMs: span(from, row?.endedAt == null ? null : time(row.endedAt)),
    nodeKind: typeof record?.kind === "string" ? record.kind : null,
    input: record === undefined ? told.input ?? null : jsonOf(record.input), output: record?.output === undefined ? told.output ?? null : jsonOf(record.output),
    error: record?.status === "failed" ? record.error ?? null : told.error ?? null,
    agentMs: row?.agentMs ?? null, humanWaitMs: row?.humanWaitMs ?? 0, modelCalls: row?.modelCalls ?? 0, toolCalls: row?.toolCalls ?? 0,
    tokens: row?.tokens ?? { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
    cost: row?.cost ?? { usd: null, pricedCalls: 0, unpriced: [] }
  };
}

/** A record's value as JSON (content parts are JSON objects too). */
function jsonOf(value: unknown): JsonValue {
  return (value ?? null) as JsonValue;
}

/** One call's tokens in the totals' shape (thinking apart from the answer's tokens, as the run line counts them). */
export function callTokens(call: StudioModelCall): StudioTokenTotals {
  const usage = call.usage;
  if (usage === null) return { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
  const reasoning = usage.reasoningTokens ?? 0;
  return {
    input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0, reasoning,
    total: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + reasoning, reportedCalls: 1
  };
}

/** One call's cost in the totals' shape: priced, or not priced and why (no price for the model, or no token counts). */
export function callCost(call: StudioModelCall, pricedNow: (model: string) => boolean): StudioCostTotals {
  if (call.costUsd !== null) return { usd: call.costUsd, pricedCalls: 1, unpriced: [] };
  const usage = call.usage;
  const reason = usage === null || usage.inputTokens === null || studioGeneratedTokens(usage) === null ? "no-usage" : "no-price";
  return { usd: null, pricedCalls: 0, unpriced: [{ model: call.model, calls: 1, reason, pricedNow: pricedNow(call.model) }] };
}

