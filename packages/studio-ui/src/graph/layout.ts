// Positions for the graph document's nodes: one concern, pure. Each level (the top graph, and the child graph of each
// expanded `workflow` or `map` node) is laid out top to bottom by dagre, innermost first, so an expanded node becomes a
// group just large enough for its laid-out children, its pills and its loops.
//
// Room comes from what is drawn, never from fixed slots. A card's slot is the height the map measured for it
// (slot-heights.ts; the 76 px a card that ran takes until it is measured), so a failed step whose error runs to three
// lines makes its row taller and moves the rows below it down instead of covering them. A forward edge's condition pill
// is a box dagre places like a card (forward-routes.ts), so it is never on a card or on another pill, by construction.
// Two or more forward edges between one pair of steps are handed to dagre as one edge with room for all their pills and
// drawn as one line (parallel-edges.ts): dagre threw on three of them beside an edge that skips a row.
// Rows are top aligned, so a short card sits at the top of a taller row. Only forward edges rank the graph: an edge that
// goes back (back-edges.ts: a declared loop, a self loop, a cycle's closing edge) never changes a card's rank, so the
// step a loop returns to stays above the step that sends it back. Loops are then routed beside the cards, around every
// card and pill (loop-routes.ts), and their pills placed off every card, line and pill (pills.ts). A self loop's card
// keeps room on both sides for its hook and pill (the card stays centred in it, so a chain stays straight).
//
// Positions are top-left and, for a node inside a group, relative to that group (what @xyflow/react expects of a child
// node); routes and pills are in the map's own coordinates. The same graph with the same measured cards always gives
// the same positions; what a card says while a run goes never moves it (the slot keeps room for its status line before
// it has one), and a repeated step's Expanded list takes the room it needs for the whole turn.

import { Graph, layout } from "@dagrejs/dagre";
import type { StudioGraphDocument, StudioGraphNode } from "@omega/studio-protocol/client";
import { loopFacts, type LoopFacts } from "./back-edges.js";
import { forwardPillBox, forwardRoutes, type DagreEdge, type ForwardRoute } from "./forward-routes.js";
import { NODE_SEP, RANK_SEP, routeBackEdges, selfLoopReach, type Box, type LoopRoute } from "./loop-routes.js";
import { edgeText } from "./model.js";
import { drawnLines, memberRoutes, pairGroups, pillStacks, stackRoom } from "./parallel-edges.js";
import { placePills } from "./pills.js";

/** A card's width, and the slot a card takes until it is measured: the height of a card that ran (76 px; 56 before). */
export const NODE_WIDTH = 240;
export const NODE_HEIGHT = 76;
/** Space inside a group around its children, and the band at its top that holds its title. */
export const GROUP_PADDING = 20;
export const GROUP_HEADER = 32;
/** Space between two lines that pass through one row (dagre's `edgesep`). */
export const EDGE_SEP = 24;

export interface LaidOutNode {
  readonly id: string;
  readonly parentId: string | null;
  /** Top-left, relative to the parent group when there is one. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** An expanded `workflow` or `map` node drawn as a group around its children. */
  readonly group: boolean;
}

export interface GraphLayout {
  /** Parents before their children (the order @xyflow/react needs). */
  readonly nodes: readonly LaidOutNode[];
  readonly width: number;
  readonly height: number;
  /** Each back edge's route, in the map's own coordinates (a group's offset added), by edge id. */
  readonly routes: ReadonlyMap<string, LoopRoute>;
  /** Each forward edge's route and pill, in the map's own coordinates, by edge id. */
  readonly forward: ReadonlyMap<string, ForwardRoute>;
  /** The box the top level's cards, lines and pills take. */
  readonly extent: Box;
  readonly loops: LoopFacts;
}

export interface LayoutOptions {
  /** Each card's slot height (slot-heights.ts: what the map measured, and an Expanded list's room); NODE_HEIGHT when absent. */
  readonly heights?: ReadonlyMap<string, number>;
}

type Doc = Pick<StudioGraphDocument, "nodes" | "edges"> & Partial<Pick<StudioGraphDocument, "entryNodeIds">>;

