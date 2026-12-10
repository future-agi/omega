import { describe, expect, it } from "vitest";
import type { AgentSpec, HandoffRoutePolicy } from "@omega/core";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { projectStudioHandoffs } from "./handoff-graph.js";

// Known issue 66: the runner holds a route whose trust level is review_required (and that sets no requireApproval)
// for an approval, so Studio locks it too.

function locked(policy: Omit<HandoffRoutePolicy, "toAgentId">): boolean | undefined {
  const spec: AgentSpec = {
    id: "triage", name: "Triage", instructions: "Route.", model: "echo",
    handoffs: ["billing"], handoffPolicies: [{ toAgentId: "billing", ...policy }]
  };
  const graph = projectStudioHandoffs({ id: "desk" } as unknown as StudioProjectEntry, { agent: spec } as unknown as StudioEntryBody);
  return graph.elsewhere[0]?.requireApproval;
}

describe("a review_required route is locked in Studio", () => {
  it("locks a review_required route that sets no requireApproval", () => {
    expect(locked({ trustLevel: "review_required" })).toBe(true);
  });

  it("leaves it open when requireApproval is false, and other trust levels open", () => {
    expect(locked({ trustLevel: "review_required", requireApproval: false })).toBe(false);
    expect(locked({ trustLevel: "trusted" })).toBe(false);
  });
});
