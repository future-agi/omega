// A focused graph reads the selected child's live events or saved steps, never the parent's overall result.
import { isStudioCancelledStep, isStudioInterruptedStep, type StudioGraphDocument, type StudioGraphNode } from "@omega/studio-protocol/client";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import type { NodeStatus } from "../run/status.js";
import type { NodeStepRecord } from "../node-panel/node-record.js";
import { mapMoment } from "./map-moment.js";
import type { LiveSubgraphs } from "./live-subgraph.js";
import { BRIDGE_TRUNCATED_NOTE, isBridgeGroup, savedBridgeStatus } from "./bridge-status.js";

export interface SubgraphStatus {
  readonly statuses: Readonly<Record<string, NodeStatus>> | undefined;
  readonly count: number;
  readonly item: number;
  readonly note: string | undefined;
  readonly live?: boolean;
  /** A bridged subgraph: its instances are calls of the node (`name[k]`), not items of a list. */
  readonly calls?: boolean;
  /** Each child node's newest step record, from the child run the statuses are read from (its saved form when the child saved one). */
  readonly steps?: Readonly<Record<string, NodeStepRecord>>;
  /** A child run whose parent kept only its steps' statuses (a grandchild): its id and namespace, to read its own saved points. */
  readonly stored?: StoredChildRun;
}

/** Which run of a repeated step on the way to the focused graph is read, of how many. */
export interface ItemPlace { readonly item: number; readonly count: number; readonly calls: boolean }

/** A nested run the server keeps saved points of: `GET .../history?checkpointNs=<namespace>` lists them (threads/stored-child.ts). */
export interface StoredChildRun { readonly runId: string; readonly namespace: string }

/** A node of the focused child graph as its map card shows it: the card's status and the step record it was read with. */
export interface ChildStep { readonly status: NodeStatus; readonly record: NodeStepRecord | undefined; readonly stored?: StoredChildRun | undefined; readonly ns?: readonly string[] | undefined }

