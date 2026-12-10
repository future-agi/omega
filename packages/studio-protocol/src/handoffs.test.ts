// Delegations: they validate field by field, and the fold puts each on the route between the nodes its workflow edge
// joins, once per task id; one on an undeclared agent edge is off-route, one from the input is neither. Hand-written.
import { describe, expect, it } from "vitest";
import {
  foldStudioHandoffs, parseStudioHandoffDelegation, STUDIO_HANDOFFS_PROTOCOL, studioHandoffDelegationOfFrame,
  type StudioHandoffDelegation, type StudioHandoffGraph, type StudioHandoffRoute
} from "./index.js";

const route = (from: string, to: string, requireApproval: boolean, edgeIds: string[] = []): StudioHandoffRoute => ({
  id: `${from}->${to}`, fromNodeId: from, toNodeId: to, fromAgentId: from, toAgentId: to, declaredIn: ["handoffs"], requireApproval,
  policy: null, edgeIds
});
const agent = (id: string) => ({ agentId: id, name: id, model: "m", description: null, instructions: "", nodeIds: [id], tools: null, handoffs: [] });
const GRAPH: StudioHandoffGraph = {
  protocol: STUDIO_HANDOFFS_PROTOCOL, entryId: "handoffs",
  routes: [route("a", "b", false, ["a-b"]), route("c", "a", true)],
  agents: [agent("a"), agent("b"), agent("c")], elsewhere: [],
  edges: [{ id: "in-a", sourceNodeId: "input", targetNodeId: "a" }, { id: "a-b", sourceNodeId: "a", targetNodeId: "b" },
    { id: "b-c", sourceNodeId: "b", targetNodeId: "c" }]
};
const delegation = (taskId: string, edgeId: string | null): StudioHandoffDelegation => ({
  protocol: STUDIO_HANDOFFS_PROTOCOL, kind: "delegated", taskId, workflowRunId: "wf-1", edgeId, targetNodeId: null,
  from: { kind: "agent", agentId: "a", name: "A" }, to: { kind: "agent", agentId: "b", name: "B" }, objective: "Do it",
  approvalRequirements: [], timestamp: "2026-10-14T00:00:00.000Z"
});

describe("handoff delegations (hand-written, deterministic)", () => {
  it("validate field by field, and only a studio.handoff event frame carries one", () => {
    const one = delegation("task-1", "a-b");
    expect(parseStudioHandoffDelegation(JSON.parse(JSON.stringify(one)))).toEqual(one);
    expect(studioHandoffDelegationOfFrame({ mode: "events", data: { kind: "studio.handoff", metadata: one } })).toEqual(one);
    expect(studioHandoffDelegationOfFrame({ mode: "events", data: { kind: "studio.custom", metadata: one } })).toBeUndefined();
    expect(studioHandoffDelegationOfFrame({ mode: "custom", data: { kind: "studio.handoff", metadata: one } })).toBeUndefined();
    expect(parseStudioHandoffDelegation({ ...one, taskId: "" })).toBeUndefined();
    expect(parseStudioHandoffDelegation({ ...one, from: { kind: "agent" } })).toBeUndefined();
    expect(parseStudioHandoffDelegation({ ...one, approvalRequirements: [1] })).toBeUndefined();
  });

  it("fold each delegation onto its route once; an undeclared agent edge is off-route, the input's is other", () => {
    const fold = foldStudioHandoffs(GRAPH, [
      delegation("task-0", "in-a"), delegation("task-1", "a-b"), delegation("task-1", "a-b"), delegation("task-2", "b-c"), delegation("task-3", null)
    ]);
    expect(fold.routes.map((item) => [item.route.id, item.delegations.map((one) => one.taskId)])).toEqual([["a->b", ["task-1"]], ["c->a", []]]);
    expect(fold.offRoute.map((one) => one.taskId)).toEqual(["task-2"]);
    expect(fold.other).toBe(2);
  });
});
