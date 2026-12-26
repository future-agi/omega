// A turn's run record, its Timing and Run this turn again, asked for from any turn's ⋯ (app/workspace-actions.tsx): one
// concern. For the turn the page shows they happen at once; for another turn, once the page has moved to it (the run
// record and Timing go with the map, which shows one turn at a time, and a replay starts from the turn shown).

import { useCallback, useEffect, useRef, useState } from "react";
import type { RunDrawerControl } from "./run-drawer.js";

/** The drawers a turn can ask for: its run record, Timing, the program's output, its state editor and its subagents. */
export type TurnDrawer = "audit" | "trace" | "output" | "edit-state" | "subagents";

export interface TurnMovesInput {
  /** The run the route names. */
  readonly routeRunId: string | undefined;
  /** The run the page shows (undefined while it is gone). */
  readonly runId: string | undefined;
  /** The run the shown model was read for (the page has read the turn it moved to). */
  readonly modelRunId: string | undefined;
  readonly drawers: RunDrawerControl;
  /** Runs the shown turn again, with the page's run settings. */
  readonly runAgain: () => void;
  /** Moves the page to a run of the conversation. */
  readonly showRun: (runId: string) => void;
}

export interface TurnMoves {
  /** Opens a turn's run record ("audit"), Timing ("trace"), the program's output ("output"), state editor ("edit-state") or subagents, moving the page to that turn first. */
  readonly openDrawer: (runId: string, drawer: TurnDrawer, focus?: string) => void;
  /** Runs a turn again as a version of it, moving the page to that turn first. */
  readonly runTurnAgain: (runId: string) => void;
}

export function useTurnMoves({ routeRunId, runId, modelRunId, drawers, runAgain, showRun }: TurnMovesInput): TurnMoves {
  const latest = useRef({ runAgain, showRun });
  latest.current = { runAgain, showRun };
  // A turn's Run record or Timing asked for while another turn is shown: the page moves to that turn, then opens it.
  const [drawerFor, setDrawerFor] = useState<{ readonly runId: string; readonly drawer: TurnDrawer; readonly focus?: string | undefined } | undefined>();
  const openDrawer = useCallback((id: string, drawer: TurnDrawer, focus?: string) => {
    if (id === routeRunId) (focus === undefined ? drawers.openDrawer(drawer) : drawers.openDrawer(drawer, focus));
    else { setDrawerFor({ runId: id, drawer, focus }); latest.current.showRun(id); }
  }, [routeRunId, drawers]);
  useEffect(() => {
    // The state editor edits the model it is given: it opens only once the page has read the turn it moved to.
    if (drawerFor !== undefined && drawerFor.runId === runId && (drawerFor.drawer !== "edit-state" || modelRunId === runId)) {
      (drawerFor.focus === undefined ? drawers.openDrawer(drawerFor.drawer) : drawers.openDrawer(drawerFor.drawer, drawerFor.focus)); setDrawerFor(undefined);
    }
  }, [drawerFor, runId, modelRunId, drawers]);
  // Run this turn again: the shown turn at once; another, once the page has moved to it and read it.
  const [againFor, setAgainFor] = useState<string | undefined>();
  const runTurnAgain = useCallback((id: string) => {
    if (id === routeRunId) latest.current.runAgain();
    else { setAgainFor(id); latest.current.showRun(id); }
  }, [routeRunId]);
  useEffect(() => {
    if (againFor !== undefined && againFor === runId && modelRunId === runId) { setAgainFor(undefined); latest.current.runAgain(); }
  }, [againFor, runId, modelRunId]);
  return { openDrawer, runTurnAgain };
}
