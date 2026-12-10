/**
 * Shared state keys of a `workflow` step (`config.shareState`): the child reads the parent's committed values for the
 * listed channels, and its writes to them reduce back into the parent's channels. A channel the child alone declares
 * stays in the child. The child starts with the parent's values as its channel defaults; what it writes back is the
 * change it made, taken per reducer, so a seed is never counted twice:
 *
 * - `last`: the child's final value, when it differs from the seed;
 * - `sum`: final minus seed;
 * - `append`: the items after the seed's;
 * - `merge`: the keys whose value changed;
 * - `messages`: the messages that are new or changed (a removal in the child does not remove the parent's message).
 *
 * The step's recorded output is the command envelope `{ output, omegaCommand }`; the runner records the written change as the
 * step's node output, so conditions on the step's edges and `{{nodes.<id>}}` read that change, while the successors' input
 * is the child's output (through the command payload). A child that ends with a PARENT command writes nothing back.
 */
import { ownField } from "./own-fields.js";
import { MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-shape.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowChildRun, AgentWorkflowIssue, AgentWorkflowNode, AgentWorkflowStepResult } from "./workflow.js";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const ownStateData = (record: object, key: string): unknown => {
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field !== undefined && Object.hasOwn(field, "value") ? field.value : undefined;
};
type Channels = Readonly<Record<string, { readonly reducer?: unknown; readonly default?: JsonValue }>>;

/** The step's `config.shareState`, or undefined when it names no channel. */
export function sharedStateKeys(node: Pick<AgentWorkflowNode, "config">): readonly string[] | undefined {
  const config: unknown = ownField(node, "config");
  const keys = isObject(config) ? ownField(config, "shareState") : undefined;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string")) return undefined;
  const usable = (keys as string[]).filter((key) => !UNSAFE_CHANNELS.has(key));
  return usable.length > 0 ? usable : undefined;
}

/** Names that are an object's own plumbing, not channels: they are never shared. */
const UNSAFE_CHANNELS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Sets `key` as an own data property, so `__proto__` is a field and never a prototype assignment. */
function setOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function channelsOf(workflow: AgentWorkflow): Channels {
  const state: unknown = ownField(workflow, "state");
  const channels = isObject(state) ? ownField(state, "channels") : undefined;
  return isObject(channels) ? channels as Channels : {};
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The seed of a `shareState` child: the parent's values of the shared channels only, so the child, its record and its
 * checkpoints hold none of the parent's other channels. Undefined when there is no parent state.
 */
export function sharedSeedOf(keys: readonly string[], state: JsonObject | undefined): JsonObject | undefined {
  if (state === undefined) return undefined;
  const seed: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (!UNSAFE_CHANNELS.has(key) && Object.hasOwn(state, key)) setOwn(seed, key, ownField(state, key));
  }
  return seed;
}

/** The nodes of `workflow` a checkpoint of it addresses, with its Send instances (the runner's `workflowWithSendInstances`). */
export type CheckpointNodes = (workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint) => readonly AgentWorkflowNode[];

/**
 * Restored step records with each `shareState` child record's seed cut to the step's shared channels, at every depth. A record
 * kept before the seed held the shared channels only carries the parent's whole state; the copies a resumed run keeps and
 * saves again hold the shared channels alone. Steps whose records hold no wider seed are returned as they were.
 */
export function stepsWithSharedSeeds(
  nodes: readonly AgentWorkflowNode[], steps: readonly AgentWorkflowStepResult[], nodesAt: CheckpointNodes
): AgentWorkflowStepResult[] {
  return steps.map((step) => {
    const childRuns = step.childRuns === undefined ? undefined : childRunsWithSharedSeeds(nodes, step.nodeId, step.childRuns, nodesAt);
    return childRuns === undefined || childRuns === step.childRuns ? step : { ...step, childRuns };
  });
}

