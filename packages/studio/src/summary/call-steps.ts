// Which step of a turn made a recorded call: one concern, pure. The run totals (run-totals.ts) and the trace tree
// (calls/trace-tree.ts) fold a run's event log through this one path, so their step rows are the same rows and neither
// ever makes a step up for a call. A turn's steps are the ones its own workflow runs started (the runner's
// `workflow.step.started`; each Continue or resume is another run of this level). A call (`studio.model.called`,
// `studio.tool.*`) is placed by the workflow run that recorded it, before its node:
// - a call made inside a child workflow (a `workflow` or `map` step's child, at any depth) belongs to the step at this
//   level that ran the child. The child's start, stored as `studio.subgraph` (stream/modes/subgraph-tap.ts) holding its
//   `workflow.started`, names its parent run and step, and a grandchild goes up through its parent to that step. A child
//   whose start was not stored (a trace sink Studio could not tap) was run by the only step open at this level;
// - a call made by this level's runs belongs to its node's execution open when it was recorded, else its latest;
// - anything else was made by no step of this turn: the totals count it in the run only, the tree shows it at the turn's
//   level. A child's own steps are not this turn's steps (they open on the map, one level down, §6.4).

import type { JsonObject } from "@omega/core";
import { STUDIO_SUBGRAPH_EVENT_KIND } from "@omega/studio-protocol";
import { wholeGraphKey } from "./step-marks.js";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

export class StudioCallSteps<Row> {
  /** The workflow run ids of this level (the runner's own `workflow.*` events carry them). */
  private readonly own = new Set<string>();
  /** A child workflow run's id → the node at this level whose step ran it. */
  private readonly childOf = new Map<string, string>();
  private readonly open = new Map<string, Row>();
  private readonly latest = new Map<string, Row>();

  /** Reads what an event says about the runs; give it every event of the log, in order, before anything else. */
  see(event: JsonObject): void {
    const kind = String(event.kind);
    const runId = text(event.workflowRunId);
    if (kind.startsWith("workflow.") && runId !== undefined) this.own.add(runId);
    if (kind !== STUDIO_SUBGRAPH_EVENT_KIND || !isObject(event.metadata)) return;
    const nested = event.metadata.event;
    if (!isObject(nested) || nested.kind !== "workflow.started") return;
    const child = text(nested.workflowRunId);
    const parentRun = text(nested.parentWorkflowRunId);
    const parentNode = text(nested.parentNodeId);
    if (child === undefined || parentRun === undefined || parentNode === undefined) return;
    const step = this.childOf.get(parentRun) ?? (this.ours(parentRun) ? parentNode : undefined);
    if (step !== undefined) this.childOf.set(child, step);
  }

  /** A step of this level started; `key` tells its run from others of its node (step-marks.ts). */
  started(nodeId: string, row: Row, key = nodeId): void {
    this.open.set(key, row);
    this.latest.set(nodeId, row);
  }

  /** The run of a step at this level ended (finished, failed or waiting). */
  ended(key: string): void {
    this.open.delete(key);
  }

  /** The run of a step that is open now, if it is. */
  openStep(key: string): Row | undefined {
    return this.open.get(key);
  }

  /** The node's execution open now, else its latest; none when it never started at this level. */
  stepOf(nodeId: string): Row | undefined {
    return this.open.get(wholeGraphKey(nodeId)) ?? this.open.get(nodeId) ?? this.latest.get(nodeId);
  }

  /** Whether an event was recorded by a child workflow's run rather than by this level's. */
  nested(event: JsonObject): boolean {
    const runId = text(event.workflowRunId);
    return runId !== undefined && !this.ours(runId);
  }

  /** The step of this level that made a call (or any event of a step); none rather than one made up. */
  ownerOf(event: JsonObject): Row | undefined {
    const runId = text(event.workflowRunId);
    const parent = runId === undefined ? undefined : this.childOf.get(runId);
    if (parent !== undefined) return this.stepOf(parent);
    if (!this.nested(event)) {
      const nodeId = text(event.nodeId);
      return nodeId === undefined ? undefined : this.stepOf(nodeId);
    }
    return this.open.size === 1 ? [...this.open.values()][0] : undefined;
  }

  /** A run id of this level; with none recorded (a log without them), every run is. */
  private ours(runId: string): boolean {
    return this.own.size === 0 || this.own.has(runId);
  }
}
