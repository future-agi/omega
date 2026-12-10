// Lane S2-GRAPH's e2e helpers (STUDIO-10X §14.2: each lane's specs are its own files). A copy of the samples project
// whose house model is swapped, in the copy only, for a scripted one (deterministic and keyless: each reply is a
// function of the request), so the real Draft and review sample runs its real graph, tools and loop with no key: the
// writer writes "Draft vN" after the last draft it was shown (taking WRITER_MS, or HOLD_MS for its second draft when the
// brief says [hold], a pass long enough that a live frame held back would show), the critic approves draft v2, or never when the
// brief says [never]. The shipped sample is unchanged and stays on
// vertex:gemini-3.5-flash. Readers of the map as a person sees it: card positions, the loop's geometry against every
// card, the pills. Evidence goes to the lane's `.omega/program/S2-GRAPH/` (STUDIO_S2_GRAPH_EVIDENCE overrides).

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { REPO } from "./harness.js";
import { samplesWorkspace, type L5Workspace } from "./l5-support.js";
import { mapSettled } from "./u3-map.js";

export const EVIDENCE = process.env.STUDIO_S2_GRAPH_EVIDENCE ?? path.join(REPO, ".omega", "program", "S2-GRAPH", "shots");
/** Long enough that a slow engine reads a running pass before it ends (the reads below are one snapshot each). */
export const WRITER_MS = 2500;
export const NEVER = "[never]";
/** In a brief, makes the writer's second draft take HOLD_MS: the live check reads pass 2 while it runs, in every engine. */
export const HOLD = "[hold]";
export const HOLD_MS = 12_000;

const SCRIPTED_HOUSE_MODEL = `// Verification only (lane S2-GRAPH e2e): the samples' house model swapped for a scripted one in this temp copy.
import { functionModel } from "@omega/core/testing";
export const HOUSE_MODEL = "vertex:gemini-3.5-flash";
const text = (request) => JSON.stringify(request.messages);
const version = (said) => Math.max(0, ...[...said.matchAll(/Draft v(\\d+)/g)].map((match) => Number(match[1])));
export function houseModel() {
  return functionModel({
    id: HOUSE_MODEL,
    respond: async (request) => {
      const said = text(request);
      if (said.includes("house style")) {
        const draft = version(said);
        const approved = !said.includes(${JSON.stringify(NEVER)}) && draft >= 2;
        return JSON.stringify(approved ? { verdict: "approved", notes: "" } : { verdict: "needs work", notes: "Draft v" + draft + ": the headline is too long." });
      }
      const hold = said.includes(${JSON.stringify(HOLD)}) && version(said) === 1;
      await new Promise((resolve) => setTimeout(resolve, hold ? ${HOLD_MS} : ${WRITER_MS}));
      return "Draft v" + (version(said) + 1) + ": Open weekends\\nAcme now opens on Saturdays and Sundays, 10:00 to 16:00. Visit us.";
    }
  });
}
`;

/** The samples project with the scripted house model (the copy's only change). */
export async function loopWorkspace(name: string): Promise<L5Workspace> {
  const ws = await samplesWorkspace(name);
  writeFileSync(path.join(ws.project, "entries", "house-model.ts"), SCRIPTED_HOUSE_MODEL);
  return ws;
}

export interface CardBox { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Each card's box on screen, and its place in the map's own coordinates (the flow node's transform). */
export function cardPlaces(page: Page): Promise<{ readonly screen: CardBox[]; readonly flow: Record<string, string> }> {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')];
    return {
      screen: cards.map((card) => {
        const box = card.getBoundingClientRect();
        return { id: card.dataset.nodeId!, x: box.x, y: box.y, width: box.width, height: box.height };
      }),
      flow: Object.fromEntries(cards.map((card) => [card.dataset.nodeId!, (card.closest(".react-flow__node") as HTMLElement | null)?.style.transform ?? ""]))
    };
  });
}

/**
 * The loop edge as drawn: whether its path is drawn (a length), where its lane is on screen (the rightmost x its path
 * reaches), and the cards whose box the lane's height passes that it overlaps (should be none), read off the DOM.
 */
