// The checks the map's lines and pills are held to (lane S2-GRAPH), shared by the layout tests: one concern, test
// support only. They read the layout as drawn and never ask the placer how it decided.
//   Never, on any graph: a card on a card; a pill (a condition's or a loop's) on a card or on another pill; a forward
//   edge's line through a card; a forward edge running across inside a row (it runs across only between rows); a
//   forward line under another forward edge's pill; a loop's line through a card or under any pill but its own; two
//   loops on one line; a loop on a forward edge's line; two forward edges on one line unless they leave one step
//   together or enter one step together, or are edges between one pair of steps (parallel-edges.ts), which share their
//   whole line: the same points, declared as that line's members, each pill on it and on no other pill.
//   Always: each forward edge leaves its source's bottom middle and enters its target's top middle, and its pill sits on
//   its own line; ranks follow forward edges (back edges go up); a loop's pill is with its own loop (or, where nothing
//   near it is clear, just beyond everything at its height) and held by its route's extent.
//   Counted, and bounded by the callers: a forward line under a loop's pill (a crowded gap), a loop pill away from its
//   loop, a loop pill not beside its lane. A hand-made graph (`crowded` false) has none of them.

import { expect } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { loopFacts } from "./back-edges.js";
import type { ForwardRoute } from "./forward-routes.js";
import type { GraphLayout } from "./layout.js";
import { routeHitsBoxes, type Box, type LoopRoute, type Point } from "./loop-routes.js";
import { edgeText } from "./model.js";
import { pillWidth } from "./pill-size.js";

export type Doc = Pick<StudioGraphDocument, "nodes" | "edges" | "entryNodeIds">;
type Segment = readonly [Point, Point];

/** Absolute boxes of every card (a child's position is relative to its group). */
export function boxes(layout: GraphLayout): Map<string, Box> {
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  const origin = (id: string | null): { x: number; y: number } => {
    if (id === null) return { x: 0, y: 0 };
    const node = byId.get(id)!;
    const parent = origin(node.parentId);
    return { x: parent.x + node.x, y: parent.y + node.y };
  };
  return new Map(layout.nodes.map((node) => {
    const at = origin(node.parentId);
    return [node.id, { x: at.x + node.x, y: at.y + node.y, width: node.width, height: node.height }];
  }));
}

const segments = (points: readonly Point[]): Segment[] =>
  points.slice(1).map((point, index) => [points[index]!, point] as const).filter(([a, b]) => a.x !== b.x || a.y !== b.y);

/** Whether two axis-aligned segments run along the same line for more than a point. */
function overlap([a1, a2]: Segment, [b1, b2]: Segment): boolean {
  const vertical = (s: Point, t: Point) => s.x === t.x;
  if (vertical(a1, a2) && vertical(b1, b2) && Math.abs(a1.x - b1.x) < 1) {
    return Math.min(Math.max(a1.y, a2.y), Math.max(b1.y, b2.y)) - Math.max(Math.min(a1.y, a2.y), Math.min(b1.y, b2.y)) > 1;
  }
  if (!vertical(a1, a2) && !vertical(b1, b2) && Math.abs(a1.y - b1.y) < 1) {
    return Math.min(Math.max(a1.x, a2.x), Math.max(b1.x, b2.x)) - Math.max(Math.min(a1.x, a2.x), Math.min(b1.x, b2.x)) > 1;
  }
  return false;
}

/** A loop pill's box as the map draws it (EdgeLine: its point is its middle-left, middle-right or middle; 22 px tall; never wider than pillWidth). */
export function pillOf(route: LoopRoute, text: string): Box {
  const width = pillWidth(text);
  const label = route.label!;
  return { x: label.align === "start" ? label.x : label.align === "end" ? label.x - width : label.x - width / 2, y: label.y - 11, width, height: 22 };
}

