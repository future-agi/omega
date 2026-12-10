// On a phone the map opens at the readable floor (card text 11 px or more, every target 44 px or more), with its start
// in view across: a graph wider than the pane at the floor is cut evenly on both sides, not only on the right, and its
// last card ends above the zoom row along the pane's bottom.
import { describe, expect, it } from "vitest";
import { layoutGraph } from "./layout.js";
import { fitPane, MAP_CONTROLS_INSET, MAP_ZOOM_FLOOR } from "./map-scale.js";
import { ROUTER } from "./map-test-runs.js";

describe("the map's first fit on a phone", () => {
  const { extent } = layoutGraph(ROUTER);
  const width = 390;
  const height = 600;
  const view = fitPane(extent, width, height, false, true);
  const left = extent.x * view.zoom + view.x;
  const right = left + extent.width * view.zoom;

  it("never goes below the readable floor", () => {
    expect(view.zoom >= MAP_ZOOM_FLOOR, "the phone fit keeps the floor").toBe(true);
  });

  it("cuts a graph wider than the pane evenly on both sides, so its start in the middle is in view", () => {
    expect(right - left > width, "the router is wider than a phone at the floor").toBe(true);
    expect(Math.abs(-left - (right - width)) <= 1, "as much is past the left edge as past the right").toBe(true);
  });

  it("ends the last card above the zoom row", () => {
    const bottom = (extent.y + extent.height) * view.zoom + view.y;
    expect(bottom <= height - MAP_CONTROLS_INSET, "the last card ends above the zoom row").toBe(true);
  });
});