/** The child step of `nodeId` in `state` (the map's own reading), with `ns` the focused child run's namespace when the caller read it; undefined when the node is not a child the map has a status for. */
export function childStep(state: SubgraphStatus, nodeId: string, ns?: readonly string[]): ChildStep | undefined {
  const { statuses, steps } = state;
  return statuses !== undefined && Object.hasOwn(statuses, nodeId)
    ? { status: statuses[nodeId]!, record: steps !== undefined && Object.hasOwn(steps, nodeId) ? steps[nodeId] : undefined, stored: state.stored, ns } : undefined;
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(object) : [];
const blank = (note?: string): SubgraphStatus => ({ statuses: undefined, count: 0, item: 0, note });

export function subgraphStatus(
  run: RunModel | undefined, graph: StudioGraphDocument | undefined, focusId: string | undefined,
  instances: Readonly<Record<string, number>> = {}, step?: number, live: LiveSubgraphs = []
): SubgraphStatus {
  return readSubgraph(run, graph, focusId, instances, step, live).status;
}

/**
 * `subgraphStatus`, the focused child run's namespace (`outer`, `fan[2]`, then deeper): what its steps' live text is tagged
 * with, undefined when the focus is no readable child graph; and which run of each repeated step on the way was read.
 */
export function readSubgraph(
  run: RunModel | undefined, graph: StudioGraphDocument | undefined, focusId: string | undefined,
  instances: Readonly<Record<string, number>> = {}, step?: number, live: LiveSubgraphs = []
): { readonly status: SubgraphStatus; readonly ns: readonly string[] | undefined; readonly places: ReadonlyMap<string, ItemPlace> } {
  let reached: readonly string[] | undefined;
  const places = new Map<string, ItemPlace>();
  const status = readStatus(run, graph, focusId, instances, step, live, (ns) => { reached = ns; }, places);
  return { status, ns: reached, places };
}

function readStatus(
  run: RunModel | undefined, graph: StudioGraphDocument | undefined, focusId: string | undefined,
  instances: Readonly<Record<string, number>>, step: number | undefined, live: LiveSubgraphs, reach: (ns: readonly string[]) => void,
  places: Map<string, ItemPlace>
): SubgraphStatus {
  if (graph === undefined || focusId === undefined) return blank();
  if (run === undefined) return blank("Declared child graph.");
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const trail: StudioGraphNode[] = [];
  const seen = new Set<string>();
  let node = byId.get(focusId);
  while (node !== undefined) {
    // A bridge subgraph (a LangGraph node with kind "node") is indexed like a map: its calls are `name[k]`.
    if (seen.has(node.id) || node.subgraph === null || (node.kind !== "workflow" && node.kind !== "map" && !isBridgeGroup(node))) return blank();
    seen.add(node.id);
    trail.unshift(node);
    if (node.parentId === null) break;
    node = byId.get(node.parentId);
  }
  if (node === undefined) return blank();
  const moment = mapMoment(run, graph, { step, nodeId: undefined });
  const status = moment.statuses !== undefined && Object.hasOwn(moment.statuses, node.id) ? moment.statuses[node.id] : undefined;
  const rootId = node.localId;
  const execution = run.executions?.filter((item) => item.nodeId === rootId).at(-1);
  const recorded = moment.records.get(rootId)?.record;
  // A parallel sibling can delay the view refresh past step.finished; keep live evidence until this execution is saved.
  const pending = moment.earlierAt === undefined && status === "done" && execution !== undefined
    && (recorded === undefined || (Object.hasOwn(recorded, "superstep") ? recorded.superstep : undefined) !== execution.superstep
      || (Object.hasOwn(recorded, "status") ? recorded.status : undefined) !== "succeeded");
  const following = status === "running" || pending;
  let records: readonly unknown[] = [...moment.records.values()].map(({ record }) => record);
  const ns: string[] = [];
  let source: LiveSubgraphs[number] | undefined, missing: string | undefined;
  let inherited = false;
  let count = 0;
  let item = 0;
  let failed = false;
  // The child's full step records (inputs, outputs, times), when it saved them: a waiting child's checkpoint, else its last saved one.
  let full: readonly unknown[] | undefined;
  let stored: StoredChildRun | undefined;
  // Bridge levels read the bridge's saved statuses (by ns) instead of childRuns; Omega levels are unchanged. They are
  // read from the checkpoint the view is at: the selected earlier step's, else the run's newest.
  const viewed = moment.earlierAt === undefined ? run.checkpoints.at(-1) : stepCheckpoints(run)[moment.earlierAt.step];
  const bridgeSaved = trail.some(isBridgeGroup) ? savedBridgeStatus(viewed, run.runId) : undefined;
  const tag = isBridgeGroup(trail.at(-1)!) ? { calls: true } : {};
  let bridgeLevel = false;
  // Not followed, yet the bridge has not saved this call (the run goes on past it): its live statuses still stand.
  let lingering = false;
  for (const parent of trail) {
    const record = records.filter(object).filter((row) => (Object.hasOwn(row, "nodeId") ? row.nodeId : undefined) === parent.localId
      && (Object.hasOwn(row, "status") ? row.status : undefined) !== "skipped").at(-1);
    const children = rows(record !== undefined && Object.hasOwn(record, "childRuns") ? record.childRuns : undefined);
    const branch = `${parent.localId}[`;
    const candidates = live.filter((row) => row.run !== undefined && ns.every((part, index) => row.ns[index] === part)
      && (row.ns[ns.length] === parent.localId || row.ns[ns.length]?.startsWith(branch)));
    // Only a resumed sibling or a completed node in a resumed ancestor can lend recorded evidence.
    inherited = (inherited && (source?.run === undefined || (Object.hasOwn(source.run.nodes, parent.localId) ? source.run.nodes[parent.localId] : undefined) === "done"))
      || (parent.kind === "map" && candidates.some((row) => row.ns.length === ns.length + 1 && row.resumed === true));
    const indices = candidates.map((row) => row.ns[ns.length]!).filter((part) => part.startsWith(branch) && part.endsWith("]"))
      .map((part) => Number(part.slice(branch.length, -1))).filter((index) => Number.isSafeInteger(index) && index >= 0);
    bridgeLevel = isBridgeGroup(parent);
    if (bridgeLevel) {
      // A step before this node ran (scrubbing back): nothing was recorded yet, as for a workflow or map step.
      if (!following && !lingering && record === undefined) return { ...blank("No child run was recorded for this step."), ...tag };
      const at = ns.length;
      const savedRuns = (bridgeSaved?.runs ?? []).filter((row) => row.ns.length === at + 1 && ns.every((part, index) => row.ns[index] === part)
        && row.ns[at]!.startsWith(branch) && row.ns[at]!.endsWith("]"));
      const savedIndices = savedRuns.map((row) => Number(row.ns[at]!.slice(branch.length, -1))).filter((index) => Number.isSafeInteger(index) && index >= 0);
      // Followed live, the calls seen so far, plus the saved ones a resumed call continues; otherwise the saved calls.
      const resumed = candidates.some((row) => row.ns.length === at + 1 && row.resumed === true);
      const known = following ? [...indices, ...(resumed ? savedIndices : [])] : savedIndices;
      const size = known.reduce((most, index) => Math.max(most, index + 1), 0);
      const requested = Object.hasOwn(instances, parent.id) ? instances[parent.id] : undefined;
      const selected = typeof requested === "number" && Number.isInteger(requested) && requested >= 0 && requested < size
        && (!following || known.includes(requested)) ? requested : Math.max(0, size - 1);
      if (parent.id === focusId) { count = size; item = selected; }
      if (size > 1) places.set(parent.id, { item: selected, count: size, calls: true });
      ns.push(`${parent.localId}[${selected}]`);
      source = candidates.find((row) => row.ns.length === ns.length && row.ns.at(-1) === ns.at(-1));
      const row = savedRuns.find((candidate) => candidate.ns[at] === ns.at(-1));
      inherited = false;
      full = undefined;
      stored = undefined;
      failed = row?.status === "failed";
      missing = row !== undefined ? undefined : bridgeSaved?.truncated === true ? BRIDGE_TRUNCATED_NOTE : "No child run was recorded for this step.";
      if (!following) {
        if (row === undefined && source?.run === undefined) return { ...blank(missing), count, item, ...tag };
        lingering = row === undefined;
        records = row === undefined ? [] : row.steps;
        continue;
      }
      // A resumed call keeps what its saved row says was done; a saved call the resume does not run again shows its row;
      // a fresh call starts from nothing.
      const kept = row !== undefined && source?.run === undefined && resumed;
      inherited = kept;
      records = row !== undefined && (source?.resumed === true || kept) ? row.steps : [];
      continue;
    }
    const size = following && parent.kind === "map" ? indices.reduce((size, index) => Math.max(size, index + 1), inherited ? children.length : 0) : children.length;
    const requested = Object.hasOwn(instances, parent.id) ? instances[parent.id] : undefined;
    const selected = typeof requested === "number" && Number.isInteger(requested) && requested >= 0 && requested < size
      && (!following || parent.kind !== "map" || (inherited && requested < children.length) || indices.includes(requested))
      ? requested : Math.max(0, size - 1);
    if (parent.id === focusId) { count = parent.kind === "map" ? size : 0; item = selected; }
    if (size > 1 && parent.kind === "map") places.set(parent.id, { item: selected, count: size, calls: false });
    ns.push(parent.kind === "map" ? `${parent.localId}[${selected}]` : parent.localId);
    source = candidates.find((row) => row.ns.length === ns.length && row.ns.at(-1) === ns.at(-1));
    if (source?.run !== undefined) inherited = source.resumed === true;
    const child = children[selected];
    const checkpoint = child !== undefined && Object.hasOwn(child, "checkpoint") ? child.checkpoint : undefined;
    const state = object(checkpoint) && Object.hasOwn(checkpoint, "state") ? checkpoint.state : undefined;
    const saved = object(state) && Object.hasOwn(state, "steps") ? state.steps : undefined;
    const steps = Array.isArray(saved) ? saved : child !== undefined && Object.hasOwn(child, "steps") ? child.steps : undefined;
    failed = child !== undefined && (Object.hasOwn(child, "status") ? child.status : undefined) === "failed";
    const last = rows(child !== undefined && Object.hasOwn(child, "checkpoints") ? child.checkpoints : undefined).at(-1);
    const kept = last !== undefined && object(last.state) && Object.hasOwn(last.state, "steps") ? last.state.steps : undefined;
    full = Array.isArray(saved) ? saved : Array.isArray(kept) ? kept : undefined;
    const runId = child !== undefined && Object.hasOwn(child, "runId") ? child.runId : undefined;
    stored = full === undefined && typeof runId === "string" ? { runId, namespace: trail.slice(0, trail.indexOf(parent) + 1).map((level) => level.localId).join(":") } : undefined;
    missing = child === undefined ? "No child run was recorded for this step." : !Array.isArray(steps) ? "This child run has no saved step statuses." : undefined;
    if (!following && missing !== undefined) return { ...blank(missing), count, item };
    records = Array.isArray(steps) ? steps : [];
  }
  reach([...ns]);
  const active = following || lingering ? source?.run?.nodes : undefined;
  if (following && active === undefined && (!inherited || missing !== undefined)) return { ...blank(inherited ? missing : "Waiting for child step events."), count, item, ...tag };
  const local = new Map<string, NodeStatus>();
  for (const record of records.filter(object)) {
    const nodeId = Object.hasOwn(record, "nodeId") ? record.nodeId : undefined;
    if (typeof nodeId !== "string") continue;
    const status = Object.hasOwn(record, "status") ? record.status : undefined;
    if (status === "succeeded") local.set(nodeId, "done");
    else if (status === "waiting") local.set(nodeId, failed ? "cancelled" : "waiting");
    else if (status === "failed") {
      const failed = { status, error: Object.hasOwn(record, "error") ? record.error : undefined };
      local.set(nodeId, isStudioCancelledStep(failed) ? "cancelled" : isStudioInterruptedStep(failed) ? "interrupted" : "failed");
    }
    else if (bridgeLevel && status === "cancelled") local.set(nodeId, "cancelled");
  }
  // Followed live, a bridge call shows its live steps and, when resumed, only what its saved row says was done.
  const fallback = (localId: string): NodeStatus => bridgeLevel && local.get(localId) === "done" ? "done" : "not-run";
  const steps: Record<string, NodeStepRecord> = {};
  for (const record of (full ?? records).filter(object)) {
    const child = graph.nodes.find((node) => node.parentId === focusId && node.localId === record.nodeId);
    if (child !== undefined && typeof record.superstep === "number" && typeof record.startedAt === "string") steps[child.id] = record as unknown as NodeStepRecord;
  }
  return {
    steps,
    statuses: Object.fromEntries(graph.nodes.filter((child) => child.parentId === focusId).map((child) => [child.id,
      active === undefined ? local.get(child.localId) ?? "not-run" : Object.hasOwn(active, child.localId) ? active[child.localId]! : fallback(child.localId)])),
    count, item, note: bridgeLevel && !following && bridgeSaved?.truncated === true ? BRIDGE_TRUNCATED_NOTE : undefined, ...(active === undefined ? {} : { live: true }), ...tag,
    ...(stored === undefined || active !== undefined ? {} : { stored })
  };
}
