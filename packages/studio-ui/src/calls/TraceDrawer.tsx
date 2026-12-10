// A turn's Timing as a drawer (behind the run's ⋯ menu), for the screens that draw no map beside the conversation (a
// task tree, a society). The agent workspace swaps its map pane instead (TimingView.tsx, STUDIO-10X §6.14). Both show the
// same rows from the same reads (useRunTrace.ts, trace-rows.ts): the turn, its steps and the model and tool calls
// inside them on one time axis, each in words; no run id and no file path (calm rule 9). With no map here, a step is
// named by its id in words, as the story does for a step the map does not hold.

import { useEffect, useRef, type ReactElement } from "react";
import { ownsModalFocus } from "../app/modal-stack.js";
import type { DrawerProps } from "../app/registry.js";
import { Icon } from "../icons/icons.js";
import { nodeTitle } from "../story/step-rows.js";
import { TimingBody } from "./TimingView.js";
import { useRunTrace } from "./useRunTrace.js";
import "../receipts/receipts.css";
import "./calls.css";

export { pageStateOf, TRACE_FOLLOW_MS } from "./useRunTrace.js";

export function TraceDrawer({ close, runId, run }: DrawerProps): ReactElement {
  const loaded = useRunTrace(runId, run);
  const drawer = useRef<HTMLElement>(null);
  useEffect(() => {
    // Escape is the top sheet's: not one already handled, nor one pressed while a shown modal is over the drawer.
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented && ownsModalFocus(drawer.current)) close(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
  return (
    <aside ref={drawer} className="drawer" role="dialog" aria-label="Timing" data-testid="trace-drawer">
      <header className="drawer-head">
        <h2 className="panel-title">Timing</h2>
        <button type="button" className="icon-button" aria-label="Close the timing" onClick={close} data-testid="drawer-close">
          <Icon name="cross" />
        </button>
      </header>
      <div className="drawer-body">
        <TimingBody loaded={loaded} run={run} runId={runId} title={(nodeId) => nodeTitle(undefined, nodeId)} actions={{}} />
      </div>
    </aside>
  );
}
