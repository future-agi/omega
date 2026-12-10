// The Support agent's Graph view in plain words: no "Root" over a map with nowhere to go back to, a saved point named by
// the step's map label ("After Output", not the id "After Final") and not by the engine's field ("nodes: 3 fields"), a
// finished run's strip that says it finished, "Stop at a step" for the pause points, and no "Nested graph state".
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { GraphBreadcrumbs } from "../graph/GraphBreadcrumbs.js";
import { subgraphView } from "../graph/subgraph-view.js";
import { NowAtStrip } from "../app/now-at.js";
import { StepThrough } from "../breakpoints/StepThrough.js";
import { checkpointWords, savedPointTitle } from "../threads/history-words.js";
import type { GraphRoute } from "../router/routes.js";

const support = { nodes: [
  { id: "input", kind: "input", label: "Input", parentId: null, depth: 0, subgraph: null },
  { id: "agent", kind: "agent", label: "Support", parentId: null, depth: 0, subgraph: null },
  { id: "final", kind: "output", label: "Output", parentId: null, depth: 0, subgraph: null }
], edges: [] } as unknown as StudioGraphDocument;
const label = (id: string) => (support.nodes.find((node) => node.id === id) as { label?: string } | undefined)?.label ?? id;

describe("plain words for the Support agent's Graph", () => {
  it("shows no Root line over the whole graph", () => {
    const route = { kind: "entry", entryId: "support", focusId: undefined, xray: 0 } as unknown as GraphRoute;
    expect(renderToStaticMarkup(<GraphBreadcrumbs crumbs={subgraphView(support, undefined).crumbs} route={route} />)).not.toContain("Root");
  });

  it("names a saved point by the step's label, and the steps' outputs in words", () => {
    const where = { superstep: 2, phase: "after_superstep", completedNodeIds: ["final"] };
    const title = savedPointTitle({ where, state: { nodes: { input: 1, agent: 2, final: 3 } }, previous: undefined, name: label });
    expect(title).toBe("After Output · 3 steps' outputs");
    expect(checkpointWords(where, label)).toBe("after Output");
  });

  it("says a finished run finished, not that it is now at its last step", () => {
    const strip = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "final", name: "Output", status: "done" }} run={{ status: "succeeded", view: undefined }} open={() => undefined} />);
    expect(strip).not.toContain("Now at");
    expect(strip).toContain("Finished at");
  });

  it("calls pause points by what they do", () => {
    const markup = renderToStaticMarkup(<StepThrough pauseAfterEveryStep={() => undefined} clearAll={() => undefined} />);
    expect(markup).not.toContain("Pause points");
    expect(markup).toContain("Stop at a step");
  });

  it("offers no Nested graph state in the history", () => {
    const source = readFileSync(new URL("../threads/ThreadHistoryDrawer.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("Nested graph state");
  });
});
