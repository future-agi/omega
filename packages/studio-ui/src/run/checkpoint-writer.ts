// The node that wrote a checkpoint: one concern, pure, the one rule the chat edit and the fork panel's state edit share.
// `completedNodeIds` is everything finished up to a checkpoint, not its last writer, and a bridge run keeps ONE superstep
// for every step, so the superstep cannot name it: the writer is what the checkpoint's PARENT scheduled next.

import type { StudioRunView } from "@omega/studio-protocol/client";
import { own } from "../util/shared-guards.js";

/** LangGraph's name for the writer of an input checkpoint (nothing ran before it). */
export const INPUT_NODE = "__start__";


/** The phases of the adapter's synthetic terminal checkpoint (a paused, failed or finished run's last entry). */
const TERMINAL_PHASES: ReadonlySet<unknown> = new Set(["waiting", "failed", "finished"]);

/** A checkpoint the SDK made (it holds `state.bridge.sdkCheckpoint`), as against the terminal the adapter adds itself. */
const isNative = (checkpoint: unknown): boolean => own(own(own(checkpoint, "state"), "bridge"), "sdkCheckpoint") !== undefined;

/**
 * The node that wrote the checkpoint at `index`: the node its PARENT checkpoint (the one before it in the run's list)
 * scheduled next, which is what LangGraph ran to produce it. The parent is the nearest EARLIER native checkpoint: the
 * adapter's list is [...previous, ...mapped, terminal], and a terminal it made up (waiting, failed or finished, with no SDK
 * checkpoint, its next hard-coded) is skipped, so after a resume the first new checkpoint's parent is the last real one.
 * Never the superstep. No parent: the input node. Several
 * nodes next: the one whose succeeded step's output holds `channel`, when exactly one does; else undefined (the data
 * cannot say). A parent that scheduled nothing: undefined.
 */
export function checkpointWriter(view: Pick<StudioRunView, "steps" | "checkpoints">, index: number, channel: string): string | undefined {
  let parent: StudioRunView["checkpoints"][number] | undefined;
  for (let at = index - 1; at >= 0 && parent === undefined; at--) {
    const candidate = view.checkpoints[at]!;
    if (!TERMINAL_PHASES.has(candidate.phase) || isNative(candidate)) parent = candidate;
  }
  if (parent === undefined) return INPUT_NODE;
  const next = own(parent, "nextNodeIds");
  const nodes = Array.isArray(next) ? [...new Set(next.filter((node): node is string => typeof node === "string"))] : [];
  if (nodes.length === 1) return nodes[0];
  if (nodes.length === 0) return undefined;
  const wrote = nodes.filter((node) => view.steps.some((step) => step.status === "succeeded" && step.nodeId === node && own(step.output, channel) !== undefined));
  return wrote.length === 1 ? wrote[0] : undefined;
}