/** A forward pill's box as the map draws it: centred on its point, 22 px tall, never wider than pillWidth. */
export function forwardPillOf(middle: Point, text: string): Box {
  const width = pillWidth(text);
  return { x: middle.x - width / 2, y: middle.y - 11, width, height: 22 };
}

/** Whether a box and an axis-aligned segment share any area, `gap` px around the box included. */
function meets(box: Box, a: Point, b: Point, gap = 2): boolean {
  return Math.max(a.x, b.x) > box.x - gap && Math.min(a.x, b.x) < box.x + box.width + gap &&
    Math.max(a.y, b.y) > box.y - gap && Math.min(a.y, b.y) < box.y + box.height + gap;
}
const corners = (box: Box): Segment => [{ x: box.x, y: box.y }, { x: box.x + box.width, y: box.y + box.height }];

/**
 * Where a pill sits on its own loop: beside its lane outside it (`lane`), beside another upright piece of its own line
 * (`beside`), or centred on its own line (`on`); undefined when it is with none of them (cut loose from its loop).
 */
function pillPlace(route: LoopRoute, pill: Box): "lane" | "beside" | "on" | undefined {
  const pieces = segments(route.points);
  const uprights = pieces.filter(([a, b]) => a.x === b.x);
  const laneX = route.side === "right" ? Math.max(...uprights.map(([a]) => a.x)) : Math.min(...uprights.map(([a]) => a.x));
  const middleY = pill.y + pill.height / 2;
  const besidePiece = (x: number, low: number, high: number, side: "right" | "left") =>
    (side === "right" ? pill.x - x : x - (pill.x + pill.width)) === 6 && pill.y >= low && pill.y + pill.height <= high;
  const lane = uprights.filter(([a]) => a.x === laneX).flatMap(([a, b]) => [a.y, b.y]);
  const [low, high] = route.kind === "self" ? [route.beside.top, route.beside.bottom] : [Math.min(...lane), Math.max(...lane)];
  if (besidePiece(laneX, low, high, route.side)) return "lane";
  if (route.label!.align === "middle") {
    const centre = { x: pill.x + pill.width / 2, y: middleY };
    return pieces.some(([a, b]) => Math.min(a.x, b.x) <= centre.x && centre.x <= Math.max(a.x, b.x) && Math.min(a.y, b.y) <= centre.y && centre.y <= Math.max(a.y, b.y)) ? "on" : undefined;
  }
  const along = (a: Point, b: Point) => Math.min(a.y, b.y) <= middleY && middleY <= Math.max(a.y, b.y);
  return uprights.some(([a, b]) => along(a, b) && (besidePiece(a.x, -Infinity, Infinity, "right") || besidePiece(a.x, -Infinity, Infinity, "left"))) ? "beside" : undefined;
}

/**
 * What the pills of one layout did: how many loop pills there were, where they sat and how many have a forward line
 * under them; how many forward pills.
 */
export interface PillTally { pills: number; overForward: number; places: Record<string, number>; forward: number }
export const noPills = (): PillTally => ({ pills: 0, overForward: 0, places: {}, forward: 0 });
/** Where a loop pill that sits with none of its loop's pieces was put: just beyond everything at its height (pills.ts). */
const AWAY = "away";

/** A forward route's pieces, each marked as part of its trunk out of its source (`first`) or into its target (`last`). */
function forwardPieces(route: ForwardRoute): Array<{ readonly segment: Segment; readonly first: boolean; readonly last: boolean }> {
  const list = segments(route.points);
  return list.map((segment, index) => ({
    segment,
    first: index === 0 || (index === 1 && segment[0].y === segment[1].y),
    last: index === list.length - 1 || (index === list.length - 2 && segment[0].y === segment[1].y)
  }));
}

/**
 * Each forward edge as drawn: from its source's bottom middle (the bottom of its slot) to its target's top middle, in
 * straight pieces, through no card of its level, running across only between rows; its pill on its own line; and no two
 * forward edges on one line unless both leave one step there or both enter one step there.
 */