/**
 * The child records `runs` of the step `nodeId`: each seed cut to the step's shared channels, and the checkpoints each record
 * keeps (`checkpoint`, `checkpoints`) treated the same way against the child graph. The same array when none changes.
 */
export function childRunsWithSharedSeeds(
  nodes: readonly AgentWorkflowNode[], nodeId: string, runs: readonly AgentWorkflowChildRun[], nodesAt: CheckpointNodes, depth = 0
): readonly AgentWorkflowChildRun[] {
  const node = nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || (node.kind !== "workflow" && node.kind !== "map") || depth > MAX_WORKFLOW_NESTING_DEPTH) return runs;
  const keys = sharedStateKeys(node);
  const config: unknown = ownField(node, "config");
  const graph: unknown = isObject(config) ? ownField(config, "workflow") : undefined;
  const nested = isObject(graph) && Array.isArray(ownField(graph, "nodes")) ? graph as unknown as AgentWorkflow : undefined;
  // A child graph with no `shareState` step at any depth keeps no seed in its checkpoints: they are left unread.
  const child = nested !== undefined && sharesStateBelow(nested) ? nested : undefined;
  if (keys === undefined && child === undefined) return runs;
  const inChild = (value: unknown): unknown => child !== undefined && isCheckpoint(value)
    ? checkpointWithSharedSeeds(child, value, nodesAt, depth + 1) : value;
  let changed = false;
  const kept = runs.map((run) => {
    if (!isObject(run)) return run;
    const next: Record<string, unknown> = { ...run };
    let differs = false;
    const seed: unknown = ownField(run, "sharedSeed");
    if (keys !== undefined && isObject(seed) && !Object.keys(seed).every((key) => keys.includes(key))) {
      next.sharedSeed = sharedSeedOf(keys, seed);
      differs = true;
    }
    const pending: unknown = ownField(run, "checkpoint");
    const pendingKept = inChild(pending);
    if (pendingKept !== pending) {
      next.checkpoint = pendingKept;
      differs = true;
    }
    const history: unknown = ownField(run, "checkpoints");
    if (Array.isArray(history)) {
      const historyKept = history.map(inChild);
      if (historyKept.some((item, index) => item !== history[index])) {
        next.checkpoints = historyKept;
        differs = true;
      }
    }
    if (!differs) return run;
    changed = true;
    return next as unknown as AgentWorkflowChildRun;
  });
  return changed ? kept : runs;
}

/**
 * A checkpoint of `workflow` whose stored child records (its steps' and its in-flight `childRuns`) hold `shareState` seeds cut
 * to each step's shared channels, at every depth. The same checkpoint when none changes.
 */
export function checkpointWithSharedSeeds(
  workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint, nodesAt: CheckpointNodes, depth = 0
): AgentWorkflowCheckpoint {
  let nodes: readonly AgentWorkflowNode[];
  try {
    nodes = nodesAt(workflow, checkpoint);
  } catch {
    nodes = Array.isArray(ownField(workflow, "nodes")) ? workflow.nodes : [];
  }
  const withRuns = (holder: unknown, nodeId: unknown): unknown => {
    const runs = isObject(holder) ? ownField(holder, "childRuns") : undefined;
    if (typeof nodeId !== "string" || !Array.isArray(runs)) return holder;
    const kept = childRunsWithSharedSeeds(nodes, nodeId, runs as unknown as AgentWorkflowChildRun[], nodesAt, depth);
    return (kept as unknown) === runs ? holder : { ...(holder as JsonObject), childRuns: kept as unknown as JsonValue };
  };
  const state: Record<string, unknown> = { ...checkpoint.state };
  let changed = false;
  const steps: unknown = ownField(checkpoint.state, "steps");
  if (Array.isArray(steps)) {
    const kept = steps.map((step: unknown) => withRuns(step, isObject(step) ? ownField(step, "nodeId") : undefined));
    if (kept.some((step, index) => step !== steps[index])) {
      state.steps = kept;
      changed = true;
    }
  }
  const inFlight: unknown = ownField(checkpoint.state, "inFlightChildRuns");
  if (isObject(inFlight)) {
    const entries = Object.entries(inFlight).map(([nodeId, entry]) => [nodeId, withRuns(entry, nodeId)] as const);
    if (entries.some(([nodeId, entry]) => entry !== ownField(inFlight, nodeId))) {
      const kept: Record<string, unknown> = {};
      for (const [nodeId, entry] of entries) setOwn(kept, nodeId, entry);
      state.inFlightChildRuns = kept;
      changed = true;
    }
  }
  return changed ? { ...checkpoint, state: state as JsonObject } : checkpoint;
}

