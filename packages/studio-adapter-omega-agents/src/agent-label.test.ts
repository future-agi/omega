import { describe, expect, it } from "vitest";
import type { OmegaAgentObservation } from "@omega/agent-harness/agents";
import { agentLabelOf } from "./browser.js";

const event = (kind: string, agentPath: string[], data: Record<string, unknown>) => ({ protocol: "omega-agent-observation/v1", streamId: "s", seq: 1, id: "s:1", at: "2026-11-20T00:00:00.000Z",
  sessionId: "x", agentPath, kind, data }) as unknown as OmegaAgentObservation;

describe("agentLabelOf", () => {
  it("names the requesting specialist or handoff target, not always main", () => {
    expect(agentLabelOf(event("approval.requested", [], { agent: "writer" }))).toBe("writer");
    expect(agentLabelOf(event("model", [], { agent: "billing" }))).toBe("billing");
    expect(agentLabelOf(event("delegation.started", [], { agent: "writer" }))).toBe("main");
    expect(agentLabelOf(event("tool.started", ["writer"], {}))).toBe("writer");
    expect(agentLabelOf(event("tool.started", [], {}))).toBe("main");
  });
});
