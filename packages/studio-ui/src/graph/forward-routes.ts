// How a forward edge is drawn, and where its condition pill sits (STUDIO-10X §6.5 "Edges", "Condition pills"): one
// concern, pure geometry read off the laid-out dagre graph of one level (layout.ts). A pill is not searched for in the
// room the cards leave: it is a box the layout gives room to. Each forward edge with a condition hands dagre its pill's
// size (the pill and LABEL_PAD round it), dagre ranks it between the edge's two ends and orders and spaces it with the
// cards and the other edges' bends like any node, so no pill can meet a card or another pill: rows are apart by their
// measured heights and a row gap, and inside a row every box keeps dagre's spacing. Rows are top aligned (`rankalign:
// "top"`), so a card taller than the others in its row (a failed step's error, a two-line name) makes the row taller
// and moves every later row down.
//
// The edge is drawn through what dagre placed: down out of its source's bottom middle, across in the gap between two
// rows, down through each row it passes at the place dagre kept for it there (so beside the cards of a row it skips,
// never under one), through the middle of its own pill, and down into its target's top middle. Lines only run across
// in a gap, and each gap has tracks a few pixels apart: two edges share a track only where they cannot be confused (they
// leave one step together, or enter one step together, or their stretches across do not meet); otherwise each runs
// across on its own track. Two or more edges between one pair of steps are one edge here, with room for all their pills
// (parallel-edges.ts). The layout tests check all of this on every sample shape and on generated graphs.

import type { Box, Point } from "./loop-routes.js";
import type { SharedLine } from "./parallel-edges.js";
import { PILL_HEIGHT, pillWidth } from "./pill-size.js";

/** Room kept round a pill on every side, in the box dagre places (so two pills, or a pill and a card, never touch). */
export const LABEL_PAD = 6;
/** The step between two tracks in a gap, and the least room kept between a track and the rows on either side of it. */
export const TRACK_STEP = 6;
export const TRACK_MARGIN = 4;

/** A forward edge as the map draws it, in the level's coordinates. */
export interface ForwardRoute {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** From its source's bottom middle (the bottom of its slot) to its target's top middle, in straight pieces. */
  readonly points: readonly Point[];
  /** Its pill's middle (undefined when it has no text): always on one of its own upright pieces. */
  readonly pill: Point | undefined;
  /** The line it shares with the other edges between its two steps (parallel-edges.ts); absent for an edge alone. */
  readonly line?: SharedLine;
}

/** What dagre gives back for one edge: its bends (one per rank it crosses, its ends first and last), its label's middle and size. */
export interface DagreEdge {
  readonly points?: ReadonlyArray<{ readonly x: number; readonly y: number }>;
  readonly x?: number;
  readonly y?: number;
  readonly height?: number;
}

export interface RouteInput {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly text: string | undefined;
  readonly laid: DagreEdge;
}

const key = (y: number) => Math.round(y * 1000);

/** One stretch across: an edge's move from x1 to x2 in the gap between two rows (low: the upper row's bottom; high: the lower row's top). */
interface Turn {
  readonly edge: string;
  readonly source: string;
  readonly target: string;
  readonly low: number;
  readonly high: number;
  readonly x1: number;
  readonly x2: number;
  /** Its first stretch (out of its source) and its last (into its target). */
  readonly first: boolean;
  readonly last: boolean;
}

/** Whether two stretches across may run on one line: they leave one step together, enter one together, or do not meet. */
export function mayShare(a: Turn, b: Turn): boolean {
  if (a.first && b.first && a.source === b.source && a.x1 === b.x1) return true;
  if (a.last && b.last && a.target === b.target && a.x2 === b.x2) return true;
  const [aLow, aHigh] = [Math.min(a.x1, a.x2), Math.max(a.x1, a.x2)];
  const [bLow, bHigh] = [Math.min(b.x1, b.x2), Math.max(b.x1, b.x2)];
  return aHigh + 2 < bLow || bHigh + 2 < aLow;
}

/**
 * Whether `a` must run across above `b`: it drops into the gap at the x where `b` drops out of it (a bend of one sits
 * right above the step the other enters), so `a` turns away before `b` comes in and the two drops never share a line.
 */
const turnsAbove = (a: Turn, b: Turn): boolean => Math.abs(a.x1 - b.x2) < 1 && !(a.last && b.last && a.target === b.target);

export interface ForwardLayout {
  readonly routes: Map<string, ForwardRoute>;
  /** The level's boxes, moved down below any gap that grew to hold its tracks (the same boxes when none did). */
  readonly boxes: Map<string, Box>;
}

type Bend = { readonly x: number; readonly top: number; readonly label: boolean };

/**
 * Each forward edge's route among `boxes` (the level's cards and groups at their slots, top-left, by node id), from
 * dagre's placement of its bends and pill (in declared order, which decides who takes a gap's first track). A gap that
 * needs more tracks than its height holds grows: every row below it moves down by what it needs (dagre's places across
 * are kept), and the routes are drawn on the grown gaps.
 */
