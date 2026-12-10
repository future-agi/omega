import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createHarnessStatusTool } from "./harness-status-tool.js";
import { createChatRunActivityLedger } from "./run-activity-ledger.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import { statusToolSummary } from "./status-tool-card-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function tool(name: string, readOnly = true): ToolDefinition {
  return {
    name,
    description: `${name} fixture tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly,
      destructive: false,
      risk: readOnly ? "low" : "high",
      approval: { mode: readOnly ? "never" : "on-risk", reason: "test" },
    },
    execute: () => ({ ok: true }),
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "Harness OS reality and promotion integration",
      signalCount: 2,
      signals: [
        "quorum-backed reality kernel",
        "verified memory promotion and tool admission",
      ],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        ok: true,
        phase: "drive",
        planningContext: {
          planningIntent: "organism_entry",
          complexitySignalCount: 2,
          complexitySignals: ["Harness OS proof spine", "promotion ledger"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 256,
          environmentCapabilities: ["harness_status", "GroundTruthReceipt", "quorum/refutation"],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
    },
  };
}

describe("harness_status tool", () => {
  it("reports Harness OS reality and promotion posture without running the harness", () => {
    const status = createHarnessStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getTools: () => [
        tool("harness_status"),
        tool("organism_status"),
        tool("framework_status"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: workflowReceipt,
      getFlags: () => ({
        harnessRuntimeAttached: false,
        durableRuntime: false,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(status.name).toBe("harness_status");
    expect(status.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-harness-status-tool/v0",
      capability: "Harness OS reality and promotion status",
      projectId: "project-alpha",
      sessionId: "session-1",
      runtime: {
        attachedToChat: false,
        durable: false,
        createHarnessOsComposition: true,
      },
      realityKernel: {
        available: true,
        commandOracleDefault: true,
        quorum: {
          available: true,
          concurrentAgreementPath: true,
          unconditionalFailureVeto: true,
          failClosedInsufficientOracle: true,
          refutationOracleSupported: true,
          sandboxExecutePortSupported: true,
        },
      },
      promotionKernel: {
        available: true,
        antiTheaterRules: true,
        durableLedger: true,
        verifiedReleasePromotion: true,
        verifiedMemoryPromotion: true,
        governedToolAdmission: true,
      },
      verifiedPaths: {
        release: {
          available: true,
          commandRequired: true,
          noQuorumOptOut: true,
        },
        memory: {
          available: true,
          commandRequired: true,
          noQuorumOptOut: true,
        },
        toolAdmission: {
          available: true,
          verifierId: "omega-empowerment-probes",
          empowermentProbeGate: true,
          recordsPromoteAndRefusal: true,
        },
      },
      latestWorkflow: {
        present: true,
        harnessEvidence: {
          planningContextMentionsHarness: true,
          currentRuntimeAttached: false,
          contentIncluded: false,
        },
      },
      safety: {
        readOnly: true,
        bootsHarnessRuntime: false,
        runsRealityVerification: false,
        promotesMemory: false,
        promotesRelease: false,
        admitsTools: false,
        mutatesLedger: false,
      },
    });
    expect(JSON.stringify(out)).toContain("Do not claim live Harness OS runtime actuation");
    expect(statusToolSummary("harness_status", out as never)).toContain("harness attached n");
  });

  it("reports an attached durable runtime as posture, not promotion proof", () => {
    const status = createHarnessStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getTools: () => [tool("harness_status")],
      getFlags: () => ({
        harnessRuntimeAttached: true,
        durableRuntime: true,
        durableRoot: "/tmp/omega-os",
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      runtime: {
        attachedToChat: true,
        durable: true,
        durableRoot: "/tmp/omega-os",
      },
      latestWorkflow: {
        present: false,
      },
    });
    expect(JSON.stringify(out)).toContain("still require fresh GroundTruthReceipt evidence");
  });

  // X-6 (b) — "i asked status, it canno reply". The core runtime's per-run tool accumulator fed the
  // screen and the evals and was never handed to the model. These two cases are the proof that it now is.
  it("offers the live per-run tool accumulator to the model as thisRun", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "what's the weather in Delhi");
    ledger.recordToolStart("c1", "web_search");
    ledger.recordToolResult({ id: "c1", name: "web_search", ok: true, elapsedMs: 812 });
    ledger.recordToolStart("c2", "web_fetch");

    const status = createHarnessStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getTools: () => [tool("harness_status")],
      getRunActivity: () => ledger.snapshot(),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      thisRun: {
        observed: true,
        protocol: "omega-chat-run-activity/v0",
        turnsStarted: 1,
        toolCallsStarted: 2,
        toolCallsSettled: 1,
        toolCallsFailed: 0,
        inFlightTools: ["web_fetch"],
        current: {
          turn: 1,
          state: "running",
          request: "what's the weather in Delhi",
          tools: [{ name: "web_search", ok: true, elapsedMs: 812 }],
        },
      },
    });
    // The model is told, in one line it cannot miss, what this session is doing right now.
    expect(JSON.stringify(out)).toContain("Turn 1 is running right now");
    expect(JSON.stringify(out)).toContain("waiting on web_fetch");
    expect(status.description).toContain("thisRun");
  });

  it("says the run ledger is unavailable rather than implying nothing happened", () => {
    const status = createHarnessStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getTools: () => [tool("harness_status")],
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({ thisRun: { observed: false } });
    expect(JSON.stringify(out)).toContain("does not report live run activity");
  });
});