const sharingGraphs = new WeakMap<object, boolean>();

/** Whether `workflow` has a `shareState` step at any depth (validation bounds the nesting). */
function sharesStateBelow(workflow: AgentWorkflow, depth = 0): boolean {
  const known = sharingGraphs.get(workflow);
  if (known !== undefined) return known;
  const nodes: unknown = ownField(workflow, "nodes");
  const found = depth <= MAX_WORKFLOW_NESTING_DEPTH && Array.isArray(nodes) && nodes.some((node: unknown) => {
    if (!isObject(node)) return false;
    if (sharedStateKeys(node as Pick<AgentWorkflowNode, "config">) !== undefined) return true;
    const config: unknown = ownField(node, "config");
    const graph: unknown = isObject(config) ? ownField(config, "workflow") : undefined;
    return isObject(graph) && sharesStateBelow(graph as unknown as AgentWorkflow, depth + 1);
  });
  sharingGraphs.set(workflow, found);
  return found;
}

function isCheckpoint(value: unknown): value is AgentWorkflowCheckpoint {
  return isObject(value) && isObject(ownField(value, "state"));
}

/** The child with the parent's committed values as the defaults of the shared channels. */
export function seedSharedChannels(child: AgentWorkflow, keys: readonly string[], parentState: JsonObject | undefined): AgentWorkflow {
  if (parentState === undefined) return child;
  const channels = channelsOf(child);
  const seeded: Record<string, unknown> = { ...channels };
  for (const key of keys) {
    if (UNSAFE_CHANNELS.has(key)) continue;
    const channel = ownField(channels, key);
    if (!isObject(channel) || !Object.hasOwn(parentState, key)) continue;
    setOwn(seeded, key, { ...channel, default: JSON.parse(JSON.stringify(ownField(parentState, key))) as JsonValue });
  }
  return { ...child, state: { ...(ownField(child, "state") as object), channels: seeded } } as unknown as AgentWorkflow;
}

/** The parent-channel update a child's final state amounts to, against the values it was seeded with. */
export function sharedStateUpdate(
  child: AgentWorkflow, keys: readonly string[], seed: JsonObject | undefined, finalState: JsonObject | undefined
): JsonObject {
  const update: Record<string, JsonValue> = {};
  const channels = channelsOf(child);
  for (const key of keys) {
    if (UNSAFE_CHANNELS.has(key) || finalState === undefined || !Object.hasOwn(finalState, key)) continue;
    const final = ownField(finalState, key) as JsonValue;
    const was = seed !== undefined && Object.hasOwn(seed, key) ? ownField(seed, key) as JsonValue : ownField(ownField(channels, key) as object, "default") as JsonValue | undefined;
    const reducer = ownField(ownField(channels, key) as object, "reducer");
    if (reducer === "sum" && typeof final === "number") {
      const delta = final - (typeof was === "number" ? was : 0);
      if (delta !== 0) setOwn(update, key, delta);
    } else if (reducer === "append" && Array.isArray(final)) {
      const items = final.slice(Array.isArray(was) ? was.length : 0);
      if (items.length > 0) setOwn(update, key, items);
    } else if (reducer === "merge" && isObject(final)) {
      const before = isObject(was) ? was : {};
      const changed = Object.fromEntries(Object.entries(final).filter(([name, value]) => !same(value, ownField(before, name))));
      if (Object.keys(changed).length > 0) setOwn(update, key, changed);
    } else if (reducer === "messages" && Array.isArray(final)) {
      // Each seeded message matches at most one identical message of the child, so a repeated id-less message is kept.
      const unmatched = [...(Array.isArray(was) ? was : [])];
      const fresh = final.filter((message) => {
        const at = unmatched.findIndex((old) => same(old, message));
        if (at < 0) return true;
        unmatched.splice(at, 1);
        return false;
      });
      if (fresh.length > 0) setOwn(update, key, fresh);
    } else if (!same(final, was)) {
      setOwn(update, key, final);
    }
  }
  return update;
}

