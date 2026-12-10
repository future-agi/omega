// Where a back edge runs (STUDIO-10X §6.5, loops): one concern, pure geometry. A loop is drawn beside the graph, never
// through it: the edge leaves its source's side, runs up a lane beyond every card and pill it passes, and comes back into
// the step it returns to from the same side, ending in an arrow. Each route is checked against every card of its level
// and every condition pill (a forward edge's, which dagre placed: forward-routes.ts), each grown by PILL_CLEAR:
//   1. the right side, when nothing stands to the right of either end on its row (the common case: a chain);
//   2. else the left side, when nothing stands to the left of either end;
//   3. else round the rows: out into the gap beside the source, up into the gap above the source's row, along a lane
//      in the nearest column clear of every card and pill in between (beyond them all where none is), and back down the
//      gap below the target's row and beside it. Its pieces
//      across run in those gaps at a height no forward edge runs across at there (each gap has its tracks, and a loop
//      takes one left free), so a loop never runs along a forward line; when the two rows are next to each other and the
//      gaps beside both ends line up, it is one straight hook up the gap beside them.
// A self loop is a small hook on its card's right side, its pill beside the hook: the layout widens that card's slot by
// selfLoopReach on each side (dagre keeps every other card, pill and forward line of its row out of that room), so the
// next card in the row stands clear of both, and every later route treats the hook and pill as a card. Lanes of loops that overlap in
// height are kept LANE_STEP apart counting each lane's pill width beyond it, so no lane ever runs through another loop's
// pill; a forward edge's upright pieces count as lanes with no pill, so no lane runs along one, and a lane beside the
// cards also keeps its own pill's room clear of one. A round-the-rows lane takes a column only where its pill has room
// beside it somewhere along its run, and that room is kept (later routes go round it, no other pill takes it); its stubs
// count as lanes for later routes. Each end of a loop on a card's side has its own height on that side, so two loops
// never share a line. A card's box is its measured slot (layout.ts), so a loop goes round a card grown by a long error.
// The pills are then placed where they meet nothing (pills.ts).

import { routePieces, routeUprights, straight, type ForwardRoute } from "./forward-routes.js";
import { PILL_CLEAR, PILL_GAP, PILL_HEIGHT, pillReach } from "./pill-size.js";
import { extentOf } from "./pills.js";

export { pillWidth } from "./pill-size.js";

export interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface Point { readonly x: number; readonly y: number }

export interface BackEdgeInput {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** The pill's text, when the edge has one (the room kept for it is pillWidth, pill-size.ts). */
  readonly label: string | undefined;
}

export interface LoopRoute {
  readonly id: string;
  /** From the source's side to the target's side; the arrow ends at the last point. */
  readonly points: readonly Point[];
  readonly side: "right" | "left";
  readonly kind: "side" | "around" | "self";
  /**
   * Where the pill goes: its middle-left edge (`start`, beside a piece on its right), its middle-right edge (`end`,
   * beside a piece on its left) or its middle (`middle`, on its own line where nothing beside it was clear).
   */
  readonly label: { readonly x: number; readonly y: number; readonly align: "start" | "end" | "middle" } | undefined;
  /**
   * The upright piece the pill sits beside (the lane, or a self loop's hook) and the heights the pill may take along
   * it: the lane's length, or for a self loop its card's height.
   */
  readonly beside: { readonly x: number; readonly top: number; readonly bottom: number };
  /** The box the route and its pill take, to grow a level or the map's fit to hold it. */
  readonly extent: Box;
  /** The room kept beside a round-the-rows lane for its pill (grown by PILL_CLEAR), which no other pill takes. */
  readonly room?: Box;
}