function expectForward(doc: Doc, layout: GraphLayout, cards: ReadonlyMap<string, Box>, parents: ReadonlyMap<string, string | null>, ancestors: (id: string) => Set<string>): void {
  const level = (id: string) => parents.get(id) ?? null;
  for (const edge of doc.edges) {
    if (layout.loops.back.has(edge.id) || edge.source === edge.target || !cards.has(edge.source) || !cards.has(edge.target) || level(edge.source) !== level(edge.target)) continue;
    const route = layout.forward.get(edge.id);
    expect(route, `${edge.id} has a route`).toBeDefined();
    const source = cards.get(edge.source)!;
    const target = cards.get(edge.target)!;
    expect([route!.points[0], route!.points.at(-1)], `${edge.id} leaves and enters at the middles`)
      .toEqual([{ x: source.x + source.width / 2, y: source.y + source.height }, { x: target.x + target.width / 2, y: target.y }]);
    for (const [a, b] of segments(route!.points)) expect(a.x === b.x || a.y === b.y, `${edge.id} is drawn in straight pieces`).toBe(true);
    const around = ancestors(edge.source);
    const others = [...cards].filter(([id]) => !around.has(id) && level(id) === level(edge.source)).map(([, box]) => box);
    expect(routeHitsBoxes(route!.points, others), `${edge.id}'s line crosses a card`).toBe(false);
    const rows = [...cards].filter(([id]) => level(id) === level(edge.source)).map(([, box]) => box);
    for (const [a, b] of segments(route!.points).filter(([a, b]) => a.y === b.y)) {
      expect(rows.some((box) => box.y <= a.y && a.y <= box.y + box.height), `${edge.id} runs across inside a row`).toBe(false);
    }
    const text = edgeText(edge)?.short;
    if (text === undefined) { expect(route!.pill, `${edge.id} has no text, so no pill`).toBeUndefined(); continue; }
    const pill = route!.pill;
    expect(pill, `${edge.id} has a pill`).toBeDefined();
    const onOwn = segments(route!.points).some(([a, b]) => a.x === b.x && a.x === pill!.x && Math.min(a.y, b.y) <= pill!.y - 11 && pill!.y + 11 <= Math.max(a.y, b.y));
    expect(onOwn, `${edge.id}'s pill sits on its own line`).toBe(true);
  }
  const routes = [...layout.forward.values()];
  // Edges between one pair of steps share one line, all of it; every other pair keeps the rule above.
  const pairs = new Map<string, string[]>();
  for (const route of routes) pairs.set(JSON.stringify([route.source, route.target]), [...(pairs.get(JSON.stringify([route.source, route.target])) ?? []), route.id]);
  for (const members of pairs.values()) {
    const lead = layout.forward.get(members[0]!)!;
    for (const id of members) {
      const route = layout.forward.get(id)!;
      if (members.length === 1) { expect(route.line, `${id} is alone between its steps`).toBeUndefined(); continue; }
      expect(route.line, `${id} shares the line of the edges between its steps`).toEqual({ lead: members[0], members });
      expect(route.points, `${id} is drawn on its pair's one line`).toEqual(lead.points);
    }
  }
  const sameLine = (a: ForwardRoute, b: ForwardRoute) => a.line !== undefined && a.line.lead === b.line?.lead;
  routes.forEach((route, index) => {
    for (const other of routes.slice(index + 1)) {
      if (sameLine(route, other)) continue;
      for (const a of forwardPieces(route)) for (const b of forwardPieces(other)) {
        if (!overlap(a.segment, b.segment)) continue;
        const together = (a.first && b.first && route.source === other.source) || (a.last && b.last && route.target === other.target);
        expect(together, `${route.id} and ${other.id} share a line`).toBe(true);
      }
    }
  });
}

/**
 * Every pill: a loop's with its own loop (beside its lane, nearly always; else beside or on its own line) and held by
 * its extent; each on no card, under no loop's line but its own, under no other forward edge's line (a loop pill's are
 * counted), and on no other pill.
 */
