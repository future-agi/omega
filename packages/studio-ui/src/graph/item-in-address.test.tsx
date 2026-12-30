// Which run of a repeated step is shown is part of the address: it is there after a reload and in a link that is sent, and the
// trail says it at every depth below that step.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type GraphRoute, parseRoute, routeHash } from "../router/routes.js";
import { runFromView } from "../run/run-model.js";
import { markupText } from "../testing/markup-text.js";
import { GraphBreadcrumbs } from "./GraphBreadcrumbs.js";
import { gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { readSubgraph } from "./subgraph-status.js";
import { subgraphView } from "./subgraph-view.js";

const nested = (workflowId: string, mode: "map" | "workflow") => ({
  subgraph: {
    workflowId,
    name: workflowId,
    mode,
    expanded: true,
    nodeCount: 1,
    edgeCount: 0,
    totalNodeCount: 1,
    entryNodeIds: [],
    outputNodeId: null,
  },
});
const graph = graphDoc(
  [
    gnode("parcels, all", "map", { ...nested("parcel", "map"), label: "Each parcel" }),
    gnode("label", "workflow", {
      ...nested("label", "workflow"),
      label: "Label",
      localId: "label",
      parentId: "parcels, all",
      depth: 1,
    }),
    gnode("print", "tool", { localId: "print", parentId: "label", depth: 2 }),
  ],
  [],
);
const parcel = (index: number, status: "succeeded" | "failed") => ({
  index,
  workflowId: "parcel",
  runId: `parcel-${index}`,
  traceId: "t",
  status,
  steps:
    status === "failed"
      ? []
      : [
          step("label", "workflow", 0, null, {
            childRuns: [
              {
                index: 0,
                workflowId: "label",
                runId: `label-${index}`,
                traceId: "t",
                status: "succeeded",
                steps: [step("print", "tool", 0, { label: `P-2${index + 1}` })],
              },
            ],
          }),
        ],
});
const run = runFromView(
  runView(
    "failed",
    [
      step("parcels, all", "map", 0, null, {
        status: "failed",
        childRuns: [parcel(0, "succeeded"), parcel(1, "succeeded"), parcel(2, "failed")],
      } as never),
    ],
    [],
  ),
);
const route: GraphRoute = {
  kind: "entry",
  entryId: "post",
  runId: "run",
  xray: 2,
  nodeId: "print",
  focusId: "label",
  items: { "parcels, all": 1 },
};

describe("an item of a repeated step", () => {
  it("is in the address and read from it again", () => {
    const hash = routeHash(route);
    expect(new URLSearchParams(hash.split("?")[1]).get("item")).toBe("parcels%2C%20all,2");
    expect(parseRoute(hash)).toMatchObject({ items: { "parcels, all": 1 }, focusId: "label" });
    expect(routeHash({ ...route, items: {} })).not.toContain("item=");
    expect(routeHash({ ...route, items: undefined })).not.toContain("item=");
  });

  it("is not taken from an address that says something else", () => {
    for (const item of ["", "a", "a,0", "a,-1", "a,1.5", "a,1,b", ",2", "%E0%A4%A,2", "a,900000"])
      expect(
        parseRoute(`#/e/post?focus=label&item=${encodeURIComponent(item)}`),
        item,
      ).not.toHaveProperty("items");
  });

  it("is the run that the steps below it are read from, and the last one without it", () => {
    const status = (items: Readonly<Record<string, number>> | undefined) =>
      readSubgraph(run, graph, "label", items).status.statuses?.print;
    expect(status({ "parcels, all": 1 })).toBe("done");
    // The last parcel failed before it was labelled.
    expect(status(undefined)).toBeUndefined();
  });

  it("is said in the trail above the graph shown, and kept by its links but not by the whole graph's", () => {
    const { places } = readSubgraph(run, graph, "label", route.items);
    const html = renderToStaticMarkup(
      <GraphBreadcrumbs
        crumbs={subgraphView(graph, "label").crumbs}
        route={route}
        places={places}
      />,
    );
    expect(markupText(html)).toBe("Whole graph→ Each parcel, item 2 of 3→ Label");
    const links = [...html.matchAll(/href="([^"]+)"/gu)].map((link) =>
      parseRoute(link[1]!.replaceAll("&amp;", "&")),
    );
    expect(links[0]).not.toHaveProperty("items");
    expect(links[1]).toMatchObject({ focusId: "parcels, all", items: { "parcels, all": 1 } });
  });
});