/** Space between cards in a row and between rows (the layout's dagre `nodesep` and `ranksep`). */
export const NODE_SEP = 64;
export const RANK_SEP = 64;
/** How far beyond the outermost card a loop's first lane runs, and how far apart lanes are. */
export const LANE_GAP = 24;
export const LANE_STEP = 16;
/** The first loop end on a card's side, from the card's top (inside a 56 px card), and the step between ends. */
export const ANCHOR_TOP = 20;
export const ANCHOR_STEP = 12;
/**
 * How far into the gap beside a card the round-the-rows route runs, and the step between two routes beside one card (at
 * most 4 apart). Above and below a row it runs across at the first height, ROW_STUB from the row then a step at a time,
 * that keeps ROW_CLEAR from every line already running across in that gap (forward tracks and other loops).
 */
const SIDE_STUB = 16;
const STUB_STEP = 8;
const STUBS = 4;
const ROW_STUB = 6;
const ROW_STEP = 4;
const ROW_CLEAR = 4;
/** The least room between a round-the-rows lane that runs between cards or pills and each of them. */
const LANE_CLEAR = 12;
/** A self loop's hook, beyond its card's side; with its pill, the room its card's slot keeps on each side. */
const SELF_HOOK = LANE_GAP - 4;
export const selfLoopReach = (label: string | undefined): number => SELF_HOOK + pillReach(label);

const right = (box: Box) => box.x + box.width;
const bottom = (box: Box) => box.y + box.height;
/** Whether a horizontal or vertical segment meets a box (its edge included), other than the boxes it starts or ends on. */
export function segmentHitsBox(a: Point, b: Point, box: Box, pad = 1): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX > box.x + pad && minX < right(box) - pad && maxY > box.y + pad && minY < bottom(box) - pad;
}

export function routeHitsBoxes(points: readonly Point[], boxes: readonly Box[]): boolean {
  for (let i = 1; i < points.length; i += 1) {
    if (boxes.some((box) => segmentHitsBox(points[i - 1]!, points[i]!, box))) return true;
  }
  return false;
}

/**
 * A lane, and how far its pill reaches beyond it (outward: to the right of a right lane, to the left of a left one); a
 * forward edge's upright counts as a lane with no pill (`forward`).
 */
interface Lane { readonly side: "right" | "left"; readonly x: number; readonly top: number; readonly bottom: number; readonly reach: number; readonly forward: boolean }

/** The heights loop ends take on a card's side: `peek` reads the next free one, `take` claims it; `next` counts by key. */
interface Anchors {
  readonly peek: (nodeId: string, side: "right" | "left", extra?: number) => number;
  readonly take: (nodeId: string, side: "right" | "left") => number;
  readonly next: (key: string) => number;
}

/**
 * Routes `edges` among `boxes` (one level's cards, by node id, top-left coordinates), with each pill at the first place
 * it would take (pills.ts then places it). Shorter loops are routed first, so they take the lanes nearest the cards and
 * a loop that holds another runs outside it; the routes come back in that order. `forward` are the level's forward
 * edges as the map draws them, and `pills` their condition pills' boxes.
 */
