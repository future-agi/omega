// The map is drawn or says why it is not (STUDIO-10X §6.5 "Cannot be drawn", lane S2-GRAPH-B): any error from the
// layout gives "The map couldn't be drawn: <reason>. The conversation still works." and Show the graph as a list, never
// a blank page. Before this lane the layout's error escaped Canvas, nothing caught it, and React unmounted the page.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("./layout.js", async (original) => {
  const actual = await original<typeof import("./layout.js")>();
  return { ...actual, layoutGraph: vi.fn(actual.layoutGraph) };
});

import { Canvas } from "./Canvas.js";
import { layoutGraph } from "./layout.js";
import { ROUTER } from "./map-test-runs.js";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ").trim();
const canvas = () => renderToStaticMarkup(
  <Canvas graph={ROUTER} overlay={{ statuses: undefined, taken: new Set(), selectedNodeId: undefined }} theme="light"
    onSelectNode={() => undefined} onXray={() => undefined} fitRequest={0} />
);

describe("a map whose layout fails", () => {
  it("says the map couldn't be drawn and why, that the conversation still works, and offers the graph as a list", () => {
    vi.mocked(layoutGraph).mockImplementationOnce(() => { throw new Error("Not possible to find intersection inside of the rectangle"); });
    const markup = canvas();
    expect(text(markup)).toContain("The map couldn't be drawn: its layout stopped with an error (Not possible to find intersection inside of the rectangle). The conversation still works.");
    expect(markup).toMatch(/<button type="button"[^>]*data-testid="map-problem-list"[^>]*>Show the graph as a list<\/button>/);
    expect(markup).not.toContain('data-testid="canvas"');
  });

  it("an error that is not an Error still gives the state, in words", () => {
    vi.mocked(layoutGraph).mockImplementationOnce(() => { throw "dagre gave up"; });
    expect(text(canvas())).toContain("The map couldn't be drawn: its layout stopped with an error (dagre gave up). The conversation still works.");
  });
});
