// The child graphs a saved point's run record holds: one concern, pure. A workflow or map step that ran a child graph
// keeps that child run on its step record (`state.steps[*].childRuns[*]`): its status, its steps' statuses, and, while
// it is the step's newest record, the checkpoints it saved (the last one is the state it ended with). This reads them
// from the checkpoint the history page already has, so a child that ran to its end shows what it did; a waiting or
// failed child at the saved point's next step is read with `subgraphs=true` instead (SubgraphState.tsx).

import { NODE_STATUS_LOOK } from "../run/status.js";
import { recordedStatus } from "../story/step-rows.js";

/** One child run a step recorded, as the saved point holds it. */
export interface RecordedChild {
  /** The parent's node that ran the child. */
  readonly node: string;
  /** The child run's id. */
  readonly runId: string;
  /** Where it sits from the top (`research:deep`): a thread history read with this `checkpointNs` lists its own saved points. */
  readonly namespace: string;
  /** The map item position; absent for a workflow step. */
  readonly index?: number;
  /** The child run's own status ("succeeded", "cancelled", ...). */
  readonly status: string;
  /** The parent's step (0-based superstep) the child ran in, when the step record says. */
  readonly superstep: number | undefined;
  /** The child's steps in the order they ran: node id and the status word the map uses. */
  readonly steps: readonly { readonly nodeId: string; readonly word: string }[];
  /** The state the child ended with (its last saved checkpoint, without its step list), when it saved one. */
  readonly values: Readonly<Record<string, unknown>> | undefined;
  /** A map item's output once it succeeded. */
  readonly output: unknown;
  /** The child's own child runs, read the same way. */
  readonly children: readonly RecordedChild[];
}

/** How many child levels are read; deeper ones are left out. */
const DEPTH = 4;
/** Statuses a `subgraphs=true` read reports (a child the run stopped in), so they are not repeated here at the top. */
const OPEN: ReadonlySet<string> = new Set(["waiting", "failed", "running"]);

type Fields = Readonly<Record<string, unknown>>;
const object = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Fields, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
const list = (value: unknown): Fields[] => Array.isArray(value) ? value.filter(object) : [];

/** The map's word for a recorded step status ("Done", "Failed"), "Skipped" for a step a route left out. */
export function stepWord(status: string, error: unknown): string {
  if (status === "skipped") return "Skipped";
  return NODE_STATUS_LOOK[status === "cancelled" ? "cancelled" : recordedStatus(status, error)].word;
}

/**
 * The child runs `state`'s step records hold, oldest step first. At the top level a child the run stopped in (waiting,
 * failed or running) is left out: the saved point's `subgraphs=true` read shows it with its own state.
 */
export function recordedChildren(state: unknown, depth = 1, prefix = ""): RecordedChild[] {
  if (!object(state) || depth > DEPTH) return [];
  const found: RecordedChild[] = [];
  for (const step of list(own(state, "steps"))) {
    const node = own(step, "nodeId"), superstep = own(step, "superstep");
    if (typeof node !== "string") continue;
    for (const child of list(own(step, "childRuns"))) {
      const status = own(child, "status"), index = own(child, "index"), runId = own(child, "runId");
      if (typeof status !== "string" || typeof runId !== "string" || (depth === 1 && OPEN.has(status))) continue;
      // The state it ended with: its last saved checkpoint's (a waiting child's own checkpoint, else the last kept one).
      const saved = own(child, "checkpoint") ?? list(own(child, "checkpoints")).at(-1);
      const last = object(saved) && object(own(saved, "state")) ? own(saved, "state") as Fields : undefined;
      found.push(withState({
        node, runId, namespace: prefix === "" ? node : `${prefix}:${node}`, ...(typeof index === "number" ? { index } : {}), status,
        superstep: typeof superstep === "number" ? superstep : undefined, steps: [], values: undefined, output: own(child, "output"), children: []
      }, last, list(own(child, "steps")), depth));
    }
  }
  return found;
}

/**
 * `child` with the state it ended with (`last`, a saved checkpoint's state) and its steps: the full step records `last`
 * holds, else `summary` (statuses only). A grandchild's parent keeps no saved point of it, so its state is read from
 * its own saved points later (SubgraphState.tsx) and set here the same way.
 */
export function withState(child: RecordedChild, last: Fields | undefined, summary: readonly Fields[] = [], depth = child.namespace.split(":").length): RecordedChild {
  const full = last === undefined ? undefined : list(own(last, "steps"));
  const records = full !== undefined && full.length > 0 ? full : summary;
  return {
    ...child,
    steps: records.flatMap((record) => {
      const id = own(record, "nodeId"), done = own(record, "status");
      return typeof id === "string" && typeof done === "string" ? [{ nodeId: id, word: stepWord(done, own(record, "error")) }] : [];
    }),
    values: last === undefined ? undefined : Object.fromEntries(Object.entries(last).filter(([key]) => key !== "steps")),
    children: recordedChildren({ steps: records }, depth + 1, child.namespace)
  };
}

/**
 * Whether a saved point may hold a nested graph: a bridge entry's checkpoint (its children are read natively), a state
 * with no workflow step list, or one whose steps recorded a child run. A workflow state whose steps ran none has none.
 */
export function mayHoldChildren(state: unknown): boolean {
  if (!object(state) || object(own(state, "bridge"))) return true;
  const steps = own(state, "steps");
  return !Array.isArray(steps) || list(steps).some((step) => list(own(step, "childRuns")).length > 0);
}
