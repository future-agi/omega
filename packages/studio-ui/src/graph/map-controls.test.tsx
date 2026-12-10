// The map draws its zoom controls with the map itself, from the first paint: zoom in, zoom out, Fit and the overview, before
// anything was panned or zoomed (Fit used to appear only after a move).

import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
// The flow itself needs a browser; the controls are its children, drawn inside the canvas's own provider.
vi.mock("@xyflow/react", async (original) => ({
  ...(await original<typeof import("@xyflow/react")>()), ReactFlow: ({ children }: { children?: ReactNode }) => <div>{children}</div>
}));

vi.mock("../handoffs/HandoffsLayer.js", () => ({ HandoffsLayer: () => null }));

import { Canvas } from "./Canvas.js";
import { ROUTER } from "./map-test-runs.js";

describe("the map's controls at the first paint", () => {
  const markup = renderToStaticMarkup(
    <Canvas graph={ROUTER} overlay={{ statuses: undefined, taken: new Set(), selectedNodeId: undefined }} theme="light"
      onSelectNode={() => undefined} onXray={() => undefined} fitRequest={0} />
  );
  it("has zoom in, zoom out, Fit and the overview, each named", () => {
    for (const id of ["map-zoom-in", "map-zoom-out", "map-fit", "map-minimap-toggle"]) expect(markup, id).toContain(`data-testid="${id}"`);
    expect(markup).toContain('aria-label="Zoom in"');
    expect(markup).toContain('aria-label="Zoom out"');
    expect(markup).toContain('data-moved="false"');
  });
  it("draws no overview until it is asked for, and no control is disabled", () => {
    expect(markup).not.toContain("react-flow__minimap");
    expect(markup).not.toMatch(/<button[^>]*map-control[^>]*disabled/);
  });
});

describe("the map's keys work while the map has focus", () => {
  const markup = renderToStaticMarkup(
    <Canvas graph={ROUTER} overlay={{ statuses: undefined, taken: new Set(), selectedNodeId: undefined }} theme="light"
      onSelectNode={() => undefined} onXray={() => undefined} fitRequest={0} />
  );
  it("the map can be focused by a click, and the controls' tooltips say the keys work there", () => {
    expect(markup).toMatch(/data-testid="canvas"[^>]*tabindex="-1"|tabindex="-1"[^>]*data-testid="canvas"/);
    expect(markup).toMatch(/data-testid="map-fit"[^>]*title="[^"]*click the map/i);
    expect(markup).toMatch(/title="Zoom in \(\+[^"]*click the map/i);
  });
});
