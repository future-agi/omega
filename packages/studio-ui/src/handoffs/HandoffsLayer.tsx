// The handoffs on the map (STUDIO-10X §6.5 edge grammar, "Handoff (teams)"): a canvas layer, one concern. A graph with
// agent nodes reads the routes its agent specs declare, and when there are any each is drawn as a long-dash curve
// between its two nodes, with a lock where its policy requires approval; the shown run's delegations each draw their
// route once (the route turns solid, with its count). There is no toggle (the spec cuts the corner toggle): a team with
// no handoffs draws nothing. A click on a route opens its card: the policy, the approval it needs and this run's
// delegations. Nothing here runs or decides anything.

import { Panel, useStore, ViewportPortal } from "@xyflow/react";
import { useMemo, useState, type KeyboardEvent, type ReactElement } from "react";
import { foldStudioHandoffs, type StudioGraphDocument, type StudioHandoffRouteFold } from "@omega/studio-protocol/client";
import { isGraphRoute } from "../router/routes.js";
import { useRoute } from "../router/useRoute.js";
import { HandoffCard } from "./HandoffCard.js";
import { routePath, type Box } from "./route-geometry.js";
import { useHandoffDelegations, useHandoffGraph } from "./useHandoffs.js";
import "./handoffs.css";

export interface CanvasLayerProps {
  readonly graph: StudioGraphDocument;
}

export function HandoffsLayer({ graph }: CanvasLayerProps): ReactElement | null {
  const agents = graph.nodes.some((node) => node.kind === "agent" && node.parentId === null);
  const [openRoute, setOpenRoute] = useState<string | undefined>(undefined);
  const [route] = useRoute();
  const runId = isGraphRoute(route) ? route.runId : undefined;
  const handoffs = useHandoffGraph(graph.entryId, agents);
  const delegations = useHandoffDelegations(runId, agents);
  const doc = handoffs.state === "ready" ? handoffs.value : undefined;
  const fold = useMemo(() => doc === undefined ? undefined : foldStudioHandoffs(doc, delegations), [doc, delegations]);
  if (!agents || doc === undefined || fold === undefined || doc.routes.length === 0) return null;
  const open = fold.routes.find((item) => item.route.id === openRoute);
  return (
    <>
      <ViewportPortal>
        <RouteLines routes={fold.routes} open={openRoute} onOpen={setOpenRoute} />
      </ViewportPortal>
      {open !== undefined && (
        <Panel position="bottom-right" className="handoffs-card-corner">
          <HandoffCard fold={open} graph={doc} runId={runId} close={() => setOpenRoute(undefined)} />
        </Panel>
      )}
    </>
  );
}

function RouteLines({ routes, open, onOpen }: {
  readonly routes: readonly StudioHandoffRouteFold[]; readonly open: string | undefined; readonly onOpen: (id: string) => void;
}): ReactElement {
  const boxes = useStore((state) => {
    const out: Record<string, Box> = {};
    for (const [id, node] of state.nodeLookup) {
      const width = node.measured?.width ?? node.width ?? 0;
      const height = node.measured?.height ?? node.height ?? 0;
      out[id] = { x: node.internals.positionAbsolute.x, y: node.internals.positionAbsolute.y, width, height };
    }
    return JSON.stringify(out);
  });
  const paths = useMemo(() => {
    const placed = JSON.parse(boxes) as Record<string, Box>;
    const drawn = Object.values(placed).filter((box) => box.width > 0);
    return new Map(routes.flatMap(({ route }) => {
      const from = placed[route.fromNodeId], to = placed[route.toNodeId];
      return from === undefined || to === undefined || from.width === 0 || to.width === 0 ? [] : [[route.id, routePath(from, to, drawn)] as const];
    }));
  }, [boxes, routes]);
  return (
    <svg className="handoffs-lines" data-testid="handoffs-lines" aria-label="Handoff routes" role="group">
      {routes.map(({ route, delegations }) => {
        const path = paths.get(route.id);
        if (path === undefined) return null;
        const count = delegations.length;
        const activate = () => onOpen(route.id);
        const onKey = (event: KeyboardEvent<SVGGElement>) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } };
        const label = `Handoff ${route.fromAgentId} to ${route.toAgentId}${route.requireApproval ? ", needs approval" : ""}` +
          `${count > 0 ? `, delegated ${count} ${count === 1 ? "time" : "times"} in this run` : ""}`;
        return (
          <g key={route.id} className="handoff-route nopan nodrag" data-testid="handoff-route" data-route-id={route.id} data-from-node={route.fromNodeId}
            data-to-node={route.toNodeId} data-locked={route.requireApproval} data-delegations={count} data-open={open === route.id}
            role="button" tabIndex={0} aria-label={label} onClick={activate} onKeyDown={onKey}>
            <path className="handoff-hit" d={path.d} />
            <path className="handoff-line" d={path.d} data-delegated={count > 0} pathLength={1} />
            <circle className="handoff-handle" data-testid="handoff-handle" cx={path.middle.x} cy={path.middle.y} r={11} />
            {route.requireApproval && <LockGlyph x={path.middle.x} y={path.middle.y} />}
            {count > 0 && (
              <text className="handoff-count" data-testid="handoff-count" x={path.middle.x + (route.requireApproval ? 14 : 0)} y={path.middle.y - 10}>
                {`×${count}`}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function LockGlyph({ x, y }: { readonly x: number; readonly y: number }): ReactElement {
  return (
    <g className="handoff-lock" data-testid="handoff-lock" transform={`translate(${x - 7} ${y - 8})`}>
      <rect className="handoff-lock-back" x={-3} y={-2} width={20} height={20} rx={10} />
      <rect className="handoff-lock-body" x={1.5} y={7} width={11} height={8} rx={1.5} />
      <path className="handoff-lock-shackle" d="M4 7V5a3 3 0 0 1 6 0v2" />
    </g>
  );
}
