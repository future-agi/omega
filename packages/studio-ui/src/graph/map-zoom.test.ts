// The map's zoom: one step of the buttons and keys is 1.15x, one ctrl+wheel notch is the same step (not the flow's own
// ~2x), a zoom holds the point under the pointer still, and the limits hold.

import { describe, expect, it } from "vitest";
import { MAP_ZOOM_MAX, MAP_ZOOM_MIN, MAP_ZOOM_STEP, stepZoom, wheelFactor, zoomAbout } from "./map-scale.js";

describe("the map's zoom step", () => {
  it("is about 1.15x, between 1.1 and 1.2", () => {
    expect(MAP_ZOOM_STEP).toBeGreaterThanOrEqual(1.1);
    expect(MAP_ZOOM_STEP).toBeLessThanOrEqual(1.2);
    expect(stepZoom(1, 1)).toBeCloseTo(MAP_ZOOM_STEP, 5);
    expect(stepZoom(1, -1)).toBeCloseTo(1 / MAP_ZOOM_STEP, 5);
    expect(stepZoom(stepZoom(1, 1), -1)).toBeCloseTo(1, 5);
  });
  it("stops at the limits", () => {
    expect(stepZoom(MAP_ZOOM_MAX, 1)).toBe(MAP_ZOOM_MAX);
    expect(stepZoom(MAP_ZOOM_MIN, -1)).toBe(MAP_ZOOM_MIN);
  });
  it("one wheel notch is one step, in pixels or lines, and a spin is capped at two", () => {
    expect(wheelFactor(-100, 0)).toBeCloseTo(MAP_ZOOM_STEP, 5);
    expect(wheelFactor(100, 0)).toBeCloseTo(1 / MAP_ZOOM_STEP, 5);
    expect(wheelFactor(-3, 1)).toBeGreaterThan(1.1);
    expect(wheelFactor(-3, 1)).toBeLessThan(1.2);
    expect(wheelFactor(-100000, 0)).toBeCloseTo(MAP_ZOOM_STEP ** 2, 5);
    expect(wheelFactor(-4, 0)).toBeGreaterThan(1);
    expect(wheelFactor(-4, 0)).toBeLessThan(1.02);
  });
  it("holds the point under the pointer still", () => {
    const before = { x: 40, y: -20, zoom: 1 };
    const after = zoomAbout(before, 1.15, 300, 200);
    expect((300 - after.x) / after.zoom).toBeCloseTo((300 - before.x) / before.zoom, 5);
    expect((200 - after.y) / after.zoom).toBeCloseTo((200 - before.y) / before.zoom, 5);
    expect(zoomAbout(before, 99, 0, 0).zoom).toBe(MAP_ZOOM_MAX);
    expect(zoomAbout(before, 0.01, 0, 0).zoom).toBe(MAP_ZOOM_MIN);
  });
});
