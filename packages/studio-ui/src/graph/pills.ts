// Where a loop's pill goes (STUDIO-10X §6.5, loops): one concern, pure geometry. The layout owns everything the map draws
// on a level: the cards at their measured slots, each forward edge's route and its condition pill (forward-routes.ts:
// dagre gave the pill room like a card, so it is on no card and no other pill), each loop's route (loop-routes.ts), and
// here, each loop's pill, placed against all of that.
//
// Loop pills go in the order the loops were routed (shorter first): a loop's condition and ceiling ("needs work · max
// 3") goes with its own loop, trying in turn: beside the lane, outside it (the place it nearly always takes), then inside
// it; then on its own line, along any piece of it (a loop round the rows whose lane is only a row gap long has no room
// beside it); then beside any other upright piece of its own line. Along each piece the middle comes first, then a step
// either way. It checks every card, every piece of every loop (its own too, except where it sits on its own line), each
// forward edge's line, every condition pill and every loop pill placed before it. Only where a crowded gap leaves
// nothing clear does a forward edge's line pass under it (never a card, a loop's line or a pill); the layout tests count
// those. Should nothing be clear even so, the pill goes just beyond everything at its height.

import { routePieces as pieces, type ForwardRoute } from "./forward-routes.js";
import type { Box, LoopRoute } from "./loop-routes.js";
import { PILL_CLEAR, PILL_GAP, PILL_HEIGHT, pillWidth } from "./pill-size.js";

const CLEAR = PILL_CLEAR;
/** The step between the places tried along a piece. */
const STEP = 4;

type Label = NonNullable<LoopRoute["label"]>;

/** A pill's box, from the point the route gives it (its middle-left beside a right lane, middle-right beside a left one, its middle on its own line). */
export function pillBox(label: Label, text: string | undefined): Box {
  const width = pillWidth(text);
  const x = label.align === "start" ? label.x : label.align === "end" ? label.x - width : label.x - width / 2;
  return { x, y: label.y - PILL_HEIGHT / 2, width, height: PILL_HEIGHT };
}