export function layoutGraph(doc: Doc, options: LayoutOptions = {}): GraphLayout {
  const loops = loopFacts(doc);
  const children = new Map<string | null, StudioGraphNode[]>();
  for (const node of doc.nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const placed = new Map<string, LaidOutNode>();
  const context: LevelContext = { doc, children, placed, loops, heights: options.heights ?? new Map(), routes: new Map(), forward: new Map() };
  const top = layoutLevel(context, null);
  const ordered: LaidOutNode[] = [];
  const visit = (parentId: string | null) => {
    for (const node of children.get(parentId) ?? []) {
      const laid = placed.get(node.id);
      if (laid === undefined) continue;
      ordered.push(laid);
      if (laid.group) visit(node.id);
    }
  };
  visit(null);
  return {
    nodes: ordered, width: top.width, height: top.height, routes: absolute(context.routes, placed, shiftRoute),
    forward: absolute(context.forward, placed, shiftForward), extent: top.extent, loops
  };
}

interface LevelContext {
  readonly doc: Doc;
  readonly children: ReadonlyMap<string | null, StudioGraphNode[]>;
  readonly placed: Map<string, LaidOutNode>;
  readonly loops: LoopFacts;
  readonly heights: ReadonlyMap<string, number>;
  readonly routes: Map<string | null, LoopRoute[]>;
  readonly forward: Map<string | null, ForwardRoute[]>;
}

/** Lays out one level after its groups' insides; returns the level's own size and the box its cards, lines and pills take. */
function layoutLevel(context: LevelContext, parentId: string | null): { readonly width: number; readonly height: number; readonly extent: Box } {
  const { doc, children, placed, loops } = context;
  const nodes = children.get(parentId) ?? [];
  const sizes = new Map<string, { width: number; height: number; group: boolean }>();
  for (const node of nodes) {
    const inside = children.get(node.id);
    if (node.subgraph?.expanded === true && inside !== undefined && inside.length > 0) {
      const level = layoutLevel(context, node.id);
      sizes.set(node.id, { width: Math.max(NODE_WIDTH, level.width + GROUP_PADDING * 2), height: level.height + GROUP_PADDING * 2 + GROUP_HEADER, group: true });
    } else sizes.set(node.id, { width: NODE_WIDTH, height: context.heights.get(node.id) ?? NODE_HEIGHT, group: false });
  }
  const here = new Set(nodes.map((node) => node.id));
  const levelEdges = doc.edges.filter((edge) => edge.parentId === parentId && here.has(edge.source) && here.has(edge.target));
  const back = levelEdges.filter((edge) => loops.back.has(edge.id));
  const forwardEdges = levelEdges.filter((edge) => !loops.back.has(edge.id) && edge.source !== edge.target);
  const texts = new Map(levelEdges.map((edge) => [edge.id, edgeText(edge)?.short]));
  // The room a self loop's hook and pill take beside its card, kept on both sides so the card stays centred in its slot.
  const hookRoom = new Map<string, number>();
  for (const edge of back) if (loops.self.has(edge.id)) hookRoom.set(edge.source, Math.max(hookRoom.get(edge.source) ?? 0, selfLoopReach(texts.get(edge.id))));
  const graph = new Graph({ multigraph: true });
  graph.setGraph({ rankdir: "TB", nodesep: NODE_SEP, edgesep: EDGE_SEP, ranksep: RANK_SEP, marginx: 0, marginy: 0, rankalign: "top" });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of nodes) {
    const size = sizes.get(node.id)!;
    graph.setNode(node.id, { width: size.width + 2 * (hookRoom.get(node.id) ?? 0), height: size.height });
  }
  // A condition's pill is a box dagre places (centred on its edge), so it gets room like a card. The edges between one
  // pair of steps are one dagre edge, named by the first, with room for each one's pill stacked in declared order.
  const pairs = pairGroups(forwardEdges);
  const pairTexts = (pair: readonly { readonly id: string }[]) => pair.map((edge) => texts.get(edge.id));
  for (const pair of pairs) graph.setEdge(pair[0]!.source, pair[0]!.target, { ...stackRoom(pairTexts(pair)), labelpos: "c" }, pair[0]!.id);
  layout(graph);
  const laidBoxes = new Map<string, Box>();
  for (const node of nodes) {
    const size = sizes.get(node.id)!;
    const center = graph.node(node.id) as { x: number; y: number };
    laidBoxes.set(node.id, { x: center.x - size.width / 2, y: center.y - size.height / 2, width: size.width, height: size.height });
  }
  // The forward edges' routes; a gap between two rows that needs more tracks than it has grows, moving the rows below.
  const drawn = forwardRoutes(laidBoxes, pairs.map(([lead, ...rest]) => ({
    id: lead!.id, source: lead!.source, target: lead!.target, text: [lead!, ...rest].map((edge) => texts.get(edge.id)).find((text) => text !== undefined),
    laid: graph.edge(lead!.source, lead!.target, lead!.id) as DagreEdge
  })));
  const boxes = drawn.boxes;
  // Every forward edge's own route (the edges of a pair on their shared line, each with its own pill).
  const forwardList = pairs.flatMap((pair) => {
    const route = drawn.routes.get(pair[0]!.id);
    return route === undefined ? [] : memberRoutes(route, pair, pairTexts(pair));
  });
  const lines = drawnLines(forwardList);
  const pillBoxes = forwardList.flatMap((route) => route.pill === undefined ? [] : [forwardPillBox(route.pill, texts.get(route.id)!)]);
  // Loops go round a shared line's stack of pills as one box (parallel-edges.ts pillStacks).
  const stacks = pillStacks(forwardList, (route) => route.pill === undefined ? undefined : forwardPillBox(route.pill, texts.get(route.id)!));
  const routed = routeBackEdges(boxes, back.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target, label: texts.get(edge.id) })), lines, stacks);
  const routes = placePills(boxes, lines, pillBoxes, routed, texts);
  // The level starts where its leftmost card, line or pill does (a loop on the left side may run past the cards).
  const all = [...boxes.values(), ...routes.map((route) => route.extent), ...pillBoxes, ...forwardList.map((route) => boundsOf(route.points.map((point) => ({ ...point, width: 0, height: 0 }))))];
  const minX = all.length === 0 ? 0 : Math.min(0, ...all.map((box) => box.x));
  const minY = all.length === 0 ? 0 : Math.min(0, ...all.map((box) => box.y));
  const offsetX = (parentId === null ? 0 : GROUP_PADDING) - minX;
  const offsetY = (parentId === null ? 0 : GROUP_PADDING + GROUP_HEADER) - minY;
  for (const node of nodes) {
    const box = boxes.get(node.id)!;
    placed.set(node.id, { id: node.id, parentId, x: box.x + offsetX, y: box.y + offsetY, width: box.width, height: box.height, group: sizes.get(node.id)!.group });
  }
  const bounds = boundsOf(all);
  const width = all.length === 0 ? 0 : bounds.x + bounds.width - minX;
  const height = all.length === 0 ? 0 : bounds.y + bounds.height - minY;
  context.routes.set(parentId, routes.map((route) => shiftRoute(route, offsetX, offsetY)));
  context.forward.set(parentId, forwardList.map((route) => shiftForward(route, offsetX, offsetY)));
  const extent = all.length === 0 ? bounds : { ...bounds, x: bounds.x + offsetX, y: bounds.y + offsetY };
  return { width, height, extent };
}

