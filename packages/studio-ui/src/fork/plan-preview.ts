// The map in preview mode (STUDIO-10X §6.5): one concern. While an editor in the left column holds the server's plan for
// a fork or a rerun, the full map on the right draws that plan, never the old path: reused steps as Reused, edited steps
// and steps that run again with new settings marked ◆, steps that run again as ↻ Will run, steps that no longer run as
// Won't run (faded, struck), the new path's edges dotted and the old path's struck, and the head says "Preview ·
// nothing has run yet". The editor publishes the plan it shows and takes it back when it closes; the map only reads.

import { useSyncExternalStore } from "react";
import type { StudioForkPlan } from "@omega/studio-protocol/client";
import type { CanvasOverlay } from "../graph/flow.js";

let shown: StudioForkPlan | undefined;
const listeners = new Set<() => void>();

/** The plan an editor shows now (undefined: none; the map draws the turn). */
export function publishPlanPreview(plan: StudioForkPlan | undefined): void {
  if (plan === shown) return;
  shown = plan;
  for (const listener of listeners) listener();
}

export function usePlanPreview(): StudioForkPlan | undefined {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => shown);
}

/** The words the map's head says while a plan is previewed. */
export const PREVIEW_WORDS = "Preview · nothing has run yet";

/**
 * The overlay with the plan laid over it: what the plan reuses keeps its look (Reused), what runs again reads ↻ Will run
 * with no time or output from before (it has not run yet), what it changes is marked, what it no longer runs reads Won't
 * run (faded, struck), only the edges between reused steps stay taken (the old path is never lit during a preview), and
 * the edges the new path takes are dotted while those it no longer takes are struck (`reroute`).
 */
export function withPlanPreview(overlay: CanvasOverlay, plan: StudioForkPlan, edges: ReadonlyArray<{ readonly id: string; readonly source: string; readonly target: string }>): CanvasOverlay {
  const changed = new Set([...plan.editedNodeIds, ...(plan.settings?.changedNodeIds ?? [])]);
  const kept = new Set(plan.inheritedNodeIds);
  const reused = new Set(plan.inheritedNodeIds.filter((id) => !changed.has(id)));
  const again = new Set(plan.willRun.filter((id) => !kept.has(id)));
  const statuses = overlay.statuses === undefined ? undefined
    : Object.fromEntries(Object.entries(overlay.statuses).map(([id, status]) => [id, again.has(id) ? "not-run" as const : status]));
  const cards = overlay.cards === undefined ? undefined : new Map([...overlay.cards].filter(([id]) => !again.has(id)));
  const between = new Set(edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)).map((edge) => edge.id));
  return {
    ...overlay,
    statuses,
    ...(cards === undefined ? {} : { cards }),
    taken: new Set([...overlay.taken].filter((id) => between.has(id))),
    edited: changed,
    inherited: reused,
    dimmed: new Set([...(overlay.dimmed ?? []), ...plan.nowUnreachable]),
    running: new Set<string>(),
    earlierAt: undefined,
    plan: {
      willRun: again,
      wontRun: new Set(plan.nowUnreachable.filter((id) => !again.has(id))),
      addedEdges: new Set(plan.reroute.addedEdgeIds),
      removedEdges: new Set(plan.reroute.removedEdgeIds)
    }
  };
}
