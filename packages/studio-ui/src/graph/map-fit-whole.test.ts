// Fit shows every node with a margin at every width: a graph wider than the pane at the readable floor is drawn smaller
// by Fit (down to the map's own minimum) instead of running past an edge.

import { describe, expect, it } from "vitest";
import { edgesPast, fitWholeMap, MAP_PADDING, MAP_ZOOM_MIN } from "./map-scale.js";

const WIDE = { x: 0, y: 0, width: 760, height: 520 };

describe("Fit shows the whole map", () => {
  it("at 390 px every edge of a wide graph is inside the pane, with the padding kept", () => {
    const view = fitWholeMap(WIDE, 390, 700);
    expect(edgesPast(WIDE, view, 390, 700)).toEqual({ left: false, right: false, top: false, bottom: false });
    expect(view.x + WIDE.x * view.zoom).toBeGreaterThanOrEqual(MAP_PADDING - 1);
    expect(view.x + (WIDE.x + WIDE.width) * view.zoom).toBeLessThanOrEqual(390 - MAP_PADDING + 1);
    expect(view.zoom).toBeGreaterThanOrEqual(MAP_ZOOM_MIN);
  });

  it("a graph that fits at the floor is placed as before, and one too big for the minimum is not drawn below it", () => {
    expect(fitWholeMap({ x: 0, y: 0, width: 240, height: 300 }, 640, 720).zoom).toBe(1);
    expect(fitWholeMap({ x: 0, y: 0, width: 6000, height: 300 }, 390, 700).zoom).toBe(MAP_ZOOM_MIN);
  });
});