function shiftRoute(route: LoopRoute, dx: number, dy: number): LoopRoute {
  const at = <T extends { x: number; y: number }>(point: T): T => ({ ...point, x: point.x + dx, y: point.y + dy });
  const beside = { x: route.beside.x + dx, top: route.beside.top + dy, bottom: route.beside.bottom + dy };
  return { ...route, points: route.points.map(at), ...(route.label === undefined ? {} : { label: at(route.label) }), beside, extent: at(route.extent) };
}

function shiftForward(route: ForwardRoute, dx: number, dy: number): ForwardRoute {
  const at = (point: { x: number; y: number }) => ({ x: point.x + dx, y: point.y + dy });
  return { ...route, points: route.points.map(at), pill: route.pill === undefined ? undefined : at(route.pill) };
}

/** Routes of nested levels moved by their groups' offsets, so every one is in the map's own coordinates. */
function absolute<T extends { readonly id: string }>(
  levels: ReadonlyMap<string | null, readonly T[]>, placed: ReadonlyMap<string, LaidOutNode>, shift: (item: T, dx: number, dy: number) => T
): ReadonlyMap<string, T> {
  const origin = (id: string | null): { x: number; y: number } => {
    if (id === null) return { x: 0, y: 0 };
    const node = placed.get(id);
    if (node === undefined) return { x: 0, y: 0 };
    const parent = origin(node.parentId);
    return { x: parent.x + node.x, y: parent.y + node.y };
  };
  const out = new Map<string, T>();
  for (const [parentId, items] of levels) {
    const at = origin(parentId);
    for (const item of items) out.set(item.id, shift(item, at.x, at.y));
  }
  return out;
}

function boundsOf(boxes: readonly Box[]): Box {
  if (boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const minX = Math.min(...boxes.map((box) => box.x));
  const minY = Math.min(...boxes.map((box) => box.y));
  return {
    x: minX, y: minY,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - minX,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - minY
  };
}
