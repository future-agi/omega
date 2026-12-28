// Where a handoff route is drawn: one concern, pure. A route is a curve from the source node's border to the target
// node's border, bowed to its own right (so a route and its reverse never overlap, and a route never runs along the
// workflow edge between the same two nodes), with its lock at the curve's middle. Where a card stands in its way, the
// route is bowed less or more, by the smallest change that leads the line and its lock past every card.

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
/** How much the bow changes at a time while a route looks for its way, and the parts of the curve looked at. */
const BOW_STEP = 12;
const PARTS = 40;

/** The route between two cards, past the `others` (every box drawn; the two themselves and a group around them never count). */
export function routePath(from: Box, to: Box, others: readonly Box[] = []): RoutePath {
  const inTheWay = others.filter((box) => !holds(box, centre(from)) && !holds(box, centre(to)) && !holds(from, centre(box)) && !holds(to, centre(box)));
  const a = centre(from);
  const b = centre(to);
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const usual = Math.max(ROUTE_MIN_BOW, length * BOW_SHARE);
  const first = bowed(from, to, usual);
  let best = first;
  let least = covered(first, inTheWay);
  // Far enough out, a route is past every card.
  const far = Math.max(0, ...inTheWay.map((box) => Math.hypot(centre(box).x - a.x, centre(box).y - a.y) + box.width)) * 4;
  for (let change = BOW_STEP; least > 0 && change <= far; change += BOW_STEP) {
    for (const bow of [usual - change, usual + change]) {
      if (bow < ROUTE_MIN_BOW) continue;
      const route = bowed(from, to, bow);
      const count = covered(route, inTheWay);
      if (count < least) { best = route; least = count; }
    }
  }
  return best;
}

const holds = (box: Box, point: Point, room = 0): boolean =>
  point.x > box.x - room && point.x < box.x + box.width + room && point.y > box.y - room && point.y < box.y + box.height + room;

/** How many parts of the route lie on one of `boxes`; its lock counts as one more. */
function covered({ start, middle, end }: RoutePath, boxes: readonly Box[]): number {
  if (boxes.length === 0) return 0;
  const control = { x: 2 * middle.x - (start.x + end.x) / 2, y: 2 * middle.y - (start.y + end.y) / 2 };
  let count = boxes.some((box) => holds(box, middle, LOCK_ROOM)) ? 1 : 0;
  for (let part = 0; part <= PARTS; part += 1) {
    const t = part / PARTS;
    const at = (axis: "x" | "y") => (1 - t) ** 2 * start[axis] + 2 * t * (1 - t) * control[axis] + t ** 2 * end[axis];
    if (boxes.some((box) => holds(box, { x: at("x"), y: at("y") }, LINE_ROOM))) count += 1;
  }
  return count;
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
