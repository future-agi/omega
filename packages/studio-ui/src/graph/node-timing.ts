// Hover/focus timing is recorded elapsed time, not the model/tool-only figure on the card's visible line.
// Stream-only executions count immediately, but their time stays unknown: LiveExecution has no timestamps.
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { recordOrigin } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { recordsUpTo, type MapMoment } from "./map-moment.js";
import type { StepRecord } from "./node-preview.js";
import { seconds } from "./node-times.js";

interface Execution {
  readonly nodeId: string;
  readonly superstep: number | undefined;
  readonly phase: string | undefined;
  readonly recorded: boolean;
  readonly elapsed: number | undefined;
}

function elapsed(record: StepRecord): number | undefined {
  const ms = Date.parse(record.endedAt) - Date.parse(record.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** Match the story's record/stream reconciliation; never count replayed frames as another execution. */
function executions(run: RunModel, superstep: number | undefined): Execution[] {
  const records = recordsUpTo(run, superstep);
  const all: Execution[] = records.map((record) => ({
    nodeId: record.nodeId, superstep: record.superstep, phase: Object.hasOwn(record, "status") ? record.status : undefined,
    recorded: true, elapsed: elapsed(record)
  }));
  const newest = records.reduce((max, record) => Math.max(max, record.superstep), -1);
  for (const item of run.executions ?? []) {
    if (superstep !== undefined && (item.superstep === undefined || item.superstep > superstep)) continue;
    if (records.some((record) => record.nodeId === item.nodeId && record.superstep === item.superstep)) continue;
    if (item.superstep === undefined ? records.some((record) => record.nodeId === item.nodeId) : item.superstep < newest) continue;
    all.push({ nodeId: item.nodeId, superstep: item.superstep, phase: Object.hasOwn(item, "status") ? item.status : undefined, recorded: false, elapsed: undefined });
  }
  // A resumed wait is one run. An unrecorded attempt cut short before a later attempt is not another run.
  return all.filter((item, index) => {
    const replaced = item.phase === "waiting" || (!item.recorded && (item.phase === "running" || item.phase === "interrupted" || item.phase === "paused"));
    return !replaced || !all.slice(index + 1).some((later) => later.nodeId === item.nodeId);
  });
}

/** Only facts from the shown run/moment; no clock-derived estimate, or time borrowed from an earlier pass. */
export function nodeTimings(run: RunModel | undefined, graph: Pick<StudioGraphDocument, "nodes">, moment: MapMoment): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (run === undefined) return out;
  const all = executions(run, moment.superstep);
  const lineage = run.view?.lineage;
  for (const node of graph.nodes) {
    if (node.parentId !== null) continue; // Nested graph executions belong to their child run, not this run.
    const history = all.filter((item) => item.nodeId === node.id);
    // Every record through the parent's checkpoint is inherited, including earlier loop passes and edited outputs.
    const own = history.filter((item) => !item.recorded || item.superstep === undefined
      || recordOrigin(lineage, { nodeId: node.id, superstep: item.superstep }) === "own");
    const reused = own.length < history.length;
    const phase = moment.statuses !== undefined && Object.hasOwn(moment.statuses, node.id) ? moment.statuses[node.id] : undefined;
    const running = moment.superstep === undefined && phase === "running";
    if (own.length === 0) {
      out.set(node.id, reused && !running ? "Reused from an earlier run · 0 runs here"
        : running ? "Running · run count unavailable · time unavailable"
        : phase !== undefined && phase !== "not-run" && phase !== "paused" ? "Execution count unavailable · time unavailable"
        : `${moment.dimmed.has(node.id) ? "Not run by the step shown" : run.status === "paused" && moment.superstep === undefined ? "Waiting to run" : "Not run"} · 0 runs`);
      continue;
    }
    const count = `${own.length} ${own.length === 1 ? "run" : "runs"}`;
    const total = own.every((item) => item.elapsed !== undefined) ? seconds(own.reduce((sum, item) => sum + (item.elapsed ?? 0), 0)) : "";
    const time = running || total === "" ? "time unavailable" : `${total} ${own.length > 1 ? "total " : ""}elapsed`;
    out.set(node.id, `${running ? "Running · " : ""}${count} · ${time}`);
  }
  return out;
}
