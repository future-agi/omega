// The Handoffs overlay's pure parts and its route card: a route leaves and enters its nodes at their borders, bows to
// its own right (so a route and its reverse never overlap), and the card says the policy and this run's delegations.
// The team About section summarises the instructions. Hand-written values (deterministic).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_HANDOFFS_PROTOCOL, type StudioHandoffGraph, type StudioHandoffRoute } from "@omega/studio-protocol/client";
import { instructionsSummary, INSTRUCTIONS_SUMMARY_MAX } from "../team/TeamAgentAbout.js";
import { HandoffCard } from "./HandoffCard.js";
import { borderPoint, ROUTE_MIN_BOW, routePath } from "./route-geometry.js";

const top = { x: 0, y: 0, width: 200, height: 60 };
const bottom = { x: 0, y: 300, width: 200, height: 60 };

const route: StudioHandoffRoute = {
  id: "a->b", fromNodeId: "a", toNodeId: "b", fromAgentId: "researcher", toAgentId: "writer", declaredIn: ["handoffs", "handoffPolicies"],
  requireApproval: true, policy: { purpose: "Hand the notes to the writer", trustLevel: "trusted", trustDomain: null, escalationAgentId: null,
    expectedEvidence: ["notes"] }, edgeIds: ["a-b"]
};
const graph: StudioHandoffGraph = {
  protocol: STUDIO_HANDOFFS_PROTOCOL, entryId: "handoffs", routes: [route], elsewhere: [], edges: [],
  agents: [
    { agentId: "researcher", name: "Researcher", model: "m", description: null, instructions: "", nodeIds: ["a"], tools: null, handoffs: ["writer"] },
    { agentId: "writer", name: "Writer", model: "m", description: null, instructions: "", nodeIds: ["b"], tools: [], handoffs: [] }
  ]
};

describe("the Handoffs overlay (hand-written, deterministic)", () => {
  it("draws a route from border to border, bowed to its right, so its reverse bows the other way", () => {
    const down = routePath(top, bottom);
    const up = routePath(bottom, top);
    expect(down.start.y).toBeGreaterThanOrEqual(60 - 1e-9);
    expect(down.end.y).toBeLessThanOrEqual(300 + 1e-9);
    // Going down, the right-hand side is -x; going up it is +x.
    expect(down.middle.x).toBeLessThan(100 - ROUTE_MIN_BOW / 4);
    expect(up.middle.x).toBeGreaterThan(100 + ROUTE_MIN_BOW / 4);
    expect(borderPoint(top, { x: 100, y: 30 })).toEqual({ x: 100, y: 30 });
    expect(borderPoint(top, { x: 400, y: 30 })).toEqual({ x: 200, y: 30 });
  });

  it("the card says the approval it needs, the policy, and this run's delegations", () => {
    const delegation = {
      protocol: STUDIO_HANDOFFS_PROTOCOL, kind: "delegated", taskId: "task-1", workflowRunId: "w", edgeId: "a-b", targetNodeId: "b",
      from: { kind: "agent", agentId: "researcher", name: "Researcher" }, to: { kind: "agent", agentId: "writer", name: "Writer" },
      objective: "Execute workflow node 'b'.", approvalRequirements: ["handoff_route_approval"], timestamp: "2026-10-14T10:00:00.000Z"
    } as const;
    const html = renderToStaticMarkup(<HandoffCard fold={{ route, delegations: [delegation] }} graph={graph} runId="run-1" close={() => undefined} />);
    expect(html).toContain("Researcher → Writer");
    expect(html).toContain("Needed: a run waits for an approval before the target starts");
    expect(html).toContain("Hand the notes to the writer");
    expect(html).toContain('data-testid="handoff-delegation"');
    expect(html).not.toContain("handoff:");
    const none = renderToStaticMarkup(<HandoffCard fold={{ route, delegations: [] }} graph={graph} runId="run-1" close={() => undefined} />);
    expect(none).toContain("No delegation along this route in this run.");
  });

  it("summarises an agent's instructions as their first sentence, whole when short", () => {
    expect(instructionsSummary("Sort the request and pass it on. Hand it to the researcher when facts are needed."))
      .toBe("Sort the request and pass it on.");
    expect(instructionsSummary("  One line\nwithout a stop  ")).toBe("One line without a stop");
    const long = `${"word ".repeat(80)}end.`;
    expect(instructionsSummary(long).length).toBeLessThanOrEqual(INSTRUCTIONS_SUMMARY_MAX + 1);
    expect(instructionsSummary(long).endsWith("…")).toBe(true);
  });
});
