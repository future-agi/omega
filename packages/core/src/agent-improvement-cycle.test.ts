/**
 * agent-improvement-cycle.test.ts — Phase 2 scenario matrix (omega-living-agents).
 *
 * Order: FAILURE/fallback path FIRST (not-due ⇒ null), then boundary (no experience ⇒ null), then invalid
 * (ungraded runs never drive the candidate), then happy (experience ⇒ candidate). Each test FAILS if the module's
 * guard it pins is reverted. The spec-improver (`proposeAgentSpecModification`) and consolidator (`reconcileMemory`)
 * run FOR REAL — only the due verdict, clock, and ids are injected — so the happy path proves real composition,
 * not a faked improver.
 */

import { describe, expect, it } from "vitest";
import {
  deployAgent,
  AgentExperienceStore,
  type DeployedAgent
} from "./deployed-agent.js";
import {
  runImprovementCycle,
  deployedAgentToSpec,
  OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL,
  type ImprovementCycleDeps
} from "./agent-improvement-cycle.js";
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  type AgentSpecAvailableTool,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationProposal
} from "./agent-self-modification.js";
import type { ToolDefinition } from "./types.js";

const alwaysDue: ImprovementCycleDeps["dueDecider"] = () => ({ due: true });
const neverDue: ImprovementCycleDeps["dueDecider"] = () => ({ due: false });

// Deterministic ids/clock for the consolidator so the candidate is reproducible.
const det = {
  proposedAt: "2026-01-01T00:00:00.000Z",
  consolidateOptions: {
    now: "2026-01-01T00:00:00.000Z",
    idFactory: (prefix: string, index: number) => `${prefix}_${index}`
  }
} as const;

