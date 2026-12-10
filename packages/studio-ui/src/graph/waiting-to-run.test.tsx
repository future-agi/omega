import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import { runFromView } from "../run/run-model.js";
import { flowNodes, type StudioFlowNode } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";
import { StudioNodeCard } from "./NodeCard.js";

const graph = graphDoc([gnode("input", "input"), gnode("route", "agent"), gnode("final", "output")], [gedge("input", "route"), gedge("route", "final")]);
const steps = [step("input", "input", 0, "hi")];
const cps = [checkpoint(0, ["input"], ["input-route"], ["route"])];
const nodes = (status: "paused" | "succeeded") => {
  const view = status === "paused" ? runView("paused", steps, cps, { pause: { nextNodeIds: ["route"], before: ["route"], after: [] } } as never) : runView("succeeded", steps, cps);
  return flowNodes(graph, layoutGraph(graph), mapOverlay({ run: runFromView(view), graph, selection: { step: undefined, nodeId: undefined } }), () => undefined);
};
const props = (node: StudioFlowNode): NodeProps<StudioFlowNode> => ({
  id: node.id, data: node.data, type: "studio", selected: false, dragging: false, draggable: false, selectable: true, deletable: false,
  isConnectable: false, zIndex: 0, positionAbsoluteX: 0, positionAbsoluteY: 0
});
const markup = (node: StudioFlowNode) => renderToStaticMarkup(<ReactFlowProvider>{StudioNodeCard(props(node))}</ReactFlowProvider>);

describe("a node not yet run in a paused run", () => {
  it("reads Waiting to run on its card, not Not run", () => {
    const final = nodes("paused").find((node) => node.id === "final")!;
    expect(markup(final)).toContain("Waiting to run");
    expect(markup(final)).not.toContain(">Not run<");
  });
  it("reads Waiting to run in its timing line", () => {
    expect(nodes("paused").find((node) => node.id === "final")!.data.timing).toBe("Waiting to run · 0 runs");
  });
  it("keeps Not run in a run that ended", () => {
    expect(markup(nodes("succeeded").find((node) => node.id === "final")!)).toContain(">Not run<");
  });
});