function expectCleanPills(doc: Doc, layout: GraphLayout, cards: ReadonlyMap<string, Box>, parents: ReadonlyMap<string, string | null>, ancestors: (id: string) => Set<string>): PillTally {
  const tally = noPills();
  const routes = [...layout.routes.values()];
  const forward = [...layout.forward.values()];
  const level = (id: string) => parents.get(id) ?? null;
  const pills: Array<[string, Box]> = [];
  const onCards = (pill: Box, nodeId: string) => {
    const around = ancestors(nodeId);
    return [...cards].filter(([id, box]) => !around.has(id) && meets(pill, ...corners(box), 1)).map(([id]) => id);
  };
  const edgeOf = (id: string) => doc.edges.find((item) => item.id === id)!;
  for (const route of routes) {
    const edge = edgeOf(route.id);
    const text = edgeText(edge)?.short;
    if (text === undefined) { expect(route.label, `${route.id} has no text, so no pill`).toBeUndefined(); continue; }
    const pill = pillOf(route, text);
    pills.push([route.id, pill]);
    tally.pills += 1;
    const place = pillPlace(route, pill) ?? AWAY;
    tally.places[place] = (tally.places[place] ?? 0) + 1;
    expect(route.extent.x <= pill.x && pill.x + pill.width <= route.extent.x + route.extent.width, `${route.id}'s extent holds its pill`).toBe(true);
    expect(onCards(pill, edge.source), `${route.id}'s pill is on a card`).toEqual([]);
    for (const other of routes) {
      if (other.id === route.id && place === "on") continue;
      for (const [a, b] of segments(other.points)) expect(meets(pill, a, b), `${route.id}'s pill is on ${other.id}'s line`).toBe(false);
    }
    const under = forward.filter((step) => level(step.source) === level(edge.source)).some((step) => segments(step.points).some(([a, b]) => meets(pill, a, b)));
    if (under) tally.overForward += 1;
  }
  for (const route of forward) {
    const text = edgeText(edgeOf(route.id))?.short;
    if (text === undefined || route.pill === undefined) continue;
    const pill = forwardPillOf(route.pill, text);
    pills.push([route.id, pill]);
    tally.forward += 1;
    expect(onCards(pill, route.source), `${route.id}'s pill is on a card`).toEqual([]);
    for (const loop of routes) for (const [a, b] of segments(loop.points)) expect(meets(pill, a, b), `${loop.id}'s line is under ${route.id}'s pill`).toBe(false);
    for (const other of forward) {
      const sameLine = route.line !== undefined && route.line.lead === other.line?.lead;
      if (other.id === route.id || sameLine || level(other.source) !== level(route.source)) continue;
      for (const [a, b] of segments(other.points)) expect(meets(pill, a, b, 1), `${other.id}'s line is under ${route.id}'s pill`).toBe(false);
    }
  }
  pills.forEach(([id, pill], index) => {
    for (const [otherId, other] of pills.slice(index + 1)) expect(meets(pill, ...corners(other)), `${id}'s pill is on ${otherId}'s`).toBe(false);
  });
  return tally;
}

/**
 * Every check the map's lines and pills are held to, on one laid-out graph (see the file's head); a hand-made graph
 * (`crowded` false) also has no forward edge's line under any loop pill and every loop pill beside its lane.
 */