export function loopGeometry(page: Page, edgeId: string): Promise<{ drawn: boolean; back: string | null; laneX: number; crossed: string[]; pillLeft: number }> {
  return page.evaluate((id) => {
    const path = document.querySelector<SVGPathElement>(`[data-testid="studio-edge"][data-edge-id="${id}"]`);
    if (path === null) return { drawn: false, back: null, laneX: Number.NaN, crossed: [], pillLeft: Number.NaN };
    const length = path.getTotalLength();
    const svg = path.ownerSVGElement!;
    const matrix = path.getScreenCTM()!;
    const points: Array<{ x: number; y: number }> = [];
    for (let at = 0; at <= length; at += 2) {
      const point = path.getPointAtLength(at);
      const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
      points.push({ x: screen.x, y: screen.y });
    }
    void svg;
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')];
    // A point inside a card's box by more than 2 px (the path starts and ends on two cards' edges).
    const crossed = cards.filter((card) => {
      const box = card.getBoundingClientRect();
      return points.some((point) => point.x > box.left + 2 && point.x < box.right - 2 && point.y > box.top + 2 && point.y < box.bottom - 2);
    }).map((card) => card.dataset.nodeId!);
    const pill = document.querySelector<HTMLElement>(`[data-testid="edge-label"][data-pill-edge="${id}"]`);
    return {
      drawn: length > 0, back: path.dataset.back ?? null, laneX: Math.max(...points.map((point) => point.x)), crossed,
      pillLeft: pill?.getBoundingClientRect().left ?? Number.NaN
    };
  }, edgeId);
}

/**
 * One snapshot of a running step and the edges into it, read in one go (a step may end between two separate reads):
 * the card's status and pass word, and each edge's taken and running marks.
 */
export function runningSnapshot(page: Page, nodeId: string): Promise<{
  status: string | null; pass: string | null; animation: string | null; edges: Record<string, { taken: boolean; running: boolean }>;
}> {
  return page.evaluate((id) => {
    const card = document.querySelector<HTMLElement>(`[data-testid="studio-node"][data-node-id="${id}"]`);
    const edges = Object.fromEntries([...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')].map((edge) =>
      [edge.dataset.edgeId!, { taken: edge.dataset.taken === "true", running: edge.dataset.running === "true" }]));
    return {
      status: card?.dataset.status ?? null, pass: card?.querySelector('[data-testid="node-pass"]')?.textContent ?? null,
      animation: card === null ? null : getComputedStyle(card).animationName, edges
    };
  }, nodeId);
}

export interface PillSeen {
  readonly edge: string;
  readonly loop: boolean;
  readonly text: string;
  /** Share of a 9 × 3 grid of points inside the pill where the pill itself is on top (1: wholly visible). */
  readonly visible: number;
  /** What is on top where the pill is not: a card's node id, or the element's class. */
  readonly coveredBy: string[];
  /** Cards the pill's box overlaps. */
  readonly onCards: string[];
  /** Other edges whose drawn path passes inside the pill's box. */
  readonly linesUnder: string[];
  /**
   * Whether its text is cut: the pill narrower than its words, or its condition part (a clipped flex child, which does
   * not widen the pill's own scroll width) ending in an ellipsis.
   */
  readonly cut: boolean;
  /** A loop pill's ceiling (" · max 3"): drawn whole and inside the pill's padding; null on a pill with no ceiling. */
  readonly ceilingWhole: boolean | null;
}

