// Where a handoff route is drawn: one concern, pure. A route is a curve from the source node's border to the target
// node's border, bowed to its own right (so a route and its reverse never overlap, and a route never runs along the
// workflow edge between the same two nodes or through a node between them), with its lock at the curve's middle.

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

export function routePath(from: Box, to: Box): RoutePath {
  const a = centre(from);
  const b = centre(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const bow = Math.max(ROUTE_MIN_BOW, length * BOW_SHARE);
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
