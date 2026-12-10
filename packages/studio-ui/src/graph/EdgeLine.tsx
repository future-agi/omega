// One edge (STUDIO-10X §6.5 "Edges", Temporal's grammar): declared and not taken is 1 px grey; taken in the turn shown
// is 2 px primary and solid (it turns solid, never redrawn); taken into a node running now is 2 px primary, dashed,
// moving forward (static under reduced motion); a fallback edge is dashed grey; an edge into a step that ran only after
// the moment shown is faded with it, unless the run had taken it by then (flow.ts). A forward edge runs along the
// route the layout gave it (forward-routes.ts): down out of its source, across in a gap between rows on a track of its
// own, down beside the cards of any row it skips and into its target. A condition sits on its edge as a pill ("route =
// refund"), in the primary tint once taken, where dagre kept room for it: on its own line, off every card and every
// other pill by construction. In this slice a pill is a label, never a button.
//
// A back edge (a loop) runs along the route the layout gave it (loop-routes.ts): out of its source's side, up a lane
// beside the cards and back into the step it returns to, with rounded corners and its arrow; its pill ("needs work ·
// max 3") sits where pills.ts put it (beside the lane, or on its own line where a lane has no room beside it). Every
// pill is off every card, loop line and other pill, and never wider than the room the layout kept for it (pill-size.ts);
// its whole text is one hover away. Should a face draw a text wider than that room, only the condition ends in "…": a
// loop's ceiling is drawn apart from it and is never cut. An edge a run was seen to take that no declaration drew (an
// observed graph) is dotted and says so on hover. Edges between one pair of steps share one line (parallel-edges.ts): the
// first declared draws it in the look of them all, the others keep their own path with no stroke (so each edge, with its
// own taken state, is still in the page), and each condition's pill sits on that line, stacked in declared order.

import { EdgeLabelRenderer, getSmoothStepPath, type EdgeProps } from "@xyflow/react";
import type { ReactElement } from "react";
import type { StudioFlowEdge } from "./flow.js";
import { drawnRoute } from "./forward-routes.js";
import type { Point } from "./loop-routes.js";
import type { EdgeText } from "./model.js";
import { pillWidth } from "./pill-size.js";

/** Where a loop's pill hangs from its point: its middle-left, its middle-right, or its middle (pills.ts). */
const LOOP_PILL_ANCHOR = { start: "translate(0, -50%)", end: "translate(-100%, -50%)", middle: "translate(-50%, -50%)" } as const;

export function edgeClass(data: StudioFlowEdge["data"]): string {
  // A shared line's other edges draw nothing: the first one draws the line for them all.
  if (data?.line?.drawn === false) return "edge-line shared";
  const look = data?.line ?? data;
  const taken = look?.taken === true && look.dimmed !== true;
  return ["edge-line", taken ? "taken" : "", taken && look?.running === true ? "running" : "", look?.fallback === true ? "fallback" : "",
    look?.dimmed === true ? "dimmed" : "", data?.route !== undefined ? "back" : "", data?.observed === true ? "observed" : ""].filter(Boolean).join(" ");
}

/**
 * The plan word on the path drawn (§6.5 preview mode, fork.css): an edge alone says its own; a shared line's first edge
 * says the line's (from all its edges, flow.ts), and its other edges, which draw nothing, say none. Pills keep their own.
 */
export function edgePlan(data: StudioFlowEdge["data"]): "added" | "removed" | undefined {
  if (data?.line !== undefined) return data.line.drawn ? data.line.plan : undefined;
  return data?.plan;
}

