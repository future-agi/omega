// The Calls tab's content for one node of a run: one concern. It reads the node's calls (following the run while
// it executes, so streamed text and new calls appear as they happen) and shows them, with where the node's steps came
// from once the run has been read (a fork or replay takes some from its parent, whose calls stay there).

import type { ReactElement } from "react";
import { nodeOrigins } from "../fork/lineage.js";
import { useParentRun } from "../fork/useParentRun.js";
import type { RunModel } from "../run/run-model.js";
import { CallsTab } from "./CallsTab.js";
import { callsInside, type CallsInside } from "./calls-inside.js";
import { useNodeCalls } from "./useNodeCalls.js";
import "./calls.css";

const LIVE: ReadonlySet<string> = new Set(["starting", "running", "waiting"]);

export interface NodeCallsProps {
  readonly run: RunModel;
  readonly nodeId: string;
  /** Opens the run this one came from, at this node's Calls. */
  readonly openParent?: ((runId: string) => void) | undefined;
  /** Every call open, with no toggle of its own (the step view's Show every call). */
  readonly expanded?: boolean;
  /** A node of an open child graph: its calls are read by its own node id and kept to those made while its record ran. */
  readonly inside?: CallsInside | undefined;
}

export function NodeCalls({ run, nodeId, openParent, expanded = false, inside }: NodeCallsProps): ReactElement {
  const follow = LIVE.has(run.status);
  const state = callsInside(useNodeCalls(run.runId, inside?.localId ?? nodeId, follow, `${run.status}:${run.nodes[nodeId] ?? ""}`, inside?.ns), inside);
  const parent = useParentRun(run);
  // A child step ran in its child run (once, when it has a record), never taken from a parent run.
  const lineage = inside !== undefined ? { origins: { own: inside.record === undefined ? 0 : 1, taken: [] }, parent: undefined, openParent }
    : run.view === undefined ? undefined : { origins: nodeOrigins(run.view, nodeId), parent, openParent };
  return <CallsTab state={state} running={follow} lineage={lineage} expanded={expanded} />;
}