export function routeBackEdges(
  boxes: ReadonlyMap<string, Box>, edges: readonly BackEdgeInput[], forward: readonly ForwardRoute[] = [], pills: readonly Box[] = []
): LoopRoute[] {
  // A forward edge's upright pieces count as lanes with no pill on either side, so a loop's lane never runs alongside one.
  const uprights = forward.flatMap((route) => routeUprights(route.points));
  const lanes: Lane[] = uprights.flatMap((line) => (["right", "left"] as const).map((side) => ({ side, ...line, reach: 0, forward: true })));
  // Every line that runs across a gap (forward edges' now, round-the-rows loops' as they are routed), for the heights a loop takes there.
  const across: Across[] = forward.flatMap((route) => routePieces(route.points)).filter((piece) => piece.height === 0)
    .map((piece) => ({ y: piece.y, x1: piece.x, x2: piece.x + piece.width }));
  const stops = pills.map((box) => grow(box, PILL_CLEAR));
  const ends = new Map<string, number>();
  const anchors: Anchors = {
    peek: (nodeId, side, extra = 0) => boxes.get(nodeId)!.y + ANCHOR_TOP + ANCHOR_STEP * ((ends.get(`${nodeId}:${side}`) ?? 0) + extra),
    take: (nodeId, side) => {
      const at = anchors.peek(nodeId, side);
      ends.set(`${nodeId}:${side}`, (ends.get(`${nodeId}:${side}`) ?? 0) + 1);
      return at;
    },
    next: (key) => {
      const index = ends.get(key) ?? 0;
      ends.set(key, index + 1);
      return index % STUBS;
    }
  };
  const span = (edge: BackEdgeInput) => Math.abs((boxes.get(edge.source)?.y ?? 0) - (boxes.get(edge.target)?.y ?? 0));
  const ordered = edges.filter((edge) => boxes.has(edge.source) && boxes.has(edge.target))
    .map((edge, index) => ({ edge, index })).sort((a, b) => span(a.edge) - span(b.edge) || a.index - b.index);
  // Each self loop's hook and pill (self loops have no span, so they are routed first), kept clear by every later route.
  const hooks: Hooks = { boxes: [], right: new Map(), stops, across };
  const routes = new Map<string, LoopRoute>();
  for (const { edge } of ordered) {
    if (edge.source === edge.target) {
      const route = selfLoop(edge, boxes.get(edge.source)!, anchors);
      hooks.boxes.push(route.extent);
      if (route.side === "right") hooks.right.set(edge.source, Math.max(hooks.right.get(edge.source) ?? -Infinity, route.extent.x + route.extent.width));
      routes.set(edge.id, route);
    } else routes.set(edge.id, backEdge(edge, boxes, hooks, lanes, anchors));
  }
  return ordered.map(({ edge }) => routes.get(edge.id)!);
}

/**
 * Self loops' hooks and pills as boxes, and the right edge of each self-looping card's hook and pill; the condition pills
 * (grown by PILL_CLEAR) a loop goes round as it goes round a card; and the lines across the gaps.
 */
interface Hooks { readonly boxes: Box[]; readonly right: Map<string, number>; readonly stops: readonly Box[]; readonly across: Across[] }

/** A line across a gap: its height and the stretch it covers. */
interface Across { readonly y: number; readonly x1: number; readonly x2: number }

const grow = (box: Box, by: number): Box => ({ x: box.x - by, y: box.y - by, width: box.width + by * 2, height: box.height + by * 2 });

/** A self loop: a hook on its card's right side, its pill beside it, in the room the layout kept on both sides of the card. */
function selfLoop(edge: BackEdgeInput, box: Box, anchors: Anchors): LoopRoute {
  const out = anchors.take(edge.source, "right");
  const back = anchors.take(edge.source, "right");
  const x = right(box) + SELF_HOOK;
  const points = [{ x: right(box), y: out }, { x, y: out }, { x, y: back }, { x: right(box), y: back }];
  const label = edge.label === undefined ? undefined : { x: x + PILL_GAP, y: (out + back) / 2, align: "start" as const };
  const beside = { x, top: box.y, bottom: bottom(box) };
  return { id: edge.id, points, side: "right", kind: "self", label, beside, extent: extentOf(points, label, edge.label) };
}

