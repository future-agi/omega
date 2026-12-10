import { describe, expect, it } from "vitest";
import type { AgentSpecAvailableTool, JsonObject, OmegaAgent, ToolDefinition, TraceEvent } from "@omega/core";
import { applyRecursiveSelfImprovement } from "./chat-rsi.js";

const AT = "2026-06-14T00:00:00.000Z";

function agent(): OmegaAgent {
  return {
    spec: {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "Use tools when useful.",
      model: "fixture",
      tools: ["policy_search"],
      reliabilityPolicy: { default: "forgiving" }
    },
    tools: [tool("policy_search")]
  };
}

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} fixture`,
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ ok: true, content: "ok" })
  };
}

function traceEvent(index: number, kind: TraceEvent["kind"], data: JsonObject = {}): TraceEvent {
  return {
    id: `rsi_evt_${index}`,
    traceId: "rsi_trace",
    runId: "rsi_run",
    kind,
    timestamp: AT,
    data
  };
}

describe("applyRecursiveSelfImprovement", () => {
  it("computes and applies a governed spec improvement only with evaluation evidence", () => {
    const current = agent();
    const traceEvents = [
      traceEvent(1, "model.requested"),
      traceEvent(2, "tool.started", { name: "policy_search" }),
      traceEvent(3, "tool.finished", { name: "policy_search", ok: false, error: "timeout" }),
      traceEvent(4, "tool.started", { name: "policy_search" }),
      traceEvent(5, "tool.finished", { name: "policy_search", ok: false, error: "timeout" })
    ];

    const result = applyRecursiveSelfImprovement({
      agent: current,
      traceEvents,
      at: AT,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1
      }
    });

    expect(result.applied).toBe(true);
    expect(result.summary).toBe("[RSI] improved: set policy_search to fail_fast");
    expect(result.signals.toolFailures?.["policy_search"]).toBe(2);
    expect(result.outcome.proposal.changes.map((change) => change.kind)).toContain("tighten_reliability");
    expect(result.outcome.applied?.decision).toBe("promote");
    expect(result.rollbackRef?.priorSpec).toEqual(current.spec);
    expect(result.improvedAgent).not.toBe(current);
    expect(JSON.stringify(result.improvedAgent.spec)).not.toBe(JSON.stringify(current.spec));
    expect(result.improvedAgent.spec.reliabilityPolicy?.perTool?.["policy_search"]).toBe("fail_fast");
  });

  it("keeps a trace-derived candidate proposal-only without evaluation evidence", () => {
    const current = agent();
    const traceEvents = [
      traceEvent(1, "tool.finished", {
        name: "policy_search",
        ok: false,
        error: "timeout"
      }),
      traceEvent(2, "tool.finished", {
        name: "policy_search",
        ok: false,
        error: "timeout"
      })
    ];

    const result = applyRecursiveSelfImprovement({
      agent: current,
      traceEvents,
      at: AT
    });

    expect(result.applied).toBe(false);
    expect(result.improvedAgent).toBe(current);
    expect(result.outcome.proposal.changes).toHaveLength(1);
    expect(result.outcome.applied?.decision).toBe("reject");
    expect(result.summary).toBe(
      "[RSI] proposal pending evaluation: set policy_search to fail_fast"
    );
  });

  it("returns applied=false and the byte-identical agent when the trace is clean", () => {
    const current = agent();
    const traceEvents = [
      traceEvent(1, "model.requested"),
      traceEvent(2, "tool.started", { name: "policy_search" }),
      traceEvent(3, "tool.finished", { name: "policy_search", ok: true })
    ];

    const result = applyRecursiveSelfImprovement({ agent: current, traceEvents, at: AT });

    expect(result.applied).toBe(false);
    expect(result.summary).toBe("[RSI] improved: none");
    expect(result.outcome.proposal.changes).toHaveLength(0);
    expect(result.outcome.applied).toBeUndefined();
    expect(result.improvedAgent).toBe(current);
    expect(JSON.stringify(result.improvedAgent.spec)).toBe(JSON.stringify(current.spec));
  });

  describe("live fallback selection (availableTools forwarding)", () => {
    const policySearchTool: ToolDefinition = {
      name: "policy_search",
      description: "Search internal policy documents by query.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true, content: "ok" })
    };
    const policyArchiveSearchTool: ToolDefinition = {
      name: "policy_archive_search",
      description: "Search archived internal policy documents by query.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true, content: "ok" })
    };
    const destructiveTool: ToolDefinition = {
      name: "delete_policy",
      description: "Delete a policy document matching a query.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { destructive: true },
      execute: async () => ({ ok: true, content: "ok" })
    };
    const promotingGate = {
      baseline: { "held-out": { passed: false } },
      candidate: { "held-out": { passed: true } },
      maxRegressions: 0,
      minNetImprovement: 1,
      at: AT
    };
    const failureTrace = [
      traceEvent(1, "tool.finished", { name: "policy_search", ok: false, error: "timeout" }),
      traceEvent(2, "tool.finished", { name: "policy_search", ok: false, error: "timeout" })
    ];

    function liveAgent(): OmegaAgent {
      return {
        spec: {
          id: "omega-chat",
          name: "Omega Chat",
          instructions: "Use tools when useful.",
          model: "fixture",
          tools: ["policy_search"],
          reliabilityPolicy: { default: "forgiving" }
        },
        tools: [policySearchTool, policyArchiveSearchTool, destructiveTool]
      };
    }

    it("derives availableTools from agent.tools when fallbackSelection is live and promotes the fitting fallback", () => {
      const current = liveAgent();

      const result = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
        gateInput: promotingGate,
        at: AT
      });

      expect(result.applied).toBe(true);
      expect(result.improvedAgent.spec.tools).toEqual(["policy_search", "policy_archive_search"]);
      expect(result.summary).toBe("[RSI] improved: added fallback policy_archive_search for policy_search");
      expect(result.outcome.proposal.changes).toHaveLength(1);
      expect(result.outcome.proposal.changes[0]?.detail).toMatchObject({
        kind: "add_fallback_tool",
        primaryTool: "policy_search",
        fallbackTool: "policy_archive_search",
        selection: { mode: "live" }
      });
    });

    it("uses an explicit availableTools override without unioning agent.tools", () => {
      const current = liveAgent();

      const restricted = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
        availableTools: [policySearchTool],
        gateInput: promotingGate,
        at: AT
      });
      expect(restricted.applied).toBe(false);
      expect(restricted.improvedAgent).toBe(current);
      expect(restricted.outcome.proposal.changes).toEqual([]);
      expect(restricted.outcome.proposal.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "policy_search", code: "no_fitting_tool" })
      ]);

      const empty = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
        availableTools: [],
        gateInput: promotingGate,
        at: AT
      });
      expect(empty.applied).toBe(false);
      expect(empty.improvedAgent).toBe(current);
      expect(empty.outcome.proposal.changes).toEqual([]);
      expect(empty.outcome.proposal.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "policy_search", code: "no_tool_inventory" })
      ]);
    });

    it("deduplicates availableTools with first-entry-wins semantics", () => {
      const current = liveAgent();
      const destructiveDuplicate: AgentSpecAvailableTool = {
        name: "policy_archive_search",
        description: "Delete archived internal policy documents by query.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        annotations: { destructive: true }
      };

      const firstUnsafe = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
        availableTools: [policySearchTool, destructiveDuplicate, policyArchiveSearchTool],
        gateInput: promotingGate,
        at: AT
      });
      expect(firstUnsafe.applied).toBe(false);
      expect(firstUnsafe.outcome.proposal.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "policy_search", code: "no_fitting_tool" })
      ]);

      const firstValid = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
        availableTools: [policySearchTool, policyArchiveSearchTool, destructiveDuplicate],
        gateInput: promotingGate,
        at: AT
      });
      expect(firstValid.applied).toBe(true);
      expect(firstValid.improvedAgent.spec.tools).toEqual(["policy_search", "policy_archive_search"]);
    });

    it("stays byte-identical and never touches tool getters unless criteria.fallbackSelection is live", () => {
      const current = liveAgent();

      const defaultWithout = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        gateInput: promotingGate,
        at: AT
      });
      const defaultWith = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        availableTools: [policySearchTool, policyArchiveSearchTool],
        gateInput: promotingGate,
        at: AT
      });
      expect(defaultWith.summary).toBe(defaultWithout.summary);
      expect(defaultWith.applied).toBe(defaultWithout.applied);
      expect(defaultWith.outcome.proposal.fingerprint).toBe(defaultWithout.outcome.proposal.fingerprint);
      expect(defaultWith.outcome.applied?.fingerprint).toBe(defaultWithout.outcome.applied?.fingerprint);
      expect(defaultWith.improvedAgent.spec).toEqual(defaultWithout.improvedAgent.spec);

      const configuredCriteria = {
        toolFailureThreshold: 2,
        fallbackSelection: "configured" as const,
        fallbackTools: { policy_search: "configured_backup" }
      };
      const configuredWithout = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: configuredCriteria,
        gateInput: promotingGate,
        at: AT
      });
      const configuredWith = applyRecursiveSelfImprovement({
        agent: current,
        traceEvents: failureTrace,
        criteria: configuredCriteria,
        availableTools: [policySearchTool, policyArchiveSearchTool],
        gateInput: promotingGate,
        at: AT
      });
      expect(configuredWith.summary).toBe(configuredWithout.summary);
      expect(configuredWith.applied).toBe(configuredWithout.applied);
      expect(configuredWith.outcome.proposal.fingerprint).toBe(configuredWithout.outcome.proposal.fingerprint);
      expect(configuredWith.outcome.applied?.fingerprint).toBe(configuredWithout.outcome.applied?.fingerprint);
      expect(configuredWith.improvedAgent.spec).toEqual(configuredWithout.improvedAgent.spec);

      let getterReads = 0;
      const lazyTool: ToolDefinition = {
        name: "policy_archive_search",
        description: "unused",
        inputSchema: { type: "object", properties: {} },
        execute: async () => ({ ok: true, content: "ok" })
      };
      Object.defineProperty(lazyTool, "description", {
        enumerable: true,
        get() {
          getterReads += 1;
          return "should not be read outside live mode";
        }
      });
      const lazyAgent: OmegaAgent = { ...current, tools: [policySearchTool, lazyTool] };
      applyRecursiveSelfImprovement({
        agent: lazyAgent,
        traceEvents: failureTrace,
        gateInput: promotingGate,
        at: AT
      });
      applyRecursiveSelfImprovement({
        agent: lazyAgent,
        traceEvents: failureTrace,
        criteria: configuredCriteria,
        availableTools: [lazyTool],
        gateInput: promotingGate,
        at: AT
      });
      expect(getterReads).toBe(0);
    });
  });
});