export function forwardRoutes(boxes: ReadonlyMap<string, Box>, edges: readonly RouteInput[]): ForwardLayout {
  const bends = new Map<string, Bend[]>();
  for (const edge of edges) {
    const { laid } = edge;
    const labelled = edge.text !== undefined && laid.x !== undefined && laid.y !== undefined && laid.height !== undefined && laid.height > 0;
    bends.set(edge.id, (laid.points ?? []).slice(1, -1).map((point) => {
      const label = labelled && Math.abs(point.x - laid.x!) < 0.01 && Math.abs(point.y - laid.y!) < 0.01;
      return { x: point.x, top: label ? point.y - laid.height! / 2 : point.y, label };
    }).sort((a, b) => a.top - b.top));
  }
  const first = drawRoutes(boxes, edges, bends);
  if (first.grow.length === 0) return { routes: first.routes, boxes: new Map(boxes) };
  // Every row below a gap that grew moves down by what that gap (and every gap above it) needed.
  const shift = (y: number) => y + first.grow.filter((gap) => gap.at <= y + 0.001).reduce((sum, gap) => sum + gap.by, 0);
  const moved = new Map([...boxes].map(([id, box]) => [id, { ...box, y: shift(box.y) }]));
  const movedBends = new Map([...bends].map(([id, list]) => [id, list.map((bend) => ({ ...bend, top: shift(bend.top) }))]));
  return { routes: drawRoutes(moved, edges, movedBends).routes, boxes: moved };
}

/** The routes on these rows, and the gaps (by the top of the row below each) that need to grow to hold their tracks. */
function drawRoutes(boxes: ReadonlyMap<string, Box>, edges: readonly RouteInput[], bends: ReadonlyMap<string, readonly Bend[]>): {
  readonly routes: Map<string, ForwardRoute>; readonly grow: ReadonlyArray<{ readonly at: number; readonly by: number }>;
} {
  // The rows: each box's top and the tallest box starting there (cards, groups, pills; a bend has no height).
  const rows = new Map<number, number>();
  const grow = (top: number, height: number) => rows.set(key(top), Math.max(rows.get(key(top)) ?? 0, height));
  for (const box of boxes.values()) grow(box.y, box.height);
  for (const edge of edges) for (const bend of bends.get(edge.id) ?? []) grow(bend.top, bend.label ? edge.laid.height ?? 0 : 0);
  const bottom = (top: number) => top + (rows.get(key(top)) ?? 0);
  // Each edge's stretches across: between its source's row and the next row it passes, and so on to its target's row.
  // A bend on a row nothing else has height on (only bends there) holds the edge to nothing: it runs across instead.
  const turns = new Map<string, Turn[]>();
  const ends = new Map<string, { readonly start: Point; readonly end: Point }>();
  for (const edge of edges) {
    const source = boxes.get(edge.source);
    const target = boxes.get(edge.target);
    if (source === undefined || target === undefined) continue;
    const start = { x: source.x + source.width / 2, y: source.y + source.height };
    const end = { x: target.x + target.width / 2, y: target.y };
    const path = [{ x: start.x, top: source.y }, ...(bends.get(edge.id) ?? []).filter((bend) => (rows.get(key(bend.top)) ?? 0) > 0), { x: end.x, top: end.y }];
    const list: Turn[] = [];
    for (let index = 1; index < path.length; index += 1) {
      const [from, to] = [path[index - 1]!, path[index]!];
      if (from.x === to.x) continue;
      list.push({ edge: edge.id, source: edge.source, target: edge.target, low: bottom(from.top), high: to.top, x1: from.x, x2: to.x, first: index === 1, last: index === path.length - 1 });
    }
    turns.set(edge.id, list);
    ends.set(edge.id, { start, end });
  }
  const { heights, grow: needs } = assignTracks([...turns.values()].flat());
  const routes = new Map<string, ForwardRoute>();
  for (const edge of edges) {
    const at = ends.get(edge.id);
    if (at === undefined) continue;
    const points: Point[] = [at.start];
    for (const turn of turns.get(edge.id)!) {
      const y = heights.get(turn)!;
      points.push({ x: turn.x1, y }, { x: turn.x2, y });
    }
    points.push(at.end);
    const pill = (bends.get(edge.id) ?? []).find((bend) => bend.label);
    routes.set(edge.id, {
      id: edge.id, source: edge.source, target: edge.target, points: straight(points),
      pill: pill === undefined ? undefined : { x: pill.x, y: pill.top + (edge.laid.height ?? 0) / 2 }
    });
  }
  return { routes, grow: needs };
}

/** The track levels a gap offers in the order they are tried: the middle (0), then one up, one down, two up, … */
function* levels(): Generator<number> {
  yield 0;
  for (let step = 1; step < 500; step += 1) yield* [-step, step];
}