function backEdge(edge: BackEdgeInput, boxes: ReadonlyMap<string, Box>, hooks: Hooks, lanes: Lane[], anchors: Anchors): LoopRoute {
  const source = boxes.get(edge.source)!;
  const target = boxes.get(edge.target)!;
  // A condition pill counts as a card: nothing may stand beside an end, a lane runs beyond it, no piece crosses it.
  const cards = [...[...boxes].filter(([id]) => id !== edge.source && id !== edge.target).map(([, box]) => box), ...hooks.stops];
  // A self loop's hook and pill count as a card too.
  const others = [...cards, ...hooks.boxes];
  const all = [...boxes.values(), ...hooks.stops, ...hooks.boxes];
  const reach = pillReach(edge.label);
  for (const side of ["right", "left"] as const) {
    if (!outermost(source, cards, side) || !outermost(target, cards, side)) continue;
    const top = Math.min(target.y, source.y);
    const low = Math.max(bottom(target), bottom(source));
    const inSpan = all.filter((box) => bottom(box) > top && box.y < low);
    const base = side === "right" ? Math.max(...inSpan.map(right)) + LANE_GAP : Math.min(...inSpan.map((box) => box.x)) - LANE_GAP;
    const fromY = anchors.peek(edge.source, side);
    const toY = anchors.peek(edge.target, side);
    const x = freeLane(lanes, side, base, Math.min(fromY, toY), Math.max(fromY, toY), reach, true);
    const edgeX = (box: Box) => side === "right" ? right(box) : box.x;
    const points = [{ x: edgeX(source), y: fromY }, { x, y: fromY }, { x, y: toY }, { x: edgeX(target), y: toY }];
    if (routeHitsBoxes(points, others)) continue;
    anchors.take(edge.source, side);
    anchors.take(edge.target, side);
    lanes.push({ side, x, top: Math.min(fromY, toY), bottom: Math.max(fromY, toY), reach, forward: false });
    return finish(edge, points, side, "side", x);
  }
  return around(edge, source, target, all, hooks, lanes, anchors);
}

/** Round the rows, on the right: every piece in a gap beside a card or between rows (see the file's head). */
function around(edge: BackEdgeInput, source: Box, target: Box, all: readonly Box[], hooks: Hooks, lanes: Lane[], anchors: Anchors): LoopRoute {
  const row = (box: Box) => all.filter((other) => bottom(other) > box.y && other.y < bottom(box));
  const sourceRowTop = Math.min(...row(source).map((box) => box.y));
  const targetRowBottom = Math.max(...row(target).map(bottom));
  // A stub beside a self-looping card runs beyond its hook and pill (the card's slot keeps that room).
  const side = (id: string, box: Box) => Math.max(right(box), hooks.right.get(id) ?? -Infinity);
  // Across a gap, a height no other line runs across at; beside a card, each route its own line, off every upright line
  // (a forward edge's drop into the next row may run just beside a card).
  // The rows next to the gaps are the cards and pills (a room kept beside a lane or hook is no row).
  const rows = all.filter((box) => !hooks.boxes.includes(box));
  const rowAbove = Math.max(-Infinity, ...rows.filter((box) => bottom(box) <= sourceRowTop).map(bottom));
  const rowBelow = Math.min(Infinity, ...rows.filter((box) => box.y >= targetRowBottom).map((box) => box.y));
  const above = freeAcross(hooks.across, hooks.boxes, sourceRowTop, rowAbove, -1, side(edge.source, source) + SIDE_STUB);
  const below = freeAcross(hooks.across, hooks.boxes, targetRowBottom, rowBelow, 1, side(edge.target, target) + SIDE_STUB);
  const fromY = anchors.take(edge.source, "right");
  const toY = anchors.take(edge.target, "right");
  const out = clearOf(lanes, side(edge.source, source) + SIDE_STUB + STUB_STEP * anchors.next(`stub:${right(source)}:${source.y}`), above, fromY);
  const into = clearOf(lanes, side(edge.target, target) + SIDE_STUB + STUB_STEP * anchors.next(`stub:${right(target)}:${target.y}`), toY, below);
  const between = all.filter((box) => bottom(box) > below && box.y < above);
  const base = Math.max(out, into, ...between.map((box) => right(box) + LANE_GAP));
  const reach = pillReach(edge.label);
  // The nearest free column from the stubs out, clear of every card and pill it passes and with room beside it for its
  // own pill somewhere along its run (so a loop between two branches is one hook up the gap beside them, its pill in a
  // row where nothing stands beside it); beyond everything in between only where no such column is free.
  const along = (at: number) => ({ top: at === into ? toY : below, low: at === out ? fromY : above });
  let room: Box | undefined;
  const clear = (at: number) => !between.some((box) => at > box.x - LANE_CLEAR && at < right(box) + LANE_CLEAR) &&
    freeLane(lanes, "right", at, below, above, reach, false) === at &&
    (room = roomBeside(at, along(at).top, along(at).low, reach, all, lanes, hooks.across)) !== undefined;
  let x = freeLane(lanes, "right", base, below, above, reach, false);
  for (let at = Math.max(out, into); at < base; at += LANE_STEP / 2) if (clear(at)) { x = at; break; }
  // The room found for its pill is kept: every later route goes round it as round a card, and no other pill takes it.
  const kept = x < base && room !== undefined && room.width > 0 ? room : undefined;
  if (kept !== undefined) hooks.boxes.push(kept);
  const points = straight([
    { x: right(source), y: fromY }, { x: out, y: fromY }, { x: out, y: above },
    { x, y: above }, { x, y: below }, { x: into, y: below }, { x: into, y: toY },
    { x: right(target), y: toY }
  ]);
  // The lane, with a stub beside a card that runs on in line with it (out or into at the lane's own x).
  const run = uprightRun(points, x);
  lanes.push({ side: "right", x, top: run.top, bottom: run.bottom, reach, forward: false });
  // Its stubs beside the cards count as lanes too (with no pill), so no later lane or stub runs along them.
  for (const piece of routePieces(points).filter((item) => item.width === 0 && item.x !== x)) {
    lanes.push({ side: "right", x: piece.x, top: piece.y, bottom: piece.y + piece.height, reach: 0, forward: false });
  }
  // Its lines across the two gaps (none where the lane runs on in line with a stub: a hook has no line across there).
  hooks.across.push(...[{ y: above, x1: out, x2: x }, { y: below, x1: into, x2: x }].filter((line) => line.x1 !== line.x2));
  const route = finish(edge, points, "right", "around", x);
  return kept === undefined ? route : { ...route, room: kept };
}