/** A polyline as an SVG path with its corners rounded (at most `radius`, less where a piece is short). */
export function roundedPath(points: readonly Point[], radius = 10): string {
  if (points.length === 0) return "";
  const parts = [`M ${points[0]!.x} ${points[0]!.y}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const [before, at, after] = [points[i - 1]!, points[i]!, points[i + 1]!];
    const r = Math.min(radius, Math.hypot(at.x - before.x, at.y - before.y) / 2, Math.hypot(after.x - at.x, after.y - at.y) / 2);
    const into = toward(at, before, r);
    const out = toward(at, after, r);
    parts.push(`L ${into.x} ${into.y}`, `Q ${at.x} ${at.y} ${out.x} ${out.y}`);
  }
  const last = points[points.length - 1]!;
  parts.push(`L ${last.x} ${last.y}`);
  return parts.join(" ");
}

function toward(from: Point, to: Point, distance: number): Point {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (length === 0) return from;
  return { x: from.x + ((to.x - from.x) / length) * distance, y: from.y + ((to.y - from.y) / length) * distance };
}

/** A pill's words: a loop's condition and its ceiling apart, so only the condition can ever end in "…". */
export function PillText({ text }: { readonly text: EdgeText }): ReactElement {
  const ceiling = text.ceiling !== undefined && text.short.endsWith(text.ceiling) ? text.ceiling : undefined;
  const condition = ceiling === undefined ? text.short : text.short.slice(0, text.short.length - ceiling.length);
  return (
    <>
      <span className="pill-cut">{condition}</span>
      {ceiling !== undefined && <span className="pill-ceiling" data-testid="pill-ceiling">{ceiling}</span>}
    </>
  );
}

export function EdgeLine(props: EdgeProps<StudioFlowEdge>): ReactElement {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, data } = props;
  const route = data?.route;
  // A forward edge runs along the route the layout gave it (its pill was given room on that line); for the moment a card
  // is drawn taller than the slot it was laid out in (until the layout catches up), the library's own step and middle.
  const place = route === undefined ? data?.forward : undefined;
  const drawn = place === undefined ? undefined : drawnRoute(place.points, sourceY, targetY);
  const [smooth, smoothX, smoothY] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12 });
  const path = route !== undefined ? roundedPath(route.points) : drawn !== undefined ? roundedPath(drawn, 8) : smooth;
  const taken = data?.taken === true;
  const shownTaken = taken && data?.dimmed !== true;
  const middle = drawn !== undefined && place?.pill !== undefined ? place.pill : { x: smoothX, y: smoothY };
  const label = route === undefined ? { ...middle, transform: "translate(-50%, -50%)" }
    : route.label === undefined ? undefined
      : { x: route.label.x, y: route.label.y, transform: LOOP_PILL_ANCHOR[route.label.align] };
  return (
    <>
      <path
        d={path} className={edgeClass(data)} fill="none" markerEnd={markerEnd}
        data-testid="studio-edge" data-edge-id={id} data-taken={taken ? "true" : "false"}
        data-running={data?.running === true ? "true" : undefined} data-dimmed={data?.dimmed === true ? "true" : undefined}
        data-back={route === undefined ? undefined : route.kind} data-observed={data?.observed === true ? "true" : undefined}
        data-routed={drawn === undefined ? undefined : "true"} data-line={data?.line?.lead} data-shared={data?.line?.drawn === false ? "true" : undefined}
        data-plan={edgePlan(data)}
      >
        {data?.observed === true && <title>Seen in a run; not declared in the code</title>}
      </path>
      {data?.text !== undefined && label !== undefined && (
        <EdgeLabelRenderer>
          <div
            className={["edge-label", "edge-pill", shownTaken ? "taken" : "", data.dimmed ? "dimmed" : "", route === undefined ? "" : "loop-pill"].filter(Boolean).join(" ")}
            title={data.text.full} data-testid="edge-label" data-pill-edge={id} data-pill-line={data.line?.lead} data-loop={route === undefined ? undefined : "true"}
            data-plan={data.plan}
            style={{ transform: `${label.transform} translate(${label.x}px, ${label.y}px)`, maxWidth: pillWidth(data.text.short) }}
          >
            <PillText text={data.text} />
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