/** The box a route and its pill take, to grow a level or the map's fit to hold it. */
export function extentOf(points: LoopRoute["points"], label: LoopRoute["label"], text: string | undefined): Box {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  if (label !== undefined && text !== undefined) {
    const box = pillBox(label, text);
    xs.push(box.x, box.x + box.width);
    ys.push(box.y, box.y + box.height);
  }
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/** Whether two boxes share any area (a box of zero width or height is a line, and counts). */
export function boxesMeet(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Each piece of a route as a box of zero width or height. */
export function routePieces(points: LoopRoute["points"]): Box[] {
  return points.slice(1).map((to, index) => {
    const from = points[index]!;
    return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
  });
}

/** The middle first, then a step either way at a time, within [low, high] (just the middle when the piece is shorter than a pill). */
function along(middle: number, low: number, high: number): number[] {
  if (low > high) return [middle];
  const start = Math.min(high, Math.max(low, middle));
  const out = [start];
  for (let step = STEP; start - step >= low || start + step <= high; step += STEP) {
    if (start - step >= low) out.push(start - step);
    if (start + step <= high) out.push(start + step);
  }
  return out;
}

const grow = (box: Box, by: number): Box => ({ x: box.x - by, y: box.y - by, width: box.width + by * 2, height: box.height + by * 2 });

/** One place a pill may take: its box and its point (as the route carries it), and whether it sits on its own line. */
interface Spot { readonly box: Box; readonly label: Label; readonly onLine: boolean }

/** An upright piece (of a loop, or of a forward edge as the map draws it): its x and the heights it covers. */
export interface Upright { readonly x: number; readonly top: number; readonly bottom: number }

/**
 * Every place the pill of `route` may take, in the order they are tried (see the file's head): beside the lane outside
 * it, beside it inside, on each piece of its own line (the lane first, then longer pieces first), beside each other
 * upright piece (outside, then inside).
 */
function* spots(route: LoopRoute, width: number): Generator<Spot> {
  const outward = route.side === "right" ? "start" as const : "end" as const;
  const inward = outward === "start" ? "end" as const : "start" as const;
  const beside = (piece: Upright, align: "start" | "end") => besidePiece(piece, align, width);
  // The room the router kept for it, first (it is beside the lane, outside it).
  if (route.room !== undefined) {
    const y = route.room.y + CLEAR + PILL_HEIGHT / 2;
    const x = route.room.x + CLEAR;
    yield { box: { x, y: y - PILL_HEIGHT / 2, width, height: PILL_HEIGHT }, label: { x, y, align: "start" }, onLine: false };
  }
  yield* beside(route.beside, outward);
  yield* beside(route.beside, inward);
  const pieces = routePieces(route.points).filter((piece) => piece.width > 0 || piece.height > 0);
  const lane = (piece: Box) => piece.width === 0 && piece.x === route.beside.x;
  const ordered = [...pieces].sort((a, b) => Number(lane(b)) - Number(lane(a)) || (b.width + b.height) - (a.width + a.height));
  for (const piece of ordered) yield* onPiece(piece, width);
  for (const piece of ordered.filter((item) => item.width === 0 && !lane(item))) {
    const upright = { x: piece.x, top: piece.y, bottom: piece.y + piece.height };
    yield* beside(upright, outward);
    yield* beside(upright, inward);
  }
}

/** Every place along one piece where a pill of `width` sits centred on it, middle first. */
function* onPiece(piece: Box, width: number): Generator<Spot> {
  const flat = piece.height === 0;
  const middle = flat ? piece.x + piece.width / 2 : piece.y + piece.height / 2;
  const room = flat ? width / 2 : PILL_HEIGHT / 2;
  const [low, high] = flat ? [piece.x + room, piece.x + piece.width - room] : [piece.y + room, piece.y + piece.height - room];
  for (const at of along(middle, low, high)) {
    const x = flat ? at : piece.x;
    const y = flat ? piece.y : at;
    yield { box: { x: x - width / 2, y: y - PILL_HEIGHT / 2, width, height: PILL_HEIGHT }, label: { x, y, align: "middle" }, onLine: true };
  }
}

/** The middle-left (`start`) or middle-right (`end`) of a pill of `width` just beside an upright piece, along it, middle first. */
function* besidePiece(piece: Upright, align: "start" | "end", width: number): Generator<Spot> {
  const x = align === "start" ? piece.x + PILL_GAP : piece.x - PILL_GAP - width;
  for (const y of along((piece.top + piece.bottom) / 2, piece.top + PILL_HEIGHT / 2, piece.bottom - PILL_HEIGHT / 2)) {
    yield { box: { x, y: y - PILL_HEIGHT / 2, width, height: PILL_HEIGHT }, label: { x: align === "start" ? x : x + width, y, align }, onLine: false };
  }
}

/**
 * Places each loop's pill on a level (see the file's head): `routes` are its loops in routing order (shorter loops first)
 * with their texts in `texts`, among the level's cards (`boxes`), its forward edges as drawn and their condition pills.
 */
export function placePills(
  boxes: ReadonlyMap<string, Box>, forward: readonly ForwardRoute[], conditionPills: readonly Box[], routes: readonly LoopRoute[],
  texts: ReadonlyMap<string, string | undefined>
): LoopRoute[] {
  const cards = [...boxes.values()];
  const arrows = forward.flatMap((route) => pieces(route.points));
  const lines = new Map(routes.map((route) => [route.id, routePieces(route.points)]));
  const loopLines = [...lines.values()].flat();
  const placed: Box[] = [...conditionPills];
  // The rooms kept for round-the-rows loops' pills: each is taken by its own loop's pill only.
  const kept = routes.flatMap((route) => route.room === undefined ? [] : [{ id: route.id, box: route.room }]);
  const free = (box: Box, others: readonly Box[]) => {
    const room = grow(box, CLEAR);
    return !others.some((other) => boxesMeet(room, other));
  };
  return routes.map((route) => {
    const text = texts.get(route.id);
    if (route.label === undefined || text === undefined) return route;
    // First with nothing under the pill; then, where a crowded gap leaves no such place, with a forward edge's line
    // allowed to pass under it (the pill is opaque and both stay whole), never a card, a loop's line or a pill.
    const others = kept.filter((item) => item.id !== route.id).map((item) => item.box);
    const clear = (spot: Spot, crossings: boolean) => free(spot.box, cards) && (crossings || free(spot.box, arrows)) && free(spot.box, placed) &&
      free(spot.box, others) && [...lines].every(([id, list]) => (spot.onLine && id === route.id) || free(spot.box, list));
    let spot: Spot | undefined;
    for (const crossings of [false, true]) {
      for (const candidate of spots(route, pillWidth(text))) if (clear(candidate, crossings)) { spot = candidate; break; }
      if (spot !== undefined) break;
    }
    if (spot === undefined) {
      const first = spots(route, pillWidth(text)).next().value as Spot;
      const box = beyond(first.box, first.label.align, [...cards, ...arrows, ...placed, ...loopLines]);
      spot = { box, label: { x: first.label.align === "start" ? box.x : box.x + box.width, y: first.label.y, align: first.label.align }, onLine: false };
    }
    placed.push(spot.box);
    return { ...route, label: spot.label, extent: extentOf(route.points, spot.label, text) };
  });
}

/** The last resort: the pill just past everything at its height, on its side, so it is never on a card, a line or a pill. */
function beyond(box: Box, align: Label["align"], all: readonly Box[]): Box {
  const band = all.filter((other) => other.y < box.y + box.height + CLEAR && box.y - CLEAR < other.y + other.height);
  if (align === "start") return { ...box, x: Math.max(box.x, ...band.map((other) => other.x + other.width + CLEAR + 1)) };
  return { ...box, x: Math.min(box.x, ...band.map((other) => other.x - CLEAR - 1 - box.width)) };
}
