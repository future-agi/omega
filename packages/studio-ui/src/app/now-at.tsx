// The "Now at" strip (phone): one concern. Below 1024 px the map is out of sight behind "Map", so the story's top says where the
// shown run is, in the map's words: the step running now, else the one waiting, paused or stopped, else the last one done.
// Once the run has finished, the strip says it finished there ("Finished at: Output"); a paused run says "Paused before: Final". A tap opens the map. Pure choice (`nowAt`), one small component. With the run given, the strip's word is the run's own status
// (run/status.ts `runLook`, the run bar's word), so the top and the run bar say the same status for a run (no Done above a body that says Running).

import type { ReactElement } from "react";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { nodeLook, runLook, type NodeStatus, type RunPhase } from "../run/status.js";

export interface NowAt {
  readonly nodeId: string;
  readonly name: string;
  readonly status: NodeStatus;
}

/** Statuses that name where a run is stuck or busy, most urgent first. */
const URGENT: readonly NodeStatus[] = ["running", "waiting", "paused", "interrupted", "failed", "cancelled"];

/** The step the run is at: an urgent one, else the last step (in the graph's order) that is done; undefined before any step ran. */
export function nowAt(graph: Pick<StudioGraphDocument, "nodes"> | undefined, statuses: Readonly<Record<string, NodeStatus>> | undefined): NowAt | undefined {
  if (graph === undefined || statuses === undefined) return undefined;
  const status = (id: string): NodeStatus | undefined => (Object.hasOwn(statuses, id) ? statuses[id] : undefined);
  const nodes = graph.nodes.filter((node) => node.parentId === null);
  for (const wanted of URGENT) {
    const found = nodes.find((node) => status(node.id) === wanted);
    if (found !== undefined) return { nodeId: found.id, name: nodeName(found), status: wanted };
  }
  const done = nodes.filter((node) => status(node.id) === "done");
  const last = done[done.length - 1];
  return last === undefined ? undefined : { nodeId: last.id, name: nodeName(last), status: "done" };
}

/** The run the strip is about: its status, and its view to tell a rejected approval. */
export interface NowAtRun { readonly status: RunPhase; readonly view: Pick<StudioRunView, "steps"> | undefined }

/**
 * The strip: the step it is at, and the run's one status word when the run is given. Without the run, the step's own word; an
 * approval step a person rejected (`rejected`, the map's own set) reads Rejected, as on the map.
 */
export function NowAtStrip({ at, rejected, run, open }: {
  readonly at: NowAt; readonly rejected?: ReadonlySet<string> | undefined; readonly run?: NowAtRun | undefined; readonly open: () => void;
}): ReactElement {
  const word = run === undefined ? nodeLook(at.status, at.nodeId, rejected).word : runLook(run.status, run.view).word;
  // A run that ended well finished at its step; a paused run waits before its step.
  const where = run?.status === "succeeded" ? "Finished at" : run?.status === "paused" || at.status === "paused" ? "Paused before" : "Now at";
  return (
    <button type="button" className="now-at" data-testid="now-at-strip" data-status={run?.status ?? at.status} onClick={open}
      title={`${where}: ${at.name}. ${word}. Open the map`}>
      <span className="now-at-label">{where}: <strong>{at.name}</strong></span>
      <span className="now-at-word">{word}</span>
      <span className="now-at-open" aria-hidden="true">Map ›</span>
    </button>
  );
}