export function expectCleanLoops(doc: Doc, layout: GraphLayout, crowded = false): PillTally {
  const cards = boxes(layout);
  const facts = loopFacts(doc);
  expect([...layout.routes.keys()].sort(), "every back edge has a route").toEqual([...facts.back].sort());
  const parents = new Map(doc.nodes.map((node) => [node.id, node.parentId]));
  const ancestors = (id: string): Set<string> => {
    const out = new Set<string>();
    for (let at = parents.get(id) ?? null; at !== null; at = parents.get(at) ?? null) out.add(at);
    return out;
  };
  // No card on a card (a card inside a group is on that group, and only on it).
  const list = [...cards];
  list.forEach(([id, box], index) => {
    for (const [otherId, other] of list.slice(index + 1)) {
      if (ancestors(id).has(otherId) || ancestors(otherId).has(id)) continue;
      expect(meets(box, ...corners(other), -1), `${id} is on ${otherId}`).toBe(false);
    }
  });
  const routes = [...layout.routes.values()];
  for (const route of routes) {
    const around = ancestors(doc.edges.find((edge) => edge.id === route.id)!.source);
    const others = [...cards].filter(([id]) => !around.has(id)).map(([, box]) => box);
    expect(routeHitsBoxes(route.points, others), `${route.id} crosses a card`).toBe(false);
    for (const [a, b] of segments(route.points)) expect(a.x === b.x || a.y === b.y, `${route.id} is drawn in straight pieces`).toBe(true);
    for (const step of layout.forward.values()) {
      for (const a of segments(route.points)) for (const b of segments(step.points)) expect(overlap(a, b), `${route.id} runs along ${step.id}`).toBe(false);
    }
  }
  routes.forEach((route, index) => {
    for (const other of routes.slice(index + 1)) {
      for (const a of segments(route.points)) for (const b of segments(other.points)) expect(overlap(a, b), `${route.id} and ${other.id} share a line`).toBe(false);
    }
  });
  // Ranked by forward edges: every forward edge goes down, every back edge goes up (or to itself).
  for (const edge of doc.edges) {
    const source = cards.get(edge.source);
    const target = cards.get(edge.target);
    if (source === undefined || target === undefined || source === target || edge.parentId !== (doc.nodes.find((node) => node.id === edge.source)?.parentId ?? null)) continue;
    if (facts.back.has(edge.id)) expect(target.y, `${edge.id} goes back up`).toBeLessThan(source.y);
    else expect(target.y, `${edge.id} goes down`).toBeGreaterThan(source.y);
  }
  expectForward(doc, layout, cards, parents, ancestors);
  const tally = expectCleanPills(doc, layout, cards, parents, ancestors);
  if (!crowded) {
    expect(tally.overForward, "no forward edge's line under a loop pill").toBe(0);
    expect(tally.places.lane ?? 0, "every loop pill beside its lane").toBe(tally.pills);
  }
  return tally;
}

export function add(total: PillTally, one: PillTally): void {
  total.pills += one.pills;
  total.overForward += one.overForward;
  total.forward += one.forward;
  for (const [place, count] of Object.entries(one.places)) total.places[place] = (total.places[place] ?? 0) + count;
}

/**
 * Over many generated graphs: nearly every loop pill is beside its lane (`lane`, 98 in 100 by default; the rest sit on
 * their own line or beside another piece of it, never on anything); a forward edge's line passes under a loop pill in at
 * most one in a hundred (a loop round the rows in a crowded gap); a loop pill is away from its loop in at most one in
 * ten thousand (nothing near its loop clear). Everything else is checked on every graph by expectCleanLoops, with no
 * allowance.
 */
export function expectRareCrowding(total: PillTally, lane = 0.98): void {
  if (process.env.LOOP_TRIALS !== undefined) {
    console.info(`loop pills ${total.pills}, over a forward line ${total.overForward}, places ${JSON.stringify(total.places)}; forward pills ${total.forward}`);
  }
  expect(total.pills).toBeGreaterThan(0);
  expect(total.forward).toBeGreaterThan(0);
  expect(total.overForward, "loop pills with a forward edge's line under them").toBeLessThanOrEqual(Math.ceil(total.pills / 100));
  expect((total.places.lane ?? 0) / total.pills, "share of loop pills beside their lane").toBeGreaterThanOrEqual(lane);
  expect(total.places[AWAY] ?? 0, "loop pills away from their loop").toBeLessThanOrEqual(Math.ceil(total.pills / 10_000));
}
