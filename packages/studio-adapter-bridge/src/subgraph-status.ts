// Live status of a Python LangGraph entry's subgraphs: one concern. The process sends `task` frames (protocol.ts
// BridgeTaskFrame) for the root graph and for every DRAWN subgraph group; this module turns them into the Studio events
// a native Omega Agents run gives (`studio.subgraph` under a namespace, a root `workflow.step.*`) and into the saved tree
// `state.bridge.subgraphStatus` a paused or finished run keeps. Studio identity is always node names: a segment is
// `name[k]`, with `k` the task's Send index (the process sends it, `index`; 0 for a plain subgraph node), so the same task
// has the same namespace on a resume, a replay and a fork. Task ids appear only in metadata and in the hashed child run id.
// Status is best effort and structural: no task input or result is ever carried, and error text only on the content lane.

import { createHash } from "node:crypto";
import type { AgentWorkflowStepResult, AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { STUDIO_GRAPH_NAMESPACE_SEPARATOR, STUDIO_SUBGRAPH_EVENT_KIND } from "@omega/studio-protocol";
import { BRIDGE_TASK_NAMESPACE_DEPTH, boundedLine, type BridgeTaskFrame } from "./protocol.js";

/** The `metadata.source` of every event this module emits (frames.ts leaves them out of the mode streams). */
export const SUBGRAPH_STATUS_SOURCE = "langgraph-task-status";
export const SUBGRAPH_STATUS_SCHEMA = "langgraph-subgraph-status/1";
/** At most this many saved runs and steps; past either the shallowest rows are kept and `truncated` is set. */
export const SUBGRAPH_STATUS_RUNS_MAX = 64;
export const SUBGRAPH_STATUS_STEPS_MAX = 200;

const CANCELLED = "The run was cancelled.";
const FAILED = "The node failed.";

type Status = "succeeded" | "failed" | "waiting" | "cancelled";
type StartFrame = Extract<BridgeTaskFrame, { phase: "start" }>;
type ResultFrame = Extract<BridgeTaskFrame, { phase: "result" }>;

interface Step { readonly nodeId: string; status: Status; readonly superstep: number }
interface Child {
  readonly raw: readonly string[];
  readonly studio: readonly string[];
  readonly checkpointNs: string;
  readonly group: string;
  readonly runId: string;
  readonly parentRunId: string;
  readonly parentNodeId: string;
  readonly index: number;
  readonly taskId: string;
  readonly order: number;
  status: Status | "running";
  steps: Step[];
  /** Task id -> node name, for tasks of this child that started and have no result yet. */
  readonly open: Map<string, { name: string; step: number }>;
  pauseCheckpointId?: string;
  /** The last node of the saved row this call restarted from: shown running until the restarted call's result. */
  replay?: Step;
  closed: boolean;
}

export interface SubgraphStatusOptions {
  readonly runId: string;
  readonly superstep: number;
  readonly contentLane: boolean;
  /** Values hidden from any text shown (bridge.env values, the token): task error text is scrubbed of them before it is emitted. */
  readonly hidden?: readonly string[];
  /** The ids of the entry's described topology groups (`review`, `review:draft`). */
  readonly groups: ReadonlySet<string>;
  readonly emit: (kind: string, fields: Partial<AgentWorkflowStreamEvent>) => Promise<void>;
  /** `state.bridge.subgraphStatus` of the checkpoint a resume continues, if any. */
  readonly resumedFrom?: unknown;
  /** The id of the checkpoint a resume continues (the pause), carried by every call LangGraph restarts on that resume. */
  readonly resumedCheckpointId?: string;
}

/** The ids of every group the entry's described topology draws, at any depth. */
export function drawnGroupIds(graph: JsonObject | undefined): Set<string> {
  const found = new Set<string>();
  const walk = (groups: unknown, depth: number): void => {
    if (!Array.isArray(groups) || depth > BRIDGE_TASK_NAMESPACE_DEPTH) return;
    for (const group of groups) {
      if (isObject(group) && typeof group.id === "string") {
        found.add(group.id);
        walk(group.groups, depth + 1);
      }
    }
  };
  if (graph !== undefined) walk(graph.groups, 1);
  return found;
}

export class SubgraphStatus {
  private readonly children = new Map<string, Child>();
  private readonly ordinals = new Map<string, number>();
  /** The saved rows by Studio namespace: this run's children, over the inherited rows of a resumed run. */
  private readonly rows = new Map<string, Child | SavedRow>();
  private readonly prior = new Map<string, SavedRow>();
  private readonly rootStarted = new Set<string>();
  private rootStep = -1;
  private readonly nodeStarts = new Set<string>();
  private readonly lastTick = new Map<string, number>();
  private created = 0;

  constructor(private readonly options: SubgraphStatusOptions) {
    for (const saved of savedRows(options.resumedFrom)) {
      const row = this.rekeyed(saved);
      this.rows.set(row.ns.join("\u0000"), row);
      this.prior.set(row.checkpointNs, row);
    }
  }

  /** The Studio namespace of a raw SDK namespace: each segment `name[k]`, `k` from the task's own start frame. */
  private studioNs(raw: readonly string[]): string[] {
    return raw.map((segment, index) => {
      const k = this.ordinals.get(raw.slice(0, index + 1).join("|")) ?? 0;
      return `${segment.slice(0, segment.indexOf(":"))}[${k}]`;
    });
  }

  private group(raw: readonly string[]): string {
    return raw.map((segment) => segment.slice(0, segment.indexOf(":"))).join(STUDIO_GRAPH_NAMESPACE_SEPARATOR);
  }

  /** A saved row under THIS run's id: a child id is keyed by the run that emits or saves it (`<runId>:lg:<hash of ns>`). */
  private rekeyed(row: SavedRow): SavedRow {
    const runId = this.childRunId(row.checkpointNs.split("|"));
    if (runId === row.runId) return row;
    const { pauseCheckpointId, ...rest } = row;
    return { ...rest, runId,
      ...(pauseCheckpointId === undefined ? {} : { pauseCheckpointId: pauseCheckpointId.startsWith(`${row.runId}@`) ? `${runId}${pauseCheckpointId.slice(row.runId.length)}` : pauseCheckpointId }) };
  }

  private childRunId(raw: readonly string[]): string {
    return `${this.options.runId}:lg:${createHash("sha256").update(raw.join("|")).digest("hex").slice(0, 16)}`;
  }

  private async nested(child: Child, event: JsonObject, taskId: string, checkpointNs: string = child.checkpointNs): Promise<void> {
    await this.options.emit(STUDIO_SUBGRAPH_EVENT_KIND, { metadata: {
      ns: [...child.studio],
      event: { ...event, timestamp: new Date().toISOString() },
      source: SUBGRAPH_STATUS_SOURCE,
      langgraph: { checkpointNs, taskId }
    } });
  }

  /** One `task` frame. A frame outside the drawn groups (the process filters them too) is dropped. */
  async frame(frame: BridgeTaskFrame): Promise<void> {
    if (frame.ns.length > BRIDGE_TASK_NAMESPACE_DEPTH) return;
    if (frame.ns.length > 0 && !this.options.groups.has(this.group(frame.ns))) return;
    if (frame.phase === "start") await this.start(frame);
    else await this.result(frame);
  }

  private async start(frame: StartFrame): Promise<void> {
    const { ns, id, name, step, index } = frame;
    const child = [...ns, `${name}:${id}`];
    this.ordinals.set(child.join("|"), index);
    const parent = ns.length === 0 ? undefined : this.children.get(ns.join("|"));
    if (ns.length > 0 && parent === undefined) return; // The parent's own start was never seen: nothing to attach to.
    parent?.open.set(id, { name, step });
    if (ns.length === 0) {
      if (step !== this.rootStep) { this.rootStep = step; this.rootStarted.clear(); }
      if (!this.rootStarted.has(name)) {
        this.rootStarted.add(name);
        this.dropOlderTick(ns, name, step);
        await this.options.emit("workflow.step.started", { nodeId: name, nodeKind: "agent", superstep: this.options.superstep,
          metadata: { langgraphTask: { id, step } } });
      }
    } else {
      this.dropOlderTick(ns, name, step);
      const once = `${ns.join("|")}\u0000${step}\u0000${name}`;
      if (!this.nodeStarts.has(once)) {
        this.nodeStarts.add(once);
        await this.nested(parent!, { kind: "workflow.step.started", workflowRunId: parent!.runId, nodeId: name, nodeKind: "node", superstep: step }, id);
      }
    }
    if (!this.options.groups.has(this.group(child))) return;
    await this.startChild(parent, name, id, index, child);
  }

  /** A new tick of node N under a parent: the saved rows of the older tick's instances (`N[*]`) are no longer current. */
  private dropOlderTick(parent: readonly string[], name: string, step: number): void {
    const key = `${parent.join("|")}\u0000${name}`;
    const before = this.lastTick.get(key);
    this.lastTick.set(key, step);
    if (before === undefined || before >= step) return;
    const base = this.studioNs(parent);
    for (const [rowKey, row] of [...this.rows]) {
      const path = "raw" in row ? row.studio : row.ns;
      const segment = path[base.length];
      if (base.every((part, position) => path[position] === part) && segment !== undefined && segment.startsWith(`${name}[`)) this.rows.delete(rowKey);
    }
  }

  private async startChild(parent: Child | undefined, name: string, id: string, index: number,
    raw: readonly string[]): Promise<void> {
    const checkpointNs = raw.join("|");
    const earlier = this.prior.get(checkpointNs);
    const child: Child = {
      raw, studio: this.studioNs(raw), checkpointNs, group: this.group(raw),
      runId: earlier?.runId ?? this.childRunId(raw), parentRunId: parent?.runId ?? this.options.runId, parentNodeId: name, index, taskId: id,
      order: this.created++, status: "running", steps: earlier === undefined ? [] : earlier.steps.map((item) => ({ ...item })),
      open: new Map(), closed: false
    };
    // A call LangGraph restarts on a resume says which pause it resumes: its own, or else the resumed checkpoint's.
    const resumedFrom = earlier === undefined ? undefined
      : earlier.status === "waiting" && earlier.pauseCheckpointId !== undefined ? earlier.pauseCheckpointId : this.options.resumedCheckpointId;
    const last = earlier === undefined || resumedFrom === undefined || earlier.status === "waiting" ? undefined : earlier.steps.at(-1);
    if (last !== undefined) child.replay = { ...last };
    this.children.set(checkpointNs, child);
    this.rows.set(child.studio.join("\u0000"), child);
    await this.nested(child, {
      kind: "workflow.started", workflowRunId: child.runId, parentWorkflowRunId: child.parentRunId, parentNodeId: name, itemIndex: index,
      ...(resumedFrom === undefined ? {} : { resumedFromCheckpointId: resumedFrom })
    }, id);
    if (child.replay !== undefined) {
      await this.nested(child, { kind: "workflow.step.started", workflowRunId: child.runId, nodeId: child.replay.nodeId, nodeKind: "node",
        superstep: child.replay.superstep }, id);
    }
  }

  private errorText(frame: ResultFrame): string {
    return frame.status === "cancelled" ? CANCELLED : this.options.contentLane && frame.error !== undefined ? scrubbedError(frame.error, this.options.hidden ?? []) : FAILED;
  }

  private async result(frame: ResultFrame): Promise<void> {
    const { ns, id, name, step, status } = frame, langgraphTask = { id, step }; // Several runs of one node can go on at once: the end says whose it is.
    const parent = ns.length === 0 ? undefined : this.children.get(ns.join("|"));
    if (ns.length > 0 && parent === undefined) return;
    if (parent !== undefined) {
      parent.open.delete(id);
      parent.steps.push({ nodeId: name, status, superstep: step });
      const kind = status === "succeeded" ? "workflow.step.finished" : status === "waiting" ? "workflow.step.waiting" : "workflow.step.failed";
      await this.nested(parent, {
        kind, workflowRunId: parent.runId, nodeId: name, superstep: step,
        ...(status === "failed" || status === "cancelled" ? { error: this.errorText(frame) } : {})
      }, id);
    } else if (status === "waiting") {
      await this.options.emit("workflow.step.waiting", { nodeId: name, nodeKind: "agent", superstep: this.options.superstep, metadata: { langgraphTask } });
    } else if (status === "failed" || status === "cancelled") {
      const now = new Date().toISOString();
      const failed: AgentWorkflowStepResult = { nodeId: name, kind: "agent", status: "failed", superstep: this.options.superstep,
        startedAt: now, endedAt: now, input: null, output: null, error: this.errorText(frame) };
      await this.options.emit("workflow.step.failed", { nodeId: name, nodeKind: "agent", step: failed, metadata: { langgraphTask } });
    } else if (!frame.wrote) {
      // A root node that wrote no `updates` part has no step result of its own (frames.ts keeps `updates` unchanged).
      const now = new Date().toISOString();
      const finished: AgentWorkflowStepResult = { nodeId: name, kind: "agent", status: "succeeded", superstep: this.options.superstep,
        startedAt: now, endedAt: now, input: null, output: null };
      await this.options.emit("workflow.step.finished", { nodeId: name, nodeKind: "agent", step: finished, metadata: { langgraphNative: true, langgraphTask } });
    }
    // The task may have owned a child run: that child ends with it.
    const owned = this.children.get([...ns, `${name}:${id}`].join("|"));
    if (owned === undefined || owned.closed) return;
    if (owned.replay !== undefined) {
      // The restarted call re-applied saved writes (or ended): the step shown running is over.
      const replayed = owned.replay;
      delete owned.replay;
      const ok = status === "succeeded";
      await this.nested(owned, { kind: ok ? "workflow.step.finished" : status === "waiting" ? "workflow.step.waiting" : "workflow.step.failed",
        workflowRunId: owned.runId, nodeId: replayed.nodeId, superstep: replayed.superstep,
        ...(status === "failed" || status === "cancelled" ? { error: this.errorText(frame) } : {}) }, owned.taskId);
    }
    await this.closeChild(owned, status, frame);
  }

  private async closeChild(child: Child, status: Status, frame?: ResultFrame): Promise<void> {
    child.closed = true;
    child.status = status;
    if (status === "waiting") {
      child.pauseCheckpointId = `${child.runId}@pause`;
      const completed = [...new Set(child.steps.filter((item) => item.status === "succeeded").map((item) => item.nodeId))];
      await this.nested(child, { kind: "workflow.checkpointed", workflowRunId: child.runId, checkpointId: child.pauseCheckpointId,
        completedNodeIds: completed }, child.taskId);
    } else if (status === "failed" || status === "cancelled") {
      await this.nested(child, { kind: "workflow.failed", workflowRunId: child.runId,
        error: frame === undefined ? CANCELLED : this.errorText(frame) }, child.taskId);
    }
  }

  /** The run ended (any outcome): every child run still open is closed, deepest first, its open nodes as cancelled. */
  async close(outcome: { readonly kind: "final" | "interrupt" | "error" | "cancelled"; readonly message?: string }): Promise<void> {
    const text = outcome.kind === "error" && this.options.contentLane && outcome.message !== undefined && outcome.message !== ""
      ? outcome.message : outcome.kind === "error" ? FAILED : CANCELLED;
    const status: Status = outcome.kind === "error" ? "failed" : "cancelled";
    const open = [...this.children.values()].filter((child) => !child.closed).sort((left, right) => right.order - left.order);
    for (const child of open) {
      for (const [taskId, task] of child.open) {
        child.steps.push({ nodeId: task.name, status, superstep: task.step });
        await this.nested(child, { kind: "workflow.step.failed", workflowRunId: child.runId, nodeId: task.name, superstep: task.step, error: text }, taskId);
      }
      child.open.clear();
      child.closed = true;
      child.status = status;
      await this.nested(child, { kind: "workflow.failed", workflowRunId: child.runId, error: text }, child.taskId);
    }
  }

  /** `state.bridge.subgraphStatus`, or undefined when no subgraph run was seen or inherited. */
  saved(): JsonObject | undefined {
    const rows = [...this.rows.values()].map(toRow).sort((left, right) => left.ns.length - right.ns.length);
    if (rows.length === 0) return undefined;
    const kept: SavedRow[] = [];
    let steps = 0, truncated = false;
    for (const row of rows) {
      if (kept.length >= SUBGRAPH_STATUS_RUNS_MAX || steps + row.steps.length > SUBGRAPH_STATUS_STEPS_MAX) { truncated = true; break; }
      kept.push(row);
      steps += row.steps.length;
    }
    return { schema: SUBGRAPH_STATUS_SCHEMA, truncated, runs: kept.map(rowJson) };
  }
}

interface SavedRow {
  readonly ns: readonly string[];
  readonly group: string;
  readonly checkpointNs: string;
  readonly runId: string;
  readonly parentNodeId: string;
  readonly index: number;
  readonly status: Status;
  readonly steps: readonly Step[];
  readonly pauseCheckpointId?: string;
}

function toRow(value: Child | SavedRow): SavedRow {
  if (!("raw" in value)) return value;
  const open = [...value.open.values()].map((task): Step => ({ nodeId: task.name, status: "cancelled", superstep: task.step }));
  return { ns: value.studio, group: value.group, checkpointNs: value.checkpointNs, runId: value.runId, parentNodeId: value.parentNodeId,
    index: value.index, status: value.status === "running" ? "cancelled" : value.status, steps: [...value.steps, ...open],
    ...(value.pauseCheckpointId === undefined ? {} : { pauseCheckpointId: value.pauseCheckpointId }) };
}

function rowJson(row: SavedRow): JsonObject {
  return { ns: [...row.ns], group: row.group, checkpointNs: row.checkpointNs, runId: row.runId, parentNodeId: row.parentNodeId, index: row.index,
    status: row.status, steps: row.steps.map((item) => ({ nodeId: item.nodeId, status: item.status, superstep: item.superstep })),
    ...(row.pauseCheckpointId === undefined ? {} : { pauseCheckpointId: row.pauseCheckpointId }) };
}

const STATUSES: readonly string[] = ["succeeded", "failed", "waiting", "cancelled"];

/** The rows of a saved `subgraphStatus` that are well-formed; anything else is ignored (status is best effort). */
/** An own-property read: an inherited field of a hostile object is never data. */
const ownField = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;

function savedRows(value: unknown): SavedRow[] {
  if (!isObject(value) || value.schema !== SUBGRAPH_STATUS_SCHEMA || !Array.isArray(value.runs)) return [];
  const rows: SavedRow[] = [];
  for (const item of value.runs.slice(0, SUBGRAPH_STATUS_RUNS_MAX)) {
    if (!isObject(item) || !Array.isArray(item.ns) || !item.ns.every((part) => typeof part === "string") || typeof item.group !== "string"
      || typeof item.checkpointNs !== "string" || typeof item.runId !== "string" || typeof item.parentNodeId !== "string"
      || typeof item.index !== "number" || typeof ownField(item, "status") !== "string" || !STATUSES.includes(ownField(item, "status") as string) || !Array.isArray(item.steps)) continue;
    const steps: Step[] = [];
    for (const step of item.steps) {
      if (isObject(step) && typeof step.nodeId === "string" && typeof ownField(step, "status") === "string" && STATUSES.includes(ownField(step, "status") as string) && typeof step.superstep === "number") {
        steps.push({ nodeId: step.nodeId, status: ownField(step, "status") as Status, superstep: step.superstep });
      }
    }
    rows.push({ ns: item.ns as string[], group: item.group, checkpointNs: item.checkpointNs, runId: item.runId, parentNodeId: item.parentNodeId,
      index: item.index, status: ownField(item, "status") as Status, steps,
      ...(typeof item.pauseCheckpointId === "string" ? { pauseCheckpointId: item.pauseCheckpointId } : {}) });
  }
  return rows;
}

/** The 240-character cut of the process's error text. */
const TASK_ERROR_MAX = 240;

/**
 * A task error as the host shows it: the process cut it to 240 characters before the host could know a hidden value, so a
 * secret that straddles the cut leaves its first characters at the end. Whole values go as everywhere else (boundedLine);
 * then a tail that is the start of a hidden value (four or more characters) goes too.
 */
function scrubbedError(text: string, hidden: readonly string[]): string {
  let kept = text;
  for (const value of hidden) {
    if (value.length < 4) continue;
    for (let length = Math.min(value.length - 1, kept.length); length >= 4; length -= 1) {
      if (kept.endsWith(value.slice(0, length))) { kept = `${kept.slice(0, kept.length - length)}[hidden]`; break; }
    }
  }
  return boundedLine(kept, hidden, TASK_ERROR_MAX);
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