/** Every edge pill on the map as a person sees it: what covers it, what it overlaps, what runs under it. */
export function pillReport(page: Page): Promise<PillSeen[]> {
  return page.evaluate(() => {
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, w: box.width, h: box.height };
    };
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map((card) => ({ id: card.dataset.nodeId!, ...rect(card) }));
    const paths = [...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')];
    return [...document.querySelectorAll<HTMLElement>('[data-testid="edge-label"]')].map((pill) => {
      const box = rect(pill);
      const onCards = cards.filter((card) => box.x < card.x + card.w - 1 && card.x < box.x + box.w - 1 && box.y < card.y + card.h - 1 && card.y < box.y + box.h - 1)
        .map((card) => card.id);
      let shown = 0;
      let total = 0;
      const coveredBy = new Set<string>();
      for (let i = 1; i < 10; i += 1) {
        for (let j = 1; j < 4; j += 1) {
          total += 1;
          const at = document.elementFromPoint(box.x + (box.w * i) / 10, box.y + (box.h * j) / 4);
          if (at !== null && pill.contains(at)) shown += 1;
          else coveredBy.add((at?.closest('[data-testid="studio-node"]') as HTMLElement | null)?.dataset.nodeId ?? at?.className?.toString() ?? "nothing");
        }
      }
      const linesUnder = paths.filter((path) => path.dataset.edgeId !== pill.dataset.pillEdge).filter((path) => {
        const matrix = path.getScreenCTM()!;
        const length = path.getTotalLength();
        for (let at = 0; at <= length; at += 2) {
          const point = path.getPointAtLength(at);
          const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
          if (screen.x > box.x + 1 && screen.x < box.x + box.w - 1 && screen.y > box.y + 1 && screen.y < box.y + box.h - 1) return true;
        }
        return false;
      }).map((path) => path.dataset.edgeId!);
      const parts = [...pill.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
      const ceiling = pill.querySelector<HTMLElement>('[data-testid="pill-ceiling"]');
      // Its padding (8 px) and border (1 px) inside the pill's box, as drawn at the map's zoom (the box on screen over its
      // laid-out width), half a pixel either way for rounding.
      const scale = pill.offsetWidth > 0 ? box.w / pill.offsetWidth : 1;
      const inner = { left: box.x + 9 * scale - 0.5, right: box.x + box.w - 9 * scale + 0.5 };
      const ceilingBox = ceiling?.getBoundingClientRect();
      return {
        edge: pill.dataset.pillEdge ?? "", loop: pill.dataset.loop === "true", text: pill.textContent ?? "", visible: shown / total,
        coveredBy: [...coveredBy], onCards, linesUnder,
        cut: pill.scrollWidth > pill.clientWidth || parts.some((part) => part.scrollWidth > part.clientWidth),
        ceilingWhole: ceiling === null || ceilingBox === undefined ? null
          : ceiling.scrollWidth <= ceiling.clientWidth && ceilingBox.left >= inner.left && ceilingBox.right <= inner.right
      };
    });
  });
}