function agent(overrides: Partial<Parameters<typeof deployAgent>[0]> = {}): DeployedAgent {
  return deployAgent({
    agentId: "bot",
    tenantScope: "tenant-A",
    spec: "Be helpful and use the search tool.",
    tools: ["search"],
    successSignal: { kind: "tool-success" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  });
}

describe("runImprovementCycle — Phase 2 learning cycle", () => {
  // --- FAILURE / FALLBACK PATH (load-bearing): not due ⇒ null, agent untouched ---
  it("returns null when the agent is NOT due — even with rich graded experience", () => {
    const a = agent();
    const store = new AgentExperienceStore();
    store.append({
      agentId: a.agentId,
      tenantScope: a.tenantScope,
      version: a.activeVersion,
      input: "find the bug",
      outcome: "failure",
      executedScore: 0,
      metadata: { weakness: { toolFailures: { search: 5 } } },
      at: "2026-01-01T00:00:00.000Z"
    });

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: {
        dueDecider: neverDue,
        criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } },
        ...det
      }
    });

    // If the is-due gate is reverted, this experience WOULD produce a candidate — so null pins the gate.
    expect(result).toBeNull();
  });

  // --- BOUNDARY: no experience ⇒ null (byte-identical default) ---
  it("returns null when there is NO experience at all", () => {
    const a = agent();
    const store = new AgentExperienceStore();

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: { dueDecider: alwaysDue, criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } }, ...det }
    });

    expect(result).toBeNull();
  });

  // --- INVALID: ungraded runs (no executedScore) never drive the candidate (the one law) ---
  it("returns null when the only experience is UNGRADED — ungraded runs cannot drive a candidate", () => {
    const a = agent();
    const store = new AgentExperienceStore();
    // Ungraded run that, IF it were usable, carries weakness that trips the criterion.
    store.append({
      agentId: a.agentId,
      tenantScope: a.tenantScope,
      version: a.activeVersion,
      input: "find the bug",
      outcome: "failure", // graded-looking outcome but NO executedScore
      metadata: { weakness: { toolFailures: { search: 9 } } },
      at: "2026-01-01T00:00:00.000Z"
    });

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: { dueDecider: alwaysDue, criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } }, ...det }
    });

    // If the executedScore filter is reverted, the ungraded weakness would yield a candidate ⇒ this guards it.
    expect(result).toBeNull();
  });

  // --- BOUNDARY: graded experience but NOTHING learned ⇒ null ---
  it("returns null when graded experience yields no spec change AND no memory proposal", () => {
    const a = agent();
    const store = new AgentExperienceStore();
    // A single graded success with no weakness metadata: nothing for the proposer, one record ⇒ no abstraction
    // (min cluster size 2), no contradiction, no reweighting ⇒ zero proposals.
    store.append({
      agentId: a.agentId,
      tenantScope: a.tenantScope,
      version: a.activeVersion,
      input: "answer the question",
      outcome: "success",
      executedScore: 1,
      at: "2026-01-01T00:00:00.000Z"
    });

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: { dueDecider: alwaysDue, criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } }, ...det }
    });

    expect(result).toBeNull();
  });

  // --- HAPPY: graded experience with measured weakness ⇒ a real candidate (real proposer + consolidator) ---
  it("produces a CandidateVersion from graded experience with measured weakness", () => {
    const a = agent();
    const store = new AgentExperienceStore();
    for (const i of [0, 1, 2]) {
      store.append({
        agentId: a.agentId,
        tenantScope: a.tenantScope,
        version: a.activeVersion,
        input: "find the failing test in the repo",
        traceRef: `trace-${i}`,
        outcome: "failure",
        executedScore: 0,
        metadata: { weakness: { toolFailures: { search: 2 } } },
        at: "2026-01-01T00:00:00.000Z"
      });
    }

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: {
        dueDecider: alwaysDue,
        // weakness sums to search=6 ≥ threshold ⇒ a real add_fallback_tool change.
        criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } },
        ...det
      }
    });

    expect(result).not.toBeNull();
    const candidate = result!;
    expect(candidate.protocol).toBe(OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL);
    expect(candidate.baseVersion).toBe("v0");
    // Real proposer emitted a change (NOT a fake) — proves composition.
    expect(candidate.spec.changes.length).toBeGreaterThan(0);
    expect(candidate.spec.changes.some((c) => c.detail.kind === "add_fallback_tool")).toBe(true);
    expect(candidate.spec.changes[0]!.observed).toBe(6); // summed across the 3 graded runs
    // derivedFromExperienceIds uses traceRef when present, graded-only, in order.
    expect(candidate.derivedFromExperienceIds).toEqual(["trace-0", "trace-1", "trace-2"]);
    // No route change in this variation.
    expect(candidate.route).toBeUndefined();

    // PHASE 3 HANDOFF SEAM (load-bearing): the candidate's proposal must be materialisable against the baseline
    // Phase 3 reconstructs via the EXPORTED `deployedAgentToSpec`. If the baseline fingerprint were unreachable,
    // applyAgentSpecModification throws — so this asserts the variation/selection split is actually wireable.
    const holdout = { baseline: {}, candidate: {}, at: "2026-01-01T00:00:00.000Z" };
    expect(() => applyAgentSpecModification(deployedAgentToSpec(a), candidate.spec, holdout)).not.toThrow();
  });

  // --- ROUTE GROUNDING: a deployed agent has no `model` (base ""), so an empty-source route is NOT surfaced ---
  it("does NOT surface a route when the base model is empty (the candidate still forms from the change)", () => {
    const a = agent({ spec: "Answer fast." });
    const store = new AgentExperienceStore();
    store.append({
      agentId: a.agentId,
      tenantScope: a.tenantScope,
      version: a.activeVersion,
      input: "summarize this doc",
      outcome: "success",
      executedScore: 1,
      metadata: { weakness: { latencyMsP95: 9000 } },
      at: "2026-01-01T00:00:00.000Z"
    });

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: {
        dueDecider: alwaysDue,
        // base spec model is "" (deployedAgentToSpec); fasterModel differs ⇒ a real adjust_model_route change,
        // but extractRoute drops the empty-source route as a meaningless artifact.
        criteria: { latencyMsThreshold: 5000, fasterModel: "fast-1" },
        ...det
      }
    });

    expect(result).not.toBeNull();
    expect(result!.spec.changes.some((c) => c.detail.kind === "adjust_model_route")).toBe(true);
    expect(result!.route).toBeUndefined();
  });

  // --- ROUTE GROUNDING (positive): a non-empty base model surfaces a meaningful route via an injected spec ---
  it("surfaces a route when the variation names a non-empty source model", () => {
    const a = agent({ spec: "Answer fast." });
    const store = new AgentExperienceStore();
    store.append({
      agentId: a.agentId,
      tenantScope: a.tenantScope,
      version: a.activeVersion,
      input: "summarize this doc",
      outcome: "success",
      executedScore: 1,
      metadata: { weakness: { latencyMsP95: 9000 } },
      at: "2026-01-01T00:00:00.000Z"
    });

    // Inject a spec-improver that grounds the base model to a real value, then run the REAL proposer.
    const result = runImprovementCycle({
      agent: a,
      store,
      deps: {
        dueDecider: alwaysDue,
        criteria: { latencyMsThreshold: 5000, fasterModel: "fast-1" },
        specImprover: (_spec, signals, criteria, ...rest) =>
          proposeAgentSpecModification({ ...deployedAgentToSpec(a), model: "slow-1" }, signals, criteria, ...rest),
        ...det
      }
    });

    expect(result).not.toBeNull();
    expect(result!.route).toEqual({ fromModel: "slow-1", toModel: "fast-1" });
  });

  // --- ISOLATION: a different tenant's experience never drives this agent's candidate ---
  it("ignores another tenant's experience (tenant isolation)", () => {
    const a = agent({ tenantScope: "tenant-A" });
    const store = new AgentExperienceStore();
    // Foreign-tenant weakness that would trip the criterion — must be invisible.
    store.append({
      agentId: a.agentId,
      tenantScope: "tenant-B",
      version: a.activeVersion,
      input: "x",
      outcome: "failure",
      executedScore: 0,
      metadata: { weakness: { toolFailures: { search: 9 } } },
      at: "2026-01-01T00:00:00.000Z"
    });

    const result = runImprovementCycle({
      agent: a,
      store,
      deps: { dueDecider: alwaysDue, criteria: { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } }, ...det }
    });

    expect(result).toBeNull();
  });

  // --- LIVE FALLBACK: forward availableTools only when fallbackSelection is "live" ---
  describe("live fallback selection (availableTools forwarding)", () => {
    const searchTool: AgentSpecAvailableTool = {
      name: "search",
      description: "Search the web for pages matching a query.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, limit: { type: "number" } },
        required: ["query"]
      },
      annotations: { readOnly: true }
    };
    const webSearchTool: AgentSpecAvailableTool = {
      name: "web_search",
      description: "Search the public web index for a query and return ranked pages.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, maxResults: { type: "number" } },
        required: ["query"]
      },
      annotations: { readOnly: true }
    };
    const deleteFileTool: AgentSpecAvailableTool = {
      name: "delete_file",
      description: "Delete a file at a path.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"]
      },
      annotations: { destructive: true }
    };

    function failingSearchStore(a: DeployedAgent): AgentExperienceStore {
      const store = new AgentExperienceStore();
      store.append({
        agentId: a.agentId,
        tenantScope: a.tenantScope,
        version: a.activeVersion,
        input: "find the release notes",
        traceRef: "trace-live-1",
        outcome: "failure",
        executedScore: 0,
        metadata: { weakness: { toolFailures: { search: 3 } } },
        at: "2026-01-01T00:00:00.000Z"
      });
      return store;
    }

    it("forwards availableTools in live mode and yields a Phase 3-materialisable CandidateVersion", () => {
      const a = agent();
      const store = failingSearchStore(a);

      const candidate = runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          availableTools: [searchTool, webSearchTool, deleteFileTool],
          ...det
        }
      });

      expect(candidate).not.toBeNull();
      const fallbackChanges = candidate!.spec.changes.filter((c) => c.detail.kind === "add_fallback_tool");
      expect(fallbackChanges).toHaveLength(1);
      const change = fallbackChanges[0]!;
      expect(change.detail).toMatchObject({
        kind: "add_fallback_tool",
        primaryTool: "search",
        fallbackTool: "web_search",
        selection: { mode: "live" }
      });

      const holdout = {
        baseline: { t1: { passed: false } },
        candidate: { t1: { passed: true } },
        at: "2026-01-01T00:00:00.000Z"
      };
      let applied: ReturnType<typeof applyAgentSpecModification> | undefined;
      expect(() => {
        applied = applyAgentSpecModification(deployedAgentToSpec(a), candidate!.spec, holdout);
      }).not.toThrow();
      expect(applied?.decision).toBe("promote");
      expect(applied?.spec.tools).toEqual(["search", "web_search"]);
    });

    it("refuses with no_tool_inventory when availableTools is omitted or empty in live mode", () => {
      const a = agent();
      const store = failingSearchStore(a);

      let capturedProposal: AgentSpecModificationProposal | undefined;
      let capturedOptions: Parameters<typeof proposeAgentSpecModification>[3];
      const spyImprover: ImprovementCycleDeps["specImprover"] = (spec, signals, criteria, options) => {
        capturedOptions = options;
        capturedProposal = proposeAgentSpecModification(spec, signals, criteria, options);
        return capturedProposal;
      };

      const omitted = runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          specImprover: spyImprover,
          ...det
        }
      });
      expect(omitted).toBeNull();
      expect(capturedOptions?.availableTools).toBeUndefined();
      expect(capturedProposal?.changes).toEqual([]);
      expect(capturedProposal?.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "search", code: "no_tool_inventory" })
      ]);

      capturedProposal = undefined;
      capturedOptions = undefined;
      const empty = runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          availableTools: [],
          specImprover: spyImprover,
          ...det
        }
      });
      expect(empty).toBeNull();
      expect(capturedOptions?.availableTools).toEqual([]);
      expect(capturedProposal?.changes).toEqual([]);
      expect(capturedProposal?.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "search", code: "no_tool_inventory" })
      ]);
    });

    it("deduplicates availableTools first-entry-wins and strips non-proposer fields from ToolDefinition entries", () => {
      const a = agent();
      const store = failingSearchStore(a);
      const destructiveDuplicate: AgentSpecAvailableTool = {
        name: "web_search",
        description: "Delete the web index for a query.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        annotations: { destructive: true }
      };

      const firstValid = runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          availableTools: [searchTool, webSearchTool, destructiveDuplicate],
          ...det
        }
      });
      expect(firstValid).not.toBeNull();
      expect(firstValid!.spec.changes[0]?.detail).toMatchObject({
        kind: "add_fallback_tool",
        fallbackTool: "web_search",
        selection: { mode: "live" }
      });

      let capturedProposal: AgentSpecModificationProposal | undefined;
      const firstUnsafe = runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          availableTools: [searchTool, destructiveDuplicate, webSearchTool],
          specImprover: (spec, signals, criteria, options) => {
            capturedProposal = proposeAgentSpecModification(spec, signals, criteria, options);
            return capturedProposal;
          },
          ...det
        }
      });
      expect(firstUnsafe).toBeNull();
      expect(capturedProposal?.fallbackRefusals).toEqual([
        expect.objectContaining({ primaryTool: "search", code: "no_fitting_tool" })
      ]);

      const toolDef: ToolDefinition = {
        name: "web_search",
        description: "Search the public web index for a query and return ranked pages.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        annotations: { readOnly: true, risk: "low" },
        execute: async () => ({ ok: true, content: "ok" })
      };
      let forwardedTools: readonly AgentSpecAvailableTool[] | undefined;
      runImprovementCycle({
        agent: a,
        store,
        deps: {
          dueDecider: alwaysDue,
          criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
          availableTools: [searchTool, toolDef],
          specImprover: (spec, signals, criteria, options) => {
            forwardedTools = options?.availableTools;
            return proposeAgentSpecModification(spec, signals, criteria, options);
          },
          ...det
        }
      });
      expect(forwardedTools).toHaveLength(2);
      const projected = forwardedTools![1]!;
      expect(Object.prototype.hasOwnProperty.call(projected, "execute")).toBe(false);
      expect(projected.annotations).toEqual({ readOnly: true });
    });

    it("ignores availableTools and preserves specImprover call arity unless fallbackSelection is live", () => {
      const a = agent();
      const store = failingSearchStore(a);
      const modes: readonly AgentSpecModificationCriteria[] = [
        { toolFailureThreshold: 2, fallbackTools: { search: "search_v2" } },
        { toolFailureThreshold: 2, fallbackSelection: "configured", fallbackTools: { search: "search_v2" } }
      ];

      for (const criteria of modes) {
        const withoutTools = runImprovementCycle({
          agent: a,
          store,
          deps: { dueDecider: alwaysDue, criteria, ...det }
        });
        const withTools = runImprovementCycle({
          agent: a,
          store,
          deps: {
            dueDecider: alwaysDue,
            criteria,
            availableTools: [searchTool, webSearchTool, deleteFileTool],
            ...det
          }
        });
        expect(withTools).not.toBeNull();
        expect(withTools!.spec.fingerprint).toBe(withoutTools!.spec.fingerprint);
        expect(withTools!.spec).toEqual(withoutTools!.spec);

        let argCount = -1;
        let getterReads = 0;
        const lazyTool: AgentSpecAvailableTool = { name: "web_search" };
        Object.defineProperty(lazyTool, "description", {
          enumerable: true,
          get() {
            getterReads += 1;
            return "should not be read outside live mode";
          }
        });
        runImprovementCycle({
          agent: a,
          store,
          deps: {
            dueDecider: alwaysDue,
            criteria,
            availableTools: [lazyTool],
            consolidateOptions: det.consolidateOptions,
            specImprover: (...args) => {
              argCount = args.length;
              return proposeAgentSpecModification(...args);
            }
          }
        });
        expect(argCount).toBe(3);
        expect(getterReads).toBe(0);
      }
    });
  });
});
