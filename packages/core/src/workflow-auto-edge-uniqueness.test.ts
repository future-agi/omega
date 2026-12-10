import { describe, expect, it } from "vitest";
import {
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "./framework.js";

const collisionIds = ["start", "load", "customer-data", "load-customer", "data", "done"];

function collisionSteps() {
  return [
    inputStep("start"),
    decisionStep("load"),
    decisionStep("customer-data"),
    decisionStep("load-customer"),
    decisionStep("data"),
    outputStep("done")
  ];
}

describe("automatic workflow edge IDs", () => {
  it.each([
    { name: "hyphenated source/target boundaries", middle: ["load", "customer-data", "load-customer", "data"] },
    { name: "three distinct pairs with one default ID", middle: ["a", "b-c-d", "a-b", "c-d", "a-b-c", "d"] },
    { name: "distinct node IDs with identical slugs", middle: ["load", "customer-data", "Load", "Customer_Data"] }
  ])("runs every step in order for $name", async ({ middle }) => {
    const steps = [inputStep("start"), ...middle.map((id) => decisionStep(id)), outputStep("done")];
    const nodeIds = ["start", ...middle, "done"];
    const flow = defineWorkflow({ name: "Sequential processing", steps });
    const edgeIds = flow.workflow.edges.map((edge) => edge.id);

    expect(flow.workflow.nodes.map((node) => node.id)).toEqual(nodeIds);
    expect(flow.workflow.edges.map((edge) => [edge.source, edge.target])).toEqual(
      nodeIds.slice(0, -1).map((id, index) => [id, nodeIds[index + 1]])
    );
    expect(edgeIds).toHaveLength(nodeIds.length - 1);
    expect(new Set(edgeIds).size).toBe(edgeIds.length);
    expect(edgeIds.every((id) => id.trim().length > 0)).toBe(true);
    expect(defineWorkflow({ name: "Sequential processing", steps }).workflow.edges).toEqual(flow.workflow.edges);

    const input = { marker: "chain-input" };
    const result = await createOmega().runWorkflow(flow, input);

    expect(result.status).toBe("succeeded");
    expect(result.steps.map((step) => step.nodeId)).toEqual(nodeIds);
    expect(result.steps.map((step) => step.input)).toEqual(nodeIds.map(() => input));
    expect(result.steps.map((step) => step.output)).toEqual(nodeIds.map(() => input));
    expect(result.output).toEqual(input);
    expect(result.checkpoints.at(-1)?.completedNodeIds).toEqual(nodeIds);
  });

  it("also disambiguates edges when input and output steps are inserted automatically", async () => {
    const flow = defineWorkflow({
      name: "Implicit boundaries",
      steps: [decisionStep("load"), decisionStep("customer-data"), decisionStep("load-customer"), decisionStep("data")]
    });
    const edgeIds = flow.workflow.edges.map((edge) => edge.id);
    expect(edgeIds).toHaveLength(5);
    expect(new Set(edgeIds).size).toBe(5);

    const result = await createOmega().runWorkflow(flow, "implicit-chain-input");
    expect(result.status).toBe("succeeded");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["input", "load", "customer-data", "load-customer", "data", "final"]);
    expect(result.output).toBe("implicit-chain-input");
  });

  it("preserves the existing edge IDs of a non-colliding automatic chain", async () => {
    const flow = defineWorkflow({
      name: "Ordinary chain",
      steps: [inputStep("start"), decisionStep("load"), outputStep("done")]
    });
    expect(flow.workflow.edges).toEqual([
      { id: "start-load", source: "start", target: "load" },
      { id: "load-done", source: "load", target: "done" }
    ]);

    const result = await createOmega().runWorkflow(flow, "ordinary-chain-input");
    expect(result.status).toBe("succeeded");
    expect(result.steps.map((step) => step.nodeId)).toEqual(["start", "load", "done"]);
    expect(result.output).toBe("ordinary-chain-input");
  });

  it("preserves caller-supplied unique edge IDs and metadata for colliding node pairs", async () => {
    const edges = collisionIds.slice(0, -1).map((id, index) => workflowEdge(id, collisionIds[index + 1]!, {
      id: `explicit-${index}`,
      label: `Connection ${index}`
    }));
    const flow = defineWorkflow({ name: "Explicit chain", steps: collisionSteps(), edges });
    expect(flow.workflow.edges).toEqual(edges);

    const result = await createOmega().runWorkflow(flow, "explicit-chain-input");
    expect(result.status).toBe("succeeded");
    expect(result.steps.map((step) => step.nodeId)).toEqual(collisionIds);
    expect(result.output).toBe("explicit-chain-input");
  });

  it("still rejects duplicate IDs explicitly supplied by the caller", () => {
    expect(() => defineWorkflow({
      name: "Duplicate explicit IDs",
      steps: [inputStep("start"), decisionStep("load"), outputStep("done")],
      edges: [
        workflowEdge("start", "load", { id: "duplicate" }),
        workflowEdge("load", "done", { id: "duplicate" })
      ]
    })).toThrow('Duplicate edge ID "duplicate".');
  });

  it("keeps workflowEdge defaults and duplicate validation unchanged for explicit edges", () => {
    const edges = collisionIds.slice(0, -1).map((id, index) => workflowEdge(id, collisionIds[index + 1]!));
    expect(edges[1]?.id).toBe("load-customer-data");
    expect(edges[3]?.id).toBe("load-customer-data");
    expect(() => defineWorkflow({ name: "Explicit colliding defaults", steps: collisionSteps(), edges }))
      .toThrow('Duplicate edge ID "load-customer-data".');
  });

  it("still rejects duplicate node IDs in automatic chains", () => {
    expect(() => defineWorkflow({
      name: "Duplicate nodes",
      steps: [inputStep("start"), decisionStep("load"), decisionStep("load"), outputStep("done")]
    })).toThrow('Duplicate node ID "load".');
  });
});
