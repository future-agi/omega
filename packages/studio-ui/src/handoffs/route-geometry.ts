// Where a handoff route is drawn: one concern, pure. A route is a curve from the source node's border to the target
// node's border, bowed to its own right (so a route and its reverse never overlap, and a route never runs along the
// workflow edge between the same two nodes), with its lock at the curve's middle. Where a card stands in its way, the
// route is bowed less or more, by the smallest change that leads the line and its lock past every card without taking the
// lock away from the map. Where there is no such way it keeps its usual one.

export interface Box { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface Point { readonly x: number; readonly y: number }

export interface RoutePath {
  /** SVG path data (flow coordinates). */
  readonly d: string;
  /** The curve's middle, where the lock and the delegation count sit. */
  readonly middle: Point;
  readonly start: Point;
  readonly end: Point;
}

/** How far a route's control point sits off the straight line: at least this, more for a longer route. */
export const ROUTE_MIN_BOW = 56;
/**
 * A quadratic curve's middle is half as far out as its control point, so 0.9 puts it 0.45 of the route's length off
 * the line: an adjacent pair clears the workflow edge between them, and a route past a node clears that node.
 */
const BOW_SHARE = 0.9;

/** Room kept between a card and a route's line, and between a card and the middle of its lock. */
const LINE_ROOM = 4;
const LOCK_ROOM = 16;
/** How far outside the box around all cards a route may take its lock to get past them: about half a card. */
const MAP_ROOM = 120;
/** How much the bow changes at a time while a route looks for its way. */
const BOW_STEP = 12;

/** The route between two cards, past the `others` (every box drawn; the two themselves and a group around them never count). */
export function routePath(from: Box, to: Box, others: readonly Box[] = []): RoutePath {
  const inTheWay = others.filter((box) => !holds(box, centre(from)) && !holds(box, centre(to)) && !holds(from, centre(box)) && !holds(to, centre(box)));
  const a = centre(from);
  const b = centre(to);
  const usual = Math.max(ROUTE_MIN_BOW, Math.hypot(b.x - a.x, b.y - a.y) * BOW_SHARE);
  const first = bowed(from, to, usual);
  if (isClear(first, inTheWay)) return first;
  const map = around([from, to, ...inTheWay]);
  let less = true, more = true;
  for (let change = BOW_STEP; less || more; change += BOW_STEP) {
    less &&= usual - change >= ROUTE_MIN_BOW;
    if (less) {
      const route = bowed(from, to, usual - change);
      if (holds(map, route.middle, MAP_ROOM) && isClear(route, inTheWay)) return route;
    }
    if (more) {
      const route = bowed(from, to, usual + change);
      more = holds(map, route.middle, MAP_ROOM);
      if (more && isClear(route, inTheWay)) return route;
    }
  }
  return first;
}

const holds = (box: Box, point: Point, room = 0): boolean =>
  point.x > box.x - room && point.x < box.x + box.width + room && point.y > box.y - room && point.y < box.y + box.height + room;

function around(boxes: readonly Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x)), y = Math.min(...boxes.map((box) => box.y));
  return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) - x, height: Math.max(...boxes.map((box) => box.y + box.height)) - y };
}

/** Whether the route's line and its lock pass all `boxes`. */
function isClear({ start, middle, end }: RoutePath, boxes: readonly Box[]): boolean {
  if (boxes.some((box) => holds(box, middle, LOCK_ROOM))) return false;
  const control = { x: 2 * middle.x - (start.x + end.x) / 2, y: 2 * middle.y - (start.y + end.y) / 2 };
  // Points at most two rooms apart, so that no corner of a card slips through between two of them.
  const parts = Math.ceil((Math.hypot(control.x - start.x, control.y - start.y) + Math.hypot(end.x - control.x, end.y - control.y)) / LINE_ROOM);
  for (let part = 0; part <= parts; part += 1) {
    const t = part / parts, u = 1 - t;
    const point = { x: u * u * start.x + 2 * t * u * control.x + t * t * end.x, y: u * u * start.y + 2 * t * u * control.y + t * t * end.y };
    if (boxes.some((box) => holds(box, point, LINE_ROOM))) return false;
  }
  return true;
}

function bowed(from: Box, to: Box, bow: number): RoutePath {
  const a = centre(from);
  const b = centre(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  // The right-hand normal of the direction a -> b.
  const control = { x: (a.x + b.x) / 2 - (dy / length) * bow, y: (a.y + b.y) / 2 + (dx / length) * bow };
  const start = borderPoint(from, control);
  const end = borderPoint(to, control);
  const middle = { x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x, y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y };
  return { d: `M ${fixed(start.x)} ${fixed(start.y)} Q ${fixed(control.x)} ${fixed(control.y)} ${fixed(end.x)} ${fixed(end.y)}`, middle, start, end };
}

export function centre(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Where the line from the box's centre toward `toward` leaves the box. */
export function borderPoint(box: Box, toward: Point): Point {
  const c = centre(box);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const sx = dx === 0 ? Infinity : (box.width / 2) / Math.abs(dx);
  const sy = dy === 0 ? Infinity : (box.height / 2) / Math.abs(dy);
  const scale = Math.min(sx, sy, 1);
  return { x: c.x + dx * scale, y: c.y + dy * scale };
}

const fixed = (value: number) => Number(value.toFixed(1));
