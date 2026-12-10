// A subagent's deep link (router/routes.ts `subagent=<sessionId>`, built by `subagentDeepLink`): one concern. With a run
// selected, the page opens the Subagents drawer at that session (DrawerProps.focus: the panel selects, opens and
// focuses its row). Closing the drawer takes `subagent` out of the URL, replacing the history entry, so a reload or
// Back does not open it again; a route that names no run yet waits for one.

import { useEffect, useRef } from "react";
import type { GraphRoute } from "../router/routes.js";
import type { RunDrawerControl } from "./run-drawer.js";

export interface SubagentDeepLinkInput {
  readonly route: GraphRoute;
  /** The run the page shows (undefined before one is chosen, or while it is gone). */
  readonly runId: string | undefined;
  readonly drawers: RunDrawerControl;
  readonly navigate: (route: GraphRoute, options?: { readonly replace?: boolean }) => void;
}

export const SUBAGENTS_DRAWER = "subagents";

export function useSubagentDeepLink({ route, runId, drawers, navigate }: SubagentDeepLinkInput): void {
  const subagent = route.subagent;
  // Set once the drawer this link opened is on screen; its closing then clears the link.
  const opened = useRef<"asked" | "shown" | undefined>(undefined);
  const latest = useRef({ route, navigate });
  latest.current = { route, navigate };
  useEffect(() => {
    if (subagent === undefined || runId === undefined) return;
    drawers.openDrawer(SUBAGENTS_DRAWER, subagent);
    opened.current = "asked";
    // The link opens once for each session and run it names.
  }, [subagent, runId]);
  const showing = drawers.open?.id === SUBAGENTS_DRAWER;
  useEffect(() => {
    if (showing) { if (opened.current === "asked") opened.current = "shown"; return; }
    if (opened.current !== "shown") return;
    opened.current = undefined;
    const { route: current, navigate: go } = latest.current;
    if (current.subagent !== undefined) go({ ...current, subagent: undefined }, { replace: true });
  }, [showing]);
}