/** The child's final channel values from its last checkpoint. */
export function childFinalState(checkpoints: readonly { readonly state: JsonObject }[]): JsonObject | undefined {
  const last = checkpoints.at(-1);
  const state = last === undefined ? undefined : ownStateData(last.state, "state");
  return isObject(state) ? state : undefined;
}

/** `config.shareState` checks for one node: a list of distinct names both graphs declare with the same reducer. */
export function shareStateIssues(
  node: Pick<AgentWorkflowNode, "id" | "kind" | "config">, path: string, parent: AgentWorkflow | undefined
): AgentWorkflowIssue[] {
  const config: unknown = ownField(node, "config");
  const keys = isObject(config) ? ownField(config, "shareState") : undefined;
  if (keys === undefined) return [];
  const issue = (message: string): AgentWorkflowIssue => ({ severity: "error", path: `${path}.config.shareState`, message, nodeId: node.id });
  if (node.kind !== "workflow") return [issue("shareState is only supported on workflow nodes.")];
  if (ownField(node, "cache") !== undefined) return [{ ...issue("shareState cannot be combined with cache: the step's state update depends on the parent's shared values, which the cache key does not include."), path: `${path}.cache` }];
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string" || key.length === 0) || new Set(keys).size !== keys.length) {
    return [issue("shareState must be a list of distinct channel names.")];
  }
  const reserved = (keys as string[]).find((key) => UNSAFE_CHANNELS.has(key));
  if (reserved !== undefined) return [issue(`shareState channel "${reserved}" is not a channel name.`)];
  const child = isObject(config) ? ownField(config, "workflow") : undefined;
  if (parent === undefined || !isObject(child)) return [];
  const own = channelsOf(parent), theirs = channelsOf(child as unknown as AgentWorkflow);
  return (keys as string[]).flatMap((key) => {
    const a = ownField(own, key), b = ownField(theirs, key);
    if (!isObject(a)) return [issue(`shareState channel "${key}" is not declared by this workflow.`)];
    if (!isObject(b)) return [issue(`shareState channel "${key}" is not declared by the child workflow.`)];
    return ownField(a, "reducer") === ownField(b, "reducer") ? [] : [issue(`shareState channel "${key}" has a different reducer in the child workflow.`)];
  });
}

/**
 * The result of a `shareState` step that is the run's output node or its last step: the child's own output. The step's node
 * output is the change it wrote to the shared channels (conditions and `{{nodes.<id>}}` read that), so the run's output is read
 * from the step's envelope instead. The result is wrapped, so a child result of `null` is told from no result; undefined for any other step.
 */
export function shareStateResult(
  workflow: AgentWorkflow, state: { readonly steps: readonly { readonly nodeId: string; readonly output?: unknown }[] }, nodeId: string
): { readonly value: JsonValue } | undefined {
  const node = workflow.nodes.find((item) => item.id === nodeId);
  if (node === undefined || node.kind !== "workflow" || sharedStateKeys(node) === undefined) return undefined;
  const output = [...state.steps].reverse().find((step) => step.nodeId === nodeId && step.output !== undefined)?.output;
  return isObject(output) && Object.hasOwn(output, "omegaCommand") && Object.hasOwn(output, "output") ? { value: ownField(output, "output") as JsonValue } : undefined;
}
