// Pause ring geometry and top-edge clearance: pins the rest ring, set ring, pause glyph bars, desktop and phone offsets,
// and confirms the top card's set ring stays unclipped inside the map pane at the readable scale floor.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fitMap, MAP_TALL_PADDING, MAP_ZOOM_FLOOR } from "../graph/map-scale.js";

const css = readFileSync(new URL("./breakpoints.css", import.meta.url), "utf8");
const phoneMatch = /@media\s*\(max-width:\s*599px\)\s*\{([\s\S]*?)\n\}/.exec(css);
const phoneBlock = phoneMatch?.[1] ?? "";
const desktopCss = phoneMatch === null ? css : css.slice(0, phoneMatch.index) + css.slice(phoneMatch.index + phoneMatch[0].length);

function blockOf(source: string, selector: string): string {
  const index = source.indexOf(`${selector} {`);
  if (index < 0) return "";
  return source.slice(index, source.indexOf("}", index) + 1);
}

function px(block: string, property: string): number {
  const match = new RegExp(`(?:^|[;{\\s])${property}:\\s*(-?\\d+(?:\\.\\d+)?)px`).exec(block);
  return match === null ? Number.NaN : Number(match[1]);
}

describe("pause ring geometry and clearance", () => {
  it("pins the 16 px rest ring, 20 px set ring and 6 x 8 px pause bars", () => {
    const rest = blockOf(desktopCss, ".bp-dot::before");
    expect(px(rest, "width")).toBe(16);
    expect(px(rest, "height")).toBe(16);
    expect(rest).toContain("margin: -8px 0 0 -8px");

    const set = blockOf(desktopCss, '.bp-dot[data-on="true"]::before');
    expect(px(set, "width")).toBe(20);
    expect(px(set, "height")).toBe(20);
    expect(set).toContain("margin: -10px 0 0 -10px");

    const glyph = blockOf(desktopCss, '.bp-dot[data-on="true"]::after');
    expect(px(glyph, "width")).toBe(6);
    expect(px(glyph, "height")).toBe(8);
    expect(glyph).toContain("margin: -4px 0 0 -3px");
  });

  it("pins the desktop (-18 px) and phone (-28 px) before/after offsets and hit box sizes", () => {
    const desktopHit = blockOf(desktopCss, ".bp-dot, .bp-spot");
    expect(px(desktopHit, "width")).toBe(30);
    expect(px(desktopHit, "height")).toBe(30);
    expect(px(blockOf(desktopCss, ".bp-before"), "top")).toBe(-18);
    expect(px(blockOf(desktopCss, ".bp-after"), "bottom")).toBe(-18);

    const phoneHit = blockOf(phoneBlock, ".bp-dot, .bp-spot");
    expect(px(phoneHit, "width")).toBe(52);
    expect(px(phoneHit, "height")).toBe(52);
    expect(px(blockOf(phoneBlock, ".bp-before"), "top")).toBe(-28);
    expect(px(blockOf(phoneBlock, ".bp-after"), "bottom")).toBe(-28);
  });

  it("keeps the top card's 20 px set ring unclipped inside tall maps at the 0.85 zoom floor", () => {
    expect(MAP_TALL_PADDING).toBe(12);
    const view = fitMap({ x: 0, y: 0, width: 240, height: 3000 }, 640, 600);
    expect(view.zoom).toBe(MAP_ZOOM_FLOOR);
    expect(view.y).toBe(MAP_TALL_PADDING);

    const setDiameter = px(blockOf(desktopCss, '.bp-dot[data-on="true"]::before'), "height");
    const desktopTop = px(blockOf(desktopCss, ".bp-before"), "top") + (px(blockOf(desktopCss, ".bp-dot, .bp-spot"), "height") - setDiameter) / 2;
    const phoneTop = px(blockOf(phoneBlock, ".bp-before"), "top") + (px(blockOf(phoneBlock, ".bp-dot, .bp-spot"), "height") - setDiameter) / 2;

    expect(view.y + desktopTop * view.zoom).toBeGreaterThanOrEqual(0);
    expect(view.y + phoneTop * view.zoom).toBeGreaterThanOrEqual(0);
  });
});