/** Sideways scroll at the window's current width, once the page has laid out at that width (WebKit resizes late). */
export async function sidewaysAt(page: Page, width: number): Promise<number> {
  await page.waitForFunction((want) => window.innerWidth === want && document.documentElement.clientWidth <= want, width);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

/**
 * What overlaps on the map, read off the DOM as drawn, in screen pixels, whether or not it is inside the map pane (a
 * card or pill past the pane's edge is measured the same way): cards on cards, pills on cards, pills on pills, a line
 * through a card (its own ends excepted), another edge's line under a pill (edges between one pair of steps share one
 * line, `data-line` and `data-pill-line`, so a pill on that line is on its own); and, for each pill wholly inside the pane,
 * what is on top of it at a 9 x 3 grid of points (the pill itself everywhere, or what covers it).
 */
export interface MapOverlaps {
  readonly cards: number;
  readonly pills: Array<{ readonly edge: string; readonly text: string; readonly inPane: boolean }>;
  readonly cardOnCard: string[];
  readonly pillOnCard: string[];
  readonly pillOnPill: string[];
  readonly lineThroughCard: string[];
  readonly lineUnderPill: string[];
  readonly coveredInPane: string[];
}

export function mapOverlaps(page: Page): Promise<MapOverlaps> {
  return page.evaluate(() => {
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, w: box.width, h: box.height };
    };
    type Rect = ReturnType<typeof rect>;
    const meet = (a: Rect, b: Rect, inset: number) => a.x + inset < b.x + b.w && b.x + inset < a.x + a.w && a.y + inset < b.y + b.h && b.y + inset < a.y + a.h;
    const inside = (point: { x: number; y: number }, box: Rect, inset: number) =>
      point.x > box.x + inset && point.x < box.x + box.w - inset && point.y > box.y + inset && point.y < box.y + box.h - inset;
    const pane = rect(document.querySelector(".react-flow")!);
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')].map((card) => ({ id: card.dataset.nodeId!, ...rect(card) }));
    const pills = [...document.querySelectorAll<HTMLElement>('[data-testid="edge-label"]')].map((pill) => ({
      edge: pill.dataset.pillEdge ?? "", line: pill.dataset.pillLine ?? pill.dataset.pillEdge ?? "", text: pill.textContent ?? "", element: pill, ...rect(pill)
    }));
    const lines = [...document.querySelectorAll<SVGPathElement>('[data-testid="studio-edge"]')].map((path) => {
      const matrix = path.getScreenCTM()!;
      const length = path.getTotalLength();
      const points: Array<{ x: number; y: number }> = [];
      // Every 2 units along the line, leaving out 6 units at each end (where it leaves and enters its own cards).
      for (let at = 6; at <= length - 6; at += 2) {
        const point = path.getPointAtLength(at);
        points.push(new DOMPoint(point.x, point.y).matrixTransform(matrix));
      }
      return { id: path.dataset.edgeId!, line: path.dataset.line ?? path.dataset.edgeId!, points };
    });
    const pairs = <T extends Rect & { readonly id?: string; readonly edge?: string }>(list: readonly T[], inset: number) => list.flatMap((a, index) =>
      list.slice(index + 1).filter((b) => meet(a, b, inset)).map((b) => `${a.id ?? a.edge} / ${b.id ?? b.edge}`));
    const inPane = (box: Rect) => box.x >= pane.x && box.y >= pane.y && box.x + box.w <= pane.x + pane.w && box.y + box.h <= pane.y + pane.h;
    const covered = pills.filter(inPane).flatMap((pill) => {
      const by = new Set<string>();
      for (let i = 1; i < 10; i += 1) {
        for (let j = 1; j < 4; j += 1) {
          const at = document.elementFromPoint(pill.x + (pill.w * i) / 10, pill.y + (pill.h * j) / 4);
          if (at === null || pill.element.contains(at)) continue;
          by.add((at.closest('[data-testid="studio-node"]') as HTMLElement | null)?.dataset.nodeId ?? at.className.toString());
        }
      }
      return by.size === 0 ? [] : [`${pill.edge} under ${[...by].join(", ")}`];
    });
    return {
      cards: cards.length,
      pills: pills.map((pill) => ({ edge: pill.edge, text: pill.text, inPane: inPane(pill) })),
      cardOnCard: pairs(cards, 1),
      pillOnCard: pills.flatMap((pill) => cards.filter((card) => meet(pill, card, 1)).map((card) => `${pill.edge} on ${card.id}`)),
      pillOnPill: pairs(pills, 0.5),
      lineThroughCard: lines.flatMap((line) => cards.filter((card) => line.points.some((point) => inside(point, card, 2))).map((card) => `${line.id} through ${card.id}`)),
      lineUnderPill: pills.flatMap((pill) => lines.filter((line) => line.line !== pill.line && line.points.some((point) => inside(point, pill, 1))).map((line) => `${line.id} under ${pill.edge}`)),
      coveredInPane: covered
    };
  });
}

/** Waits until the map's layout has stopped changing (cards measured and laid out again) and the map has settled. */
export async function layoutSettled(page: Page): Promise<string> {
  let last: string | null = null;
  let since = Date.now();
  const until = Date.now() + 15_000;
  for (;;) {
    const now = await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="canvas"]')?.dataset.layout ?? null);
    if (now !== last) { last = now; since = Date.now(); }
    if (now !== null && Date.now() - since >= 400) break;
    if (Date.now() > until) throw new Error(`the map's layout kept changing: ${now}`);
    await page.waitForTimeout(50);
  }
  await mapSettled(page);
  return last ?? "";
}

export function evidence(name: string): string {
  mkdirSync(EVIDENCE, { recursive: true });
  return path.join(EVIDENCE, name);
}
