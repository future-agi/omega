// Parallel forward edges (lane S2-GRAPH-B; STUDIO-10X §6.5 "Edges" and "Condition pills"): one concern, pure. Core
// accepts two or more edges between one pair of steps (only a repeated edge id is refused), and dagre cannot lay three
// of them out beside an edge that skips a row: it threw "Not possible to find intersection inside of the rectangle" and
// Studio's whole page went blank. So the layout hands dagre one edge per pair of steps on a level, named by the first
// one declared, with room for a stack of every condition's pill (each as wide as its own text, one above the other in
// declared order, PILL_STACK_GAP apart). Each edge of the pair then gets that one route, its own pill in the stack (an
// edge with no condition has none: labels are never invented), and the line it shares. The map draws the line once,
// in the look of the pair as a whole (taken when any of them was taken), and keeps every edge's own path, taken state
// and pill in the page, so no edge and no condition is lost. Back edges are never merged: each loop has its own lane.

import { LABEL_PAD, type ForwardRoute } from "./forward-routes.js";
import type { Box } from "./loop-routes.js";
import { PILL_HEIGHT, pillWidth } from "./pill-size.js";

/** Room between two pills stacked on one line (the checks keep 2 px round every pill, so this must be more than 4). */
export const PILL_STACK_GAP = 6;

/** The line two or more edges between one pair of steps share: the edge that draws it, and every edge on it in order. */
export interface SharedLine {
  readonly lead: string;
  readonly members: readonly string[];
}

interface Paired {
  readonly id: string;
  readonly source: string;
  readonly target: string;
}

/** Forward edges by pair of steps, in declared order: each group led by its first edge, the groups in their leads' order. */
export function pairGroups<E extends Paired>(edges: readonly E[]): E[][] {
  const groups = new Map<string, E[]>();
  for (const edge of edges) {
    const key = JSON.stringify([edge.source, edge.target]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [edge]);
    else group.push(edge);
  }
  return [...groups.values()];
}

const shown = (texts: ReadonlyArray<string | undefined>): string[] => texts.filter((text): text is string => text !== undefined);

/** The stack's own height: its pills one above the other (0 with none). */
const stackHeight = (count: number): number => count === 0 ? 0 : count * PILL_HEIGHT + (count - 1) * PILL_STACK_GAP;

/**
 * The box dagre keeps for one line's pills (nothing when no edge on it has a condition): as wide as the widest, as tall
 * as the stack, LABEL_PAD round it. One text gives exactly the room a lone edge's pill has always had.
 */
export function stackRoom(texts: ReadonlyArray<string | undefined>): { readonly width: number; readonly height: number } {
  const list = shown(texts);
  if (list.length === 0) return { width: 0, height: 0 };
  return { width: Math.max(...list.map((text) => pillWidth(text))) + 2 * LABEL_PAD, height: stackHeight(list.length) + 2 * LABEL_PAD };
}

/**
 * Each edge of a pair on the route laid out for the pair (`route.pill` is the middle of the stack): the same points,
 * its own pill (top to bottom in declared order), and the line it shares. A lone edge's route is returned as it is.
 */
export function memberRoutes(route: ForwardRoute, members: readonly Paired[], texts: ReadonlyArray<string | undefined>): ForwardRoute[] {
  if (members.length === 1) return [{ ...route, id: members[0]!.id }];
  const line: SharedLine = { lead: members[0]!.id, members: members.map((member) => member.id) };
  const top = route.pill === undefined ? 0 : route.pill.y - stackHeight(shown(texts).length) / 2 + PILL_HEIGHT / 2;
  let place = 0;
  return members.map((member, index) => {
    const own = route.pill !== undefined && texts[index] !== undefined;
    const pill = own ? { x: route.pill!.x, y: top + place * (PILL_HEIGHT + PILL_STACK_GAP) } : undefined;
    if (own) place += 1;
    return { ...route, id: member.id, pill, line };
  });
}

/** The routes that draw a line: every lone edge's and each shared line's lead (for what must keep clear of lines). */
export const drawnLines = (routes: readonly ForwardRoute[]): ForwardRoute[] => routes.filter((route) => route.line === undefined || route.line.lead === route.id);

/**
 * The pills a loop goes round, with each shared line's stack as ONE box: its pills and the room between them. A loop
 * routed round each pill on its own took a tall stack's upper pills for its row and ran across in the room under them,
 * through the pills below (S2-GRAPH-B, narrow regression: with four or more labelled edges between two steps, the loop
 * line under the fourth pill). `boxOf` gives an edge's own pill box; a lone edge's pill stays its own box.
 */
export function pillStacks(routes: readonly ForwardRoute[], boxOf: (route: ForwardRoute) => Box | undefined): Box[] {
  const stacks = new Map<string, Box[]>();
  for (const route of routes) {
    const box = boxOf(route);
    if (box === undefined) continue;
    const key = route.line?.lead ?? route.id;
    stacks.set(key, [...(stacks.get(key) ?? []), box]);
  }
  return [...stacks.values()].map((boxes) => {
    const x = Math.min(...boxes.map((box) => box.x));
    const y = Math.min(...boxes.map((box) => box.y));
    return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) - x, height: Math.max(...boxes.map((box) => box.y + box.height)) - y };
  });
}