/**
 * The height each stretch runs across at: per gap, the first track (middle first) it may share with everything already
 * on it and that keeps it above (or below) a stretch whose drop is in line with its own. Tracks are TRACK_STEP apart
 * round the gap's middle; a gap whose tracks reach closer than TRACK_MARGIN to a row says how much it must grow.
 */
function assignTracks(all: readonly Turn[]): { readonly heights: Map<Turn, number>; readonly grow: Array<{ readonly at: number; readonly by: number }> } {
  const gaps = new Map<string, Turn[]>();
  for (const turn of all) {
    const id = `${key(turn.low)}:${key(turn.high)}`;
    gaps.set(id, [...(gaps.get(id) ?? []), turn]);
  }
  const heights = new Map<Turn, number>();
  const grow: Array<{ readonly at: number; readonly by: number }> = [];
  for (const list of gaps.values()) {
    const { low, high } = list[0]!;
    const taken = new Map<number, Turn[]>();
    const level = new Map<Turn, number>();
    // Left to right (ties in declared order, as `all` lists them), so the same graph always takes the same tracks.
    const ordered = list.map((turn, index) => ({ turn, index }))
      .sort((a, b) => Math.min(a.turn.x1, a.turn.x2) - Math.min(b.turn.x1, b.turn.x2) || a.index - b.index);
    for (const { turn } of ordered) {
      let chosen = 0;
      for (const candidate of levels()) {
        chosen = candidate;
        const fits = (taken.get(candidate) ?? []).every((other) => mayShare(turn, other)) &&
          [...level].every(([other, at]) => (!turnsAbove(turn, other) || candidate < at) && (!turnsAbove(other, turn) || candidate > at));
        if (fits) break;
      }
      taken.set(chosen, [...(taken.get(chosen) ?? []), turn]);
      level.set(turn, chosen);
    }
    const used = [...level.values()];
    const [top, low2] = [Math.min(...used), Math.max(...used)];
    const need = (low2 - top) * TRACK_STEP + 2 * TRACK_MARGIN;
    const by = Math.max(0, Math.ceil(need - (high - low)));
    if (by > 0) grow.push({ at: high, by });
    // The used tracks, centred in the gap (as it is, or as it will be once grown).
    const middle = (low + Math.max(high, low + need)) / 2 - ((top + low2) / 2) * TRACK_STEP;
    for (const [turn, at] of level) heights.set(turn, middle + at * TRACK_STEP);
  }
  return { heights, grow };
}

/**
 * A route with no repeated point and no point in the middle of a straight run (two pieces one after the other on one
 * line, the same way), so the drawing has a corner only where it turns.
 */
export function straight(drawn: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const point of drawn) {
    const last = out.at(-1);
    if (last !== undefined && last.x === point.x && last.y === point.y) continue;
    const before = out.at(-2);
    const onward = before !== undefined && last !== undefined &&
      ((before.x === last.x && last.x === point.x && Math.sign(last.y - before.y) === Math.sign(point.y - last.y)) ||
        (before.y === last.y && last.y === point.y && Math.sign(last.x - before.x) === Math.sign(point.x - last.x)));
    if (onward) out[out.length - 1] = point;
    else out.push(point);
  }
  return out;
}

/** A route's pieces as boxes of zero width or height (a piece of no length left out). */
export function routePieces(points: readonly Point[]): Box[] {
  return points.slice(1).map((to, index) => {
    const from = points[index]!;
    return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
  }).filter((piece) => piece.width > 0 || piece.height > 0);
}

/** A route's upright pieces: their x and the heights they cover. */
export function routeUprights(points: readonly Point[]): Array<{ readonly x: number; readonly top: number; readonly bottom: number }> {
  return routePieces(points).filter((piece) => piece.width === 0).map((piece) => ({ x: piece.x, top: piece.y, bottom: piece.y + piece.height }));
}

/** A forward pill's box as drawn, from its middle (22 px tall, as wide as the room kept for its text). */
export function forwardPillBox(middle: Point, text: string): Box {
  const width = pillWidth(text);
  return { x: middle.x - width / 2, y: middle.y - PILL_HEIGHT / 2, width, height: PILL_HEIGHT };
}

/**
 * The path to hand the map for a route, given where the drawn handles are: the layout's points with the first and the
 * last moved onto the handles (a card's own bottom may sit above the bottom of its slot). Undefined when the drawing is
 * ahead of the layout (a card measured taller than the slot it was laid out in, until the layout catches up): the map
 * then draws the library's own step for that moment.
 */
export function drawnRoute(points: readonly Point[], sourceY: number, targetY: number): Point[] | undefined {
  if (points.length < 2) return undefined;
  if (points.length === 2) return sourceY < targetY ? [{ ...points[0]!, y: sourceY }, { ...points[1]!, y: targetY }] : undefined;
  if (sourceY >= points[1]!.y - 1 || targetY <= points.at(-2)!.y + 1) return undefined;
  return [{ x: points[0]!.x, y: sourceY }, ...points.slice(1, -1), { x: points.at(-1)!.x, y: targetY }];
}