/**
 * Whether a lane at `at` running from `top` to `low` has room just beside it, on its right, for its pill (`reach`: the
 * gap and the pill) at some height: clear of every box, every upright (forward lines and other loops' lanes) and every
 * line across a gap.
 */
function roomBeside(at: number, top: number, low: number, reach: number, boxes: readonly Box[], lanes: readonly Lane[], across: readonly Across[]): Box | undefined {
  if (reach === 0) return { x: at, y: top, width: 0, height: 0 };
  const [x1, x2] = [at + PILL_GAP - PILL_CLEAR, at + reach + PILL_CLEAR];
  for (let y = top + PILL_HEIGHT / 2; y <= low - PILL_HEIGHT / 2; y += ROW_STEP) {
    const [y1, y2] = [y - PILL_HEIGHT / 2 - PILL_CLEAR, y + PILL_HEIGHT / 2 + PILL_CLEAR];
    if (boxes.some((box) => box.x < x2 && right(box) > x1 && box.y < y2 && bottom(box) > y1)) continue;
    if (lanes.some((lane) => lane.x > x1 && lane.x < x2 && lane.top < y2 && lane.bottom > y1)) continue;
    if (across.some((line) => line.y > y1 && line.y < y2 && Math.max(line.x1, line.x2) > x1 && Math.min(line.x1, line.x2) < x2)) continue;
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  return undefined;
}

/** The first x at or beyond `x`, a step at a time, that runs on no lane or forward upright between `top` and `low`. */
function clearOf(lanes: readonly Lane[], x: number, top: number, low: number): number {
  let at = x;
  while (lanes.some((lane) => Math.abs(lane.x - at) < ROW_CLEAR && lane.top < low && lane.bottom > top)) at += ROW_STEP;
  return at;
}

/**
 * The height a round-the-rows route runs across at, in the gap beyond a row's edge `edge` (towards `limit`, the next
 * row's edge; `way` -1 above the row, 1 below it): ROW_STUB from the row, then a step at a time, the first that keeps
 * ROW_CLEAR from every line already across that gap to the right of `from` (where the route turns along the gap) and
 * runs through no room kept for a hook or a pill there.
 */
function freeAcross(across: readonly Across[], kept: readonly Box[], edge: number, limit: number, way: -1 | 1, from: number): number {
  const first = edge + way * ROW_STUB;
  // Clear of the rooms kept too where the gap allows; else clear of the lines only (never on another line).
  for (const rooms of [kept, []]) {
    for (let y = first; way < 0 ? y >= limit + ROW_CLEAR : y <= limit - ROW_CLEAR; y += way * ROW_STEP) {
      if (across.some((line) => Math.abs(line.y - y) < ROW_CLEAR && Math.max(line.x1, line.x2) > from - 1)) continue;
      if (rooms.some((box) => box.y - 1 < y && y < bottom(box) + 1 && right(box) > from)) continue;
      return y;
    }
  }
  return first;
}

/** The heights the upright pieces at `x` cover, together: a lane, and any stub that runs on in line with it. */
function uprightRun(points: readonly Point[], x: number): { readonly top: number; readonly bottom: number } {
  const ys = points.slice(1).flatMap((to, index) => points[index]!.x === x && to.x === x ? [points[index]!.y, to.y] : []);
  return { top: Math.min(...ys), bottom: Math.max(...ys) };
}

/**
 * The route with its pill where it would sit first, at the middle of its lane (every upright piece at `laneX`), the
 * pill outside it; pills.ts then moves it along the lane off anything there.
 */
function finish(edge: BackEdgeInput, points: Point[], side: "right" | "left", kind: "side" | "around", laneX: number): LoopRoute {
  const beside = { x: laneX, ...uprightRun(points, laneX) };
  const label = edge.label === undefined ? undefined : {
    x: side === "right" ? beside.x + PILL_GAP : beside.x - PILL_GAP, y: (beside.top + beside.bottom) / 2,
    align: side === "right" ? "start" as const : "end" as const
  };
  return { id: edge.id, points, side, kind, label, beside, extent: extentOf(points, label, edge.label) };
}

/** Whether nothing stands beside `box` on `side` along its row (a card whose height overlaps it). */
function outermost(box: Box, others: readonly Box[], side: "right" | "left"): boolean {
  return !others.some((other) => bottom(other) > box.y && other.y < bottom(box) && (side === "right" ? other.x >= right(box) : right(other) <= box.x));
}

/**
 * The first lane at or beyond `base` that keeps LANE_STEP from every lane overlapping this height on the same side,
 * each lane counted with its pill's reach beyond it (`reach` is this lane's), so no lane runs through another's pill.
 * Against a forward edge's upright this lane's own reach counts only when `forwardReach` (a lane beside the cards).
 */
function freeLane(lanes: readonly Lane[], side: "right" | "left", base: number, top: number, low: number, reach: number, forwardReach: boolean): number {
  let x = base;
  const step = side === "right" ? LANE_STEP : -LANE_STEP;
  // Measured outward: a right lane's pill is to its right, a left lane's to its left.
  const out = (at: number) => side === "right" ? at : -at;
  for (let guard = 0; guard < 1000; guard += 1) {
    const taken = lanes.some((lane) => lane.side === side && lane.bottom >= top - ANCHOR_STEP && lane.top <= low + ANCHOR_STEP &&
      out(x) < out(lane.x) + lane.reach + LANE_STEP && out(lane.x) < out(x) + (lane.forward && !forwardReach ? 0 : reach) + LANE_STEP);
    if (!taken) return x;
    x += step;
  }
  return x;
}
