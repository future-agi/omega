// "The map couldn't be drawn" (STUDIO-10X §6.5, lane S2-GRAPH-B): the state's sentence, the graph as a list (every step
// in reading order with its kind and status, a button that selects it, and where it goes next with each condition), and
// the boundary round the map (an error while drawing gives the state; a new graph, run or mode tries again).

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { drawingReason, layoutReason, MapBoundary, MapList, MapProblem, tryLayout } from "./map-problem.js";
import { gedge, gnode, graphDoc, ROUTER } from "./map-test-runs.js";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ").trim();

describe("a map that cannot be drawn", () => {
  it("the layout's own result when it works, and its reason (with an empty layout) when it throws", () => {
    const fine = tryLayout(ROUTER);
    expect(fine.problem).toBeUndefined();
    expect(fine.layout.nodes.map((node) => node.id)).toEqual(ROUTER.nodes.map((node) => node.id));
    // A node with no place in the document's levels: its edge's end is missing, which the layout cannot place.
    const broken = { ...ROUTER, nodes: null } as unknown as typeof ROUTER;
    const failed = tryLayout(broken);
    expect(failed.problem).toMatch(/^its layout stopped with an error \(.+\)$/);
    expect(failed.layout.nodes).toEqual([]);
    expect(layoutReason(new Error("x"))).toBe("its layout stopped with an error (x)");
    expect(drawingReason(new Error(""))).toBe("drawing it stopped with an error (no message)");
  });

  it("says so in one sentence with one button, the list closed until asked for", () => {
    const markup = renderToStaticMarkup(<MapProblem graph={ROUTER} statuses={undefined} reason={layoutReason(new Error("boom"))} onSelectNode={() => undefined} />);
    expect(text(markup)).toBe("The map couldn't be drawn: its layout stopped with an error (boom). The conversation still works. Show the graph as a list");
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("map-list-step");
  });

  it("the list: every step in reading order with its kind and status, and where each goes next with its condition", () => {
    const statuses = { input: "done", route: "done", fast: "done", slow: "not-run", final: "failed" } as const;
    const markup = renderToStaticMarkup(<MapList graph={ROUTER} statuses={statuses} onSelectNode={() => undefined} />);
    const steps = [...markup.matchAll(/data-node-id="([^"]+)"/g)].map((match) => match[1]);
    expect(steps).toEqual(["input", "route", "fast", "slow", "final"]);
    expect(text(markup)).toContain("Fast lane Decision Done → Final");
    expect(text(markup)).toContain("Route Agent Done → Fast lane (route = fast) · Slow lane (route = slow)");
    expect(text(markup)).toContain("Final Output Failed");
    expect(markup.match(/<button type="button"/g)).toHaveLength(5);
  });

  it("a nested step says the step it is inside; a loop's condition keeps its ceiling", () => {
    const doc = graphDoc([gnode("in", "input"), gnode("team", "workflow", { label: "Research team" }), gnode("team:a", "agent", { parentId: "team", depth: 1, label: "Writer" }),
      gnode("out", "output")], [gedge("in", "team"), gedge("team", "out"), gedge("team", "in", { label: "needs work", loop: { until: { path: "output.ok", equals: true }, maxPasses: 3 } })]);
    const shown = text(renderToStaticMarkup(<MapList graph={doc} statuses={undefined} onSelectNode={() => undefined} />));
    expect(shown).toContain("Writer Agent inside Research team");
    expect(shown).toContain("→ Out · In (needs work · max 3)");
  });

  it("the boundary shows the state for an error while drawing, and tries again for a new graph, run or mode", () => {
    expect(MapBoundary.getDerivedStateFromError(new Error("bad edge"))).toEqual({ reason: "drawing it stopped with an error (bad edge)" });
    const failed = { key: "g1", reason: "drawing it stopped with an error (bad edge)" };
    expect(MapBoundary.getDerivedStateFromProps({ resetKey: "g1", fallback: () => null, children: null }, failed)).toBeNull();
    expect(MapBoundary.getDerivedStateFromProps({ resetKey: "g2", fallback: () => null, children: null }, failed)).toEqual({ key: "g2", reason: undefined });
    const boundary = new MapBoundary({ resetKey: "g1", fallback: (reason) => <p>{reason}</p>, children: <span>map</span> });
    expect(renderToStaticMarkup(<>{boundary.render()}</>)).toBe("<span>map</span>");
    boundary.state = failed;
    expect(renderToStaticMarkup(<>{boundary.render()}</>)).toBe("<p>drawing it stopped with an error (bad edge)</p>");
  });
});
