import { describe, it, expect } from "vitest";
import {
  parseLaneRole,
  deriveGrowthWorkItems,
  incompleteDependencyClusters,
  maxIncompleteDependencyChain,
  uncoveredCapabilitiesFrom,
  recurringSelfSolvedMember,
  deriveGrowthSignals,
} from "./society-growth-signals.js";
import type { GrowthWorkItem } from "./society-growth-signals.js";
import type { InteractionTrace, AgentInteractionEvent } from "./agent-communication.js";

// ---------------------------------------------------------------------------
// Fixtures: minimal GrowthWorkItems + minimal trace events matching what the
// society runtime emits (task.delegated metadata, message.sent completions).
// ---------------------------------------------------------------------------

function item(overrides: Partial<GrowthWorkItem> & { readonly id: string }): GrowthWorkItem {
  return { role: "", dependsOn: [], completed: false, ...overrides };
}

function delegatedEvent(id: string, role: string, dependsOn: readonly string[]): AgentInteractionEvent {
  return {
    id: `evt-del-${id}`,
    kind: "agent.task.delegated",
    timestamp: "2026-07-13T00:00:00.000Z",
    task: {
      id: `task-${id}`,
      from: { id: "sr-coordinator" },
      to: { id: "owner" },
      objective: `do ${id}`,
      status: "accepted",
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z",
      metadata: { workItemId: id, title: `Complete ${role} lane`, dependsOn: [...dependsOn] },
    },
  };
}

function completionEvent(subtaskId: string, fromId: string, content: string): AgentInteractionEvent {
  return {
    id: `evt-msg-${subtaskId}-${fromId}`,
    kind: "agent.message.sent",
    timestamp: "2026-07-13T00:00:01.000Z",
    message: {
      id: `msg-${subtaskId}-${fromId}`,
      from: { id: fromId },
      to: { id: "sr-coordinator" },
      intent: "response",
      content,
      timestamp: "2026-07-13T00:00:01.000Z",
      metadata: { subtaskId, societyId: "s" },
    },
  };
}

function makeTrace(events: readonly AgentInteractionEvent[]): InteractionTrace {
  return {
    id: "trace-1",
    endpoints: [],
    events: [...events],
    startedAt: "2026-07-13T00:00:00.000Z",
  };
}

const DONE_ARTIFACT = "artifact:subtask:agent-real-output";
const FAILED_ARTIFACT = "worker-error:subtask:agent:boom";
const EMPTY_ARTIFACT = "empty-artifact:subtask:agent: no non-empty artifact produced";

