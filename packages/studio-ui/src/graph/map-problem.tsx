// A map that cannot be drawn (STUDIO-10X §6.5 "Cannot be drawn", lane S2-GRAPH-B): one concern. Whatever stops the map
// (an error from the layout, caught where the layout is called, or an error while drawing it, caught by MapBoundary
// round the whole map) gives one quiet state in its place: "The map couldn't be drawn: <reason>. The conversation still
// works." and Show the graph as a list. The list is the graph in words: every step in reading order with its kind and
// status (a rejected approval reads Rejected, as its card does), each a button that selects it (as a card does), and where each one goes next with the condition that sends it
// there, so nothing the map would have said is lost. Never a blank page: before this lane, three edges between one pair
// of steps made dagre throw and React unmounted the whole page.

import { Component, useState, type ReactElement, type ReactNode } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import type { NodeStatus } from "../run/status.js";
import { loopFacts, type LoopFacts } from "./back-edges.js";
import { listedStatusLook } from "./card-look.js";
import type { CanvasOverlay } from "./flow.js";
import { layoutGraph, type GraphLayout, type LayoutOptions } from "./layout.js";
import { edgeText, readingOrder } from "./model.js";
import { kindWord, nodeName } from "./node-words.js";

type Doc = Parameters<typeof layoutGraph>[0];

/** An error's own words, whatever was thrown. */
const said = (error: unknown): string => {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
  return text.trim() === "" ? "no message" : text.trim();
};

/** The reason the sentence gives, for an error from the layout and for one while drawing the map. */
export const layoutReason = (error: unknown): string => `its layout stopped with an error (${said(error)})`;
export const drawingReason = (error: unknown): string => `drawing it stopped with an error (${said(error)})`;

/** The layout, or why there is none (then an empty layout, so the map's hooks run the same either way). */
export function tryLayout(doc: Doc, options?: LayoutOptions): { readonly layout: GraphLayout; readonly problem: string | undefined } {
  try {
    return { layout: layoutGraph(doc, options), problem: undefined };
  } catch (error) {
    let loops: LoopFacts;
    try { loops = loopFacts(doc); } catch { loops = { back: new Set(), self: new Set(), bodies: new Map() }; }
    const none = { x: 0, y: 0, width: 0, height: 0 };
    return { layout: { nodes: [], width: 0, height: 0, routes: new Map(), forward: new Map(), extent: none, loops }, problem: layoutReason(error) };
  }
}

export interface MapProblemProps {
  readonly graph: StudioGraphDocument;
  readonly statuses: Readonly<Record<string, NodeStatus>> | undefined;
  /** Approval nodes a person rejected: they read Rejected, not Failed. */
  readonly rejected?: ReadonlySet<string> | undefined;
  /** The overlay's card facts (a rejected approval reads Rejected); the statuses alone when undefined. */
  readonly cards?: CanvasOverlay["cards"];
  readonly reason: string;
  readonly onSelectNode: (nodeId: string) => void;
}

/** The state in the map's place: the sentence, and the graph as a list behind one button. */
export function MapProblem({ graph, statuses, rejected, cards, reason, onSelectNode }: MapProblemProps): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div className="canvas map-problem" data-testid="map-problem">
      <p className="problem" role="alert" data-testid="map-problem-text">{`The map couldn't be drawn: ${reason}. The conversation still works.`}</p>
      <button type="button" className="text-button map-problem-list" data-testid="map-problem-list" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide the list" : "Show the graph as a list"}
      </button>
      {open && <MapList graph={graph} statuses={statuses} rejected={rejected} cards={cards} onSelectNode={onSelectNode} />}
    </div>
  );
}

/** Every step in reading order (kind, status, the group it is in) and where it goes next, with each condition. */
export function MapList({ graph, statuses, rejected, cards, onSelectNode }: Omit<MapProblemProps, "reason">): ReactElement {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return (
    <ol className="map-list" data-testid="map-list" aria-label="The graph as a list">
      {readingOrder(graph).map((node) => {
        const status = statuses === undefined || node.parentId !== null ? undefined : listedStatusLook(statuses[node.id] ?? "not-run", cards?.get(node.id), rejected?.has(node.id)).word;
        const parent = node.parentId === null ? undefined : byId.get(node.parentId);
        const next = graph.edges.filter((edge) => edge.source === node.id).map((edge) => {
          const target = byId.get(edge.target);
          const condition = edgeText(edge)?.full;
          return `${target === undefined ? edge.target : nodeName(target)}${condition === undefined ? "" : ` (${condition})`}`;
        });
        return (
          <li key={node.id} className="map-list-step" data-testid="map-list-step" data-node-id={node.id}>
            <button type="button" className="text-button" onClick={() => onSelectNode(node.id)}>
              <span className="map-list-name">{nodeName(node)}</span>
              <span className="map-list-kind">{kindWord(node.kind)}</span>
              {status !== undefined && <span className="map-list-status">{status}</span>}
            </button>
            {parent !== undefined && <span className="map-list-where">{`inside ${nodeName(parent)}`}</span>}
            {next.length > 0 && <span className="map-list-next" data-testid="map-list-next">{`→ ${next.join(" · ")}`}</span>}
          </li>
        );
      })}
    </ol>
  );
}

interface BoundaryProps {
  /** A new graph, run or mode tries the map again. */
  readonly resetKey: string;
  readonly fallback: (reason: string) => ReactNode;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly key: string;
  readonly reason: string | undefined;
}

/** Round the whole map: an error while drawing it gives the state above instead of unmounting the page. */
export class MapBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { key: this.props.resetKey, reason: undefined };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { reason: drawingReason(error) };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    return props.resetKey === state.key ? null : { key: props.resetKey, reason: undefined };
  }

  override render(): ReactNode {
    return this.state.reason === undefined ? this.props.children : this.props.fallback(this.state.reason);
  }
}
