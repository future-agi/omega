// The receipt of a bridged LangGraph breakpoint inside a subgraph names the paused node by every segment of its
// namespaced id after the parent step; a one-level child and a lifted wait read as before.
import { describe, expect, it } from "vitest";
import { decisionSummary } from "./decision.js";

describe("the receipt names a breakpoint's subgraph node", () => {
  it("keeps every segment of a nested breakpoint after the parent", () => {
    const row = { kind: "breakpoint" as const, nodeId: "outer", label: "Outer" };
    expect(decisionSummary({ ...row, childNodeId: "outer:inner:check", childLabel: null }, { decision: "continue" }))
      .toBe("Continued past the breakpoint at Outer › inner › check");
  });

  it("names a one-level breakpoint child and a root breakpoint as before", () => {
    const row = { kind: "breakpoint" as const, nodeId: "outer", label: "Outer" };
    expect(decisionSummary({ ...row, childNodeId: "outer:check", childLabel: null }, { decision: "continue" }))
      .toBe("Continued past the breakpoint at Outer › check");
    expect(decisionSummary({ ...row, childNodeId: "outer:inner:check", childLabel: "Final check" }, { decision: "continue" }))
      .toBe("Continued past the breakpoint at Outer › Final check");
    expect(decisionSummary({ kind: "breakpoint", nodeId: "tools", label: null }, { decision: "continue" }))
      .toBe("Continued past the breakpoint at tools");
  });

  it("names a lifted wait by its last segment, as before", () => {
    const row = { kind: "wait" as const, nodeId: "review", label: "Review batch" };
    expect(decisionSummary({ ...row, childNodeId: "review:items:title", childLabel: null }, { decision: "answer", answer: "x" }))
      .toBe("Answered Review batch › title");
  });
});
