import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "@omega/core";
import { createComponentStatusTool } from "./component-status-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function tool(name: string, readOnly = true): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly,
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
      reason: "component release integration",
      signalCount: 2,
      signals: [
        "frontier autonomous chat-system work",
        "component/release audit and local wiring",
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
          complexitySignals: ["component workstream", "release readiness evidence"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 192,
          environmentCapabilities: ["component/release audit", "local wiring routes", "full-stack chat integration"],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
    },
  };
}

describe("component_status tool", () => {
  it("returns the local component release inventory and current model-callable tools", () => {
    const tools = [
      tool("tool_search"),
      tool("realtime_status"),
      tool("safety_status"),
      tool("component_status"),
      tool("run_task_tree", false),
    ];
    const componentTool = createComponentStatusTool({
      getTools: () => tools,
      getLastWorkflowReceipt: workflowReceipt,
    });

    const out = componentTool.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-component-status-tool/v0",
      capability: "component/release audit",
      release: {
        protocol: "omega-chat-m1-component-release-manifest/v0",
        status: "ready",
        ownerRoute: "/components --json",
        coverage: {
          total: 9,
          versioned: 9,
          ready: 9,
          needsAction: 0,
          missingDefinitions: 0,
          missingRouteGroups: 0,
        },
        commandRegistrationProof: {
          status: "ready",
          missing: 0,
          missingCommands: [],
        },
        focusedTestProof: {
          status: "ready",
          readyComponents: 9,
          totalComponents: 9,
        },
      },
      localWiring: {
        status: "ready",
        requiredAreas: 10,
        wired: 10,
        needsAction: 0,
        areas: expect.arrayContaining([
          expect.objectContaining({
            id: "tools-mcp",
            mode: "manual-receipt",
            commands: expect.arrayContaining(["/capabilities --json"]),
          }),
          expect.objectContaining({
            id: "society-team-subagents",
            mode: "guarded-action",
          }),
          expect.objectContaining({
            id: "permissions-safety",
            commands: expect.arrayContaining(["/permissions --json"]),
          }),
        ]),
        backendBoundaries: expect.arrayContaining([
          expect.objectContaining({
            id: "messaging-app-delivery",
            defaultSurface: "hidden",
          }),
        ]),
      },
      modelTools: {
        total: 5,
        readOnly: 4,
        writesOrActs: 1,
        names: ["component_status", "realtime_status", "run_task_tree", "safety_status", "tool_search"],
        statusOrgans: ["component_status", "realtime_status", "safety_status"],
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
            "component/release audit and local wiring",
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
            complexitySignals: ["component workstream", "release readiness evidence"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 192,
            environmentCapabilities: ["component/release audit", "local wiring routes", "full-stack chat integration"],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        componentEvidence: {
          workflowSignals: expect.arrayContaining([
            "component/release audit and local wiring",
            "component workstream",
            "release readiness evidence",
            "component/release audit",
            "local wiring routes",
            "full-stack chat integration",
          ]),
          planningContextMentionsComponents: true,
          currentReleaseStatus: "ready",
          currentReleaseCoverage: {
            ready: 9,
            total: 9,
          },
          currentLocalWiringStatus: "ready",
          currentLocalWiring: {
            wired: 10,
            required: 10,
          },
          currentStatusOrgans: ["component_status", "realtime_status", "safety_status"],
          contentIncluded: false,
        },
      },
      commands: {
        components: "/components --json",
        capabilities: "/capabilities --json",
      },
      nextActions: [
        "Component release and local wiring are ready; ground full-stack chat integration claims in component_status and focused receipts.",
      ],
      safety: {
        readOnly: true,
        noImplicitNetwork: true,
        runsCommands: false,
        writes: false,
      },
    });
  });

  it("is advertised as read-only local component posture", () => {
    const componentTool = createComponentStatusTool({ getTools: () => [] });

    expect(componentTool.name).toBe("component_status");
    expect(componentTool.description).toContain("component/release inventory");
    expect(componentTool.annotations).toMatchObject({
      readOnly: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });
});
