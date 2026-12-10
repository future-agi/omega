// The readable-scale floor (STUDIO-10X §6.3): the map is fitted to its pane but never drawn below 0.85 (13 px card
// text stays at least 11 px) nor above 1; a graph too tall for the floor starts at its top, MAP_TALL_PADDING from the
// pane's edge (lane S2-GRAPH-B; it was MAP_PADDING), and scrolls inside the pane.
import { describe, expect, it } from "vitest";
import { layoutGraph } from "./layout.js";
import { forwardPillOf } from "./loop-layout-checks.js";
import { DRAFT_REVIEW } from "./loop-test-runs.js";
import { edgesPast, fitMap, inView, MAP_TALL_PADDING, MAP_ZOOM_FLOOR, revealBox, sameViewport } from "./map-scale.js";
import { gedge, gnode, graphDoc, ROUTER } from "./map-test-runs.js";
import { edgeText } from "./model.js";

describe("the map's scale", () => {
  it("a graph that fits is centred at its own size (never blown up past 1)", () => {
    const view = fitMap({ x: 0, y: 0, width: 240, height: 300 }, 640, 720);
    expect(view.zoom).toBe(1);
    expect(view.x).toBe(200);
    expect(view.y).toBe(210);
  });

  it("never draws below the floor: 13 px text stays at least 11 px", () => {
    expect(MAP_ZOOM_FLOOR * 13).toBeGreaterThanOrEqual(11);
    const tall = fitMap({ x: 0, y: 0, width: 240, height: 3000 }, 640, 600);
    expect(tall.zoom).toBe(MAP_ZOOM_FLOOR);
    // Too tall for the floor: it starts at its top (the tall padding) and scrolls; it is still centred across.
    expect(tall.y).toBe(MAP_TALL_PADDING);
    // Taller than the room the usual padding leaves, but not than the tall padding's: centred, with no less than it.
    const snug = fitMap({ x: 0, y: 0, width: 240, height: 660 }, 640, 600);
    expect(snug.zoom).toBe(MAP_ZOOM_FLOOR);
    expect(snug.y).toBe(Math.round((600 - 660 * MAP_ZOOM_FLOOR) / 2));
    expect(snug.y).toBeGreaterThanOrEqual(MAP_TALL_PADDING);
    expect(tall.x).toBe(Math.round((640 - 240 * MAP_ZOOM_FLOOR) / 2));
  });

  it("the Router and the Support sample fit a 640 × 600 right column (1280 × 720 with the header) at the floor or above", () => {
    const support = graphDoc(["input", "lookup", "draft", "reply", "final"].map((id) => gnode(id, "tool")),
      [gedge("input", "lookup"), gedge("lookup", "draft"), gedge("draft", "reply"), gedge("reply", "final")]);
    for (const doc of [ROUTER, support]) {
      const layout = layoutGraph(doc);
      const view = fitMap({ x: 0, y: 0, width: layout.width, height: layout.height }, 640, 600);
      expect(view.zoom).toBeGreaterThanOrEqual(MAP_ZOOM_FLOOR);
    }
  });

  it("Draft and review's declared map at 1440 × 900 opens with every step's name and every condition in its pane", () => {
    // The map pane at 1440 × 900 is 691 × 812 (the round-4 verifier's measure, the same in Chromium, WebKit and Firefox).
    const [width, height] = [691, 812];
    const layout = layoutGraph(DRAFT_REVIEW, { heights: new Map(DRAFT_REVIEW.nodes.map((node) => [node.id, 76])) });
    const view = fitMap(layout.extent, width, height);
    expect(view.zoom).toBe(MAP_ZOOM_FLOOR);
    const screenY = (y: number) => y * view.zoom + view.y;
    // A card's first line (status icon, name, kind) is its top 28 px.
    for (const node of layout.nodes) expect(screenY(node.y + 28), `${node.id}'s name is in the pane`).toBeLessThanOrEqual(height);
    for (const edge of DRAFT_REVIEW.edges) {
      const route = layout.forward.get(edge.id);
      if (route?.pill === undefined) continue;
      expect(screenY(forwardPillOf(route.pill, edgeText(edge)!.short).y + 22), `${edge.id}'s pill is in the pane`).toBeLessThanOrEqual(height);
    }
    expect(screenY(layout.routes.get("verdict-write")!.label!.y + 11), "the loop's pill is in the pane").toBeLessThanOrEqual(height);
    expect(view.y, "it starts at its top").toBe(MAP_TALL_PADDING);
  });

  it("brings a node outside the pane into view with the least move, keeping the zoom", () => {
    const view = { x: 0, y: -900, zoom: 0.85 };
    const box = { x: 0, y: 100, width: 240, height: 76 };
    expect(inView(box, view, 640, 600)).toBe(false);
    const moved = revealBox(box, view, 640, 600);
    expect(moved.zoom).toBe(0.85);
    expect(inView(box, moved, 640, 600)).toBe(true);
  });

  it("a move that ends where the map already was is no move; a pinch to the floor or a one-notch pan is", () => {
    const fitted = { x: 200, y: 40, zoom: 1 };
    expect(sameViewport(fitted, { x: 200.2, y: 39.8, zoom: 1 })).toBe(true);
    expect(sameViewport(fitted, { ...fitted, zoom: MAP_ZOOM_FLOOR })).toBe(false);
    expect(sameViewport(fitted, { ...fitted, y: 90 })).toBe(false);
  });

  it("says which pane edges a graph runs past, so the map can show it continues there", () => {
    const wide = { x: 0, y: 0, width: 560, height: 400 };
    expect(edgesPast(wide, fitMap(wide, 390, 700), 390, 700)).toEqual({ left: false, right: true, top: false, bottom: false });
    expect(edgesPast(wide, { x: -100, y: 0, zoom: 1 }, 390, 700)).toEqual({ left: true, right: true, top: false, bottom: false });
    expect(edgesPast(wide, fitMap(wide, 1280, 720), 1280, 720)).toEqual({ left: false, right: false, top: false, bottom: false });
  });
});