describe("society-growth-signals", () => {
  describe("parseLaneRole", () => {
    it("extracts the role from a `Complete <role> lane` title", () => {
      expect(parseLaneRole("Complete researcher lane")).toBe("researcher");
      expect(parseLaneRole("Complete deep research lane")).toBe("deep research");
    });

    it("falls back to the raw title and empties an absent title", () => {
      expect(parseLaneRole("some other title")).toBe("some other title");
      expect(parseLaneRole(undefined)).toBe("");
    });
  });

  describe("deriveGrowthWorkItems", () => {
    it("returns an empty set for an undefined trace", () => {
      expect(deriveGrowthWorkItems(undefined)).toEqual([]);
    });

    it("seeds the full set from delegations and marks done deliveries with the member", () => {
      const items = deriveGrowthWorkItems(makeTrace([
        delegatedEvent("s1", "researcher", []),
        delegatedEvent("s2", "implementer", ["s1"]),
        completionEvent("s1", "agent-alpha", DONE_ARTIFACT),
        completionEvent("s2", "agent-beta", FAILED_ARTIFACT),
      ]));

      expect(items).toHaveLength(2);
      expect(items[0]).toEqual({ id: "s1", role: "researcher", dependsOn: [], completed: true, completedBy: "agent-alpha" });
      expect(items[1]).toEqual({ id: "s2", role: "implementer", dependsOn: ["s1"], completed: false });
    });

    it("treats empty/echo/executor artifacts as not done", () => {
      const items = deriveGrowthWorkItems(makeTrace([
        delegatedEvent("s1", "researcher", []),
        completionEvent("s1", "agent-alpha", EMPTY_ARTIFACT),
      ]));
      expect(items[0]?.completed).toBe(false);
      expect(items[0]?.completedBy).toBeUndefined();
    });

    it("ignores completions that reference an undelegated subtask", () => {
      const items = deriveGrowthWorkItems(makeTrace([
        delegatedEvent("s1", "researcher", []),
        completionEvent("ghost", "agent-alpha", DONE_ARTIFACT),
      ]));
      expect(items.map((i) => i.id)).toEqual(["s1"]);
      expect(items[0]?.completed).toBe(false);
    });
  });

  describe("incompleteDependencyClusters", () => {
    it("returns one cluster per disjoint incomplete subtask", () => {
      const clusters = incompleteDependencyClusters([
        item({ id: "a" }),
        item({ id: "b" }),
      ]);
      expect(clusters).toEqual([["a"], ["b"]]);
    });

    it("merges incomplete items linked by a dependsOn edge", () => {
      const clusters = incompleteDependencyClusters([
        item({ id: "a", dependsOn: ["b"] }),
        item({ id: "b" }),
        item({ id: "c" }),
      ]);
      expect(clusters).toEqual([["a", "b"], ["c"]]);
    });

    it("excludes completed items and does not link through a completed dependency", () => {
      const clusters = incompleteDependencyClusters([
        item({ id: "a", dependsOn: ["shared"] }),
        item({ id: "b", dependsOn: ["shared"] }),
        item({ id: "shared", completed: true }),
      ]);
      expect(clusters).toEqual([["a"], ["b"]]);
    });

    it("orders clusters by size then first id (deterministic)", () => {
      const clusters = incompleteDependencyClusters([
        item({ id: "z" }),
        item({ id: "m", dependsOn: ["n"] }),
        item({ id: "n" }),
      ]);
      expect(clusters).toEqual([["m", "n"], ["z"]]);
    });
  });

  describe("maxIncompleteDependencyChain", () => {
    it("is 1 for a flat parallelizable frontier", () => {
      expect(maxIncompleteDependencyChain([
        item({ id: "a" }),
        item({ id: "b" }),
        item({ id: "c" }),
      ])).toBe(1);
    });

    it("counts the nodes along the longest incomplete chain", () => {
      expect(maxIncompleteDependencyChain([
        item({ id: "a", dependsOn: ["b"] }),
        item({ id: "b", dependsOn: ["c"] }),
        item({ id: "c" }),
      ])).toBe(3);
    });

    it("does not extend a chain through a completed dependency", () => {
      expect(maxIncompleteDependencyChain([
        item({ id: "a", dependsOn: ["b"] }),
        item({ id: "b", completed: true, dependsOn: ["c"] }),
        item({ id: "c" }),
      ])).toBe(1);
    });

    it("is 0 when nothing is incomplete", () => {
      expect(maxIncompleteDependencyChain([
        item({ id: "a", completed: true }),
      ])).toBe(0);
    });
  });

  describe("uncoveredCapabilitiesFrom", () => {
    it("collects roles of incomplete items that were redelegated", () => {
      const roles = uncoveredCapabilitiesFrom(
        [
          item({ id: "a", role: "researcher" }),
          item({ id: "b", role: "implementer", completed: true }),
          item({ id: "c", role: "verifier" }),
        ],
        ["a", "b"],
      );
      expect(roles).toEqual(["researcher"]);
    });

    it("dedupes roles and drops empty roles", () => {
      const roles = uncoveredCapabilitiesFrom(
        [
          item({ id: "a", role: "researcher" }),
          item({ id: "b", role: "researcher" }),
          item({ id: "c", role: "" }),
        ],
        ["a", "b", "c"],
      );
      expect(roles).toEqual(["researcher"]);
    });
  });

  describe("recurringSelfSolvedMember", () => {
    it("returns the member that completed two items of the same role", () => {
      expect(recurringSelfSolvedMember([
        item({ id: "a", role: "researcher", completed: true, completedBy: "m1" }),
        item({ id: "b", role: "researcher", completed: true, completedBy: "m1" }),
      ])).toEqual({ memberId: "m1", capability: "researcher" });
    });

    it("does not fire across different roles or different members", () => {
      expect(recurringSelfSolvedMember([
        item({ id: "a", role: "researcher", completed: true, completedBy: "m1" }),
        item({ id: "b", role: "implementer", completed: true, completedBy: "m1" }),
      ])).toBeUndefined();
      expect(recurringSelfSolvedMember([
        item({ id: "a", role: "researcher", completed: true, completedBy: "m1" }),
        item({ id: "b", role: "researcher", completed: true, completedBy: "m2" }),
      ])).toBeUndefined();
    });

    it("ignores incomplete items and items with no solver", () => {
      expect(recurringSelfSolvedMember([
        item({ id: "a", role: "researcher", completed: false, completedBy: "m1" }),
        item({ id: "b", role: "researcher", completed: true }),
      ])).toBeUndefined();
    });
  });

  describe("deriveGrowthSignals", () => {
    it("produces a partitionable frontier from a struggling run's trace", () => {
      const signals = deriveGrowthSignals({
        trace: makeTrace([
          delegatedEvent("s1", "researcher", []),
          delegatedEvent("s2", "implementer", []),
          completionEvent("s1", "agent-alpha", FAILED_ARTIFACT),
          completionEvent("s2", "agent-beta", EMPTY_ARTIFACT),
        ]),
        redelegatedSubtaskIds: ["s1"],
      });

      expect(signals.independentClusters).toEqual([["s1"], ["s2"]]);
      expect(signals.maxDepLen).toBe(1);
      expect(signals.uncoveredCapabilities).toEqual(["researcher"]);
      expect(signals.recurringSelfSolved).toBeUndefined();
    });

    it("omits recurringSelfSolved when no member repeats a role", () => {
      const signals = deriveGrowthSignals({
        trace: makeTrace([
          delegatedEvent("s1", "researcher", []),
          completionEvent("s1", "agent-alpha", DONE_ARTIFACT),
        ]),
        redelegatedSubtaskIds: [],
      });
      expect(signals.independentClusters).toEqual([]);
      expect(signals.maxDepLen).toBe(0);
      expect("recurringSelfSolved" in signals).toBe(false);
    });
  });
});
