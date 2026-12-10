import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createFrameworkStatusTool } from "./framework-status-tool.js";
import { frameworkStatusReceipt } from "./framework-status/receipts.js";
import {
  CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
  type ChatRuntimeCapabilityManifest,
  type ChatRuntimeOrganManifest,
} from "./omega-runtime.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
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

function runtimeManifest(
  organOverrides: Partial<ChatRuntimeOrganManifest>,
  tools: readonly string[],
): ChatRuntimeCapabilityManifest {
  return {
    protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
    organs: {
      contextManager: true,
      metacognition: true,
      curiosity: true,
      toolSkill: true,
      embodiedToolLoop: true,
      foraging: true,
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      contextRot: true,
      toolForgeEngine: true,
      ...organOverrides,
    },
    tools,
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "framework runtime organ integration",
      signalCount: 2,
      signals: [
        "frontier autonomous chat-system work",
        "recursive self-improvement and runtime tool forge",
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
          complexitySignals: ["framework runtime organ workstream", "RSI loop evidence"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 256,
          environmentCapabilities: ["framework/runtime organs", "causal attribution", "tool forge"],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
    },
  };
}

describe("framework_status tool", () => {
  it("returns framework organ, forge, RSI, trace, and safe command posture without running organs", () => {
    const status = createFrameworkStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("tool_search"),
        tool("forge_tool", false),
        tool("improve_tool", false),
        tool("framework_status"),
        tool("workflow_status"),
      ],
      getLastRunId: () => "run-1",
      getLastTraceEvents: () => 7,
      getLastWorkflowReceipt: workflowReceipt,
      getFlags: () => ({
        learningEnabled: true,
        rsiEnabled: true,
        flagshipOrgans: true,
        forgeEnabled: true,
        preactionDeny: true,
        whyAvailable: true,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-framework-status-tool/v0",
      capability: "framework/runtime-organ status",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: {
        id: "fixture-model",
        providerId: "fixture",
      },
      runtimeOrgans: {
        flagship: {
          enabled: true,
          organs: {
            contextManager: true,
            metacognition: true,
            curiosity: true,
            toolSkill: true,
            embodiedToolLoop: true,
            foraging: true,
          },
          leanMode: false,
        },
        recursiveSelfImprovement: {
          enabled: true,
          optInFlag: "--rsi",
          persistsAgentSpec: true,
        },
        toolForge: {
          enabled: true,
          visibleTools: ["forge_tool", "improve_tool"],
          optInFlag: "--forge-tools",
          adoptionModel: "test-gated: forge_tool writes, self-tests, and adopts only passing tools",
        },
        causalAttribution: {
          enabled: true,
          command: "/why --json",
          lastRunId: "run-1",
          lastTraceEvents: 7,
        },
        deterministicEval: {
          enabled: true,
          modelTurn: false,
        },
      },
      safety: {
        readOnly: true,
        startsModelTurn: false,
        startsForge: false,
        forgesTools: false,
        runsEval: false,
        liveNetwork: false,
        preactionDeny: true,
      },
      tools: {
        total: 5,
        statusOrgans: ["framework_status", "workflow_status"],
        forgeTools: ["forge_tool", "improve_tool"],
        hasToolSearch: true,
      },
      latestWorkflow: {
        present: true,
        routeMode: "organism",
        source: "classifier",
        classifier: {
          route: "organism",
          signalCount: 2,
          signals: [
            "frontier autonomous chat-system work",
            "recursive self-improvement and runtime tool forge",
          ],
          suggestedTool: "run_task_tree",
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          ok: true,
          phase: "drive",
          planningContext: {
            summary: expect.stringContaining("workstream contract:"),
            planningIntent: "organism_entry",
            complexitySignalCount: 2,
            complexitySignals: ["framework runtime organ workstream", "RSI loop evidence"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 256,
            environmentCapabilities: ["framework/runtime organs", "causal attribution", "tool forge"],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        frameworkEvidence: {
          workflowSignals: expect.arrayContaining([
            "recursive self-improvement and runtime tool forge",
            "framework runtime organ workstream",
            "RSI loop evidence",
            "framework/runtime organs",
            "causal attribution",
            "tool forge",
          ]),
          planningContextMentionsFramework: true,
          currentFlagshipOrgansEnabled: true,
          currentRsiEnabled: true,
          currentForgeEnabled: true,
          currentWhyAvailable: true,
          currentLastRunId: "run-1",
          currentLastTraceEvents: 7,
          contentIncluded: false,
        },
      },
      commands: {
        framework: "/framework --json",
        forge: "/forge --json",
        why: "/why --json",
        eval: "/eval contains <text> --json",
      },
    });
  });

  it("is read-only and honest when forge, RSI, and traces are unavailable", () => {
    const status = createFrameworkStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [tool("framework_status")],
      getFlags: () => ({
        flagshipOrgans: false,
        forgeEnabled: false,
        rsiEnabled: false,
        whyAvailable: false,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(status.name).toBe("framework_status");
    expect(status.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
    expect(out).toMatchObject({
      runtimeOrgans: {
        flagship: {
          enabled: false,
          leanMode: true,
        },
        toolForge: {
          enabled: false,
          visibleTools: [],
          howToEnable: "restart with: omega chat --forge-tools",
        },
        causalAttribution: {
          enabled: false,
          lastRunId: null,
          lastTraceEvents: 0,
        },
      },
    });
    expect(JSON.stringify(out)).toContain("Forge is disabled");
    expect(JSON.stringify(out)).toContain("RSI is off");
  });

  it("fails closed when the constructed runtime/tool manifest is partial", () => {
    // improve_tool without forge_tool: no forge control is offered, so the forge reads as off.
    const tools = [tool("framework_status"), tool("improve_tool", false)];
    const out = frameworkStatusReceipt({
      workspaceRoot: "/workspace",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: "fixture-model",
      providerId: "fixture",
      tools,
      lastTraceEvents: 0,
      flags: {
        flagshipOrgans: true,
        forgeEnabled: true,
      },
      runtimeManifest: runtimeManifest({
        metacognition: false,
        foraging: false,
        embodiedCuriosity: false,
        contextRot: false,
      }, tools.map((entry) => entry.name)),
    }) as Record<string, unknown>;

    expect(out).toMatchObject({
      runtimeOrgans: {
        manifest: {
          available: true,
          protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
        },
        flagship: {
          enabled: false,
          partial: true,
          leanMode: false,
          organs: {
            contextManager: true,
            metacognition: false,
            foraging: false,
            pressure: true,
            embodiment: true,
            embodiedCuriosity: false,
          },
        },
        contextRot: { enabled: false },
        pressure: { enabled: true },
        embodiedCuriosity: {
          enabled: false,
          embodimentEnabled: true,
        },
        toolForge: {
          enabled: false,
          visibleTools: ["improve_tool"],
        },
      },
      tools: {
        total: 2,
        forgeTools: ["improve_tool"],
      },
    });
  });

  it("reports the forge enabled with forge_tool alone: a forge that cannot repair offers no improve_tool (omega chat, omega code-worker)", () => {
    const tools = [tool("framework_status"), tool("forge_tool", false)];
    const out = frameworkStatusReceipt({
      workspaceRoot: "/workspace",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: "fixture-model",
      providerId: "fixture",
      tools,
      lastTraceEvents: 0,
      flags: { forgeEnabled: true },
      runtimeManifest: runtimeManifest({}, tools.map((entry) => entry.name)),
    }) as Record<string, unknown>;
    expect(out).toMatchObject({
      runtimeOrgans: { toolForge: { enabled: true, visibleTools: ["forge_tool"], howToEnable: null } },
      tools: { forgeTools: ["forge_tool"] },
    });
    expect(JSON.stringify(out)).not.toContain("Forge is disabled");
  });
});
