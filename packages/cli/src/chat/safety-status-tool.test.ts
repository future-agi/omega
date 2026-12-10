import { describe, expect, it } from "vitest";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createSafetyStatusTool } from "./safety-status-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "autonomous task safety gates",
      signalCount: 2,
      signals: [
        "frontier autonomous chat-system work",
        "scheduling and safety posture",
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
          complexitySignals: ["approval-gated continuation", "merge review gate"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 210,
          environmentCapabilities: [
            "scheduling and safety",
            "sandbox permission controls",
            "background merge gate",
          ],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
    },
  };
}

describe("safety_status tool", () => {
  it("returns passive approval and sandbox posture without mutating state", () => {
    const state = createDefaultChatOperatorState();
    const tool = createSafetyStatusTool({
      workspaceRoot: "/workspace",
      getOperatorState: () => state,
    });

    const out = tool.execute({}, {} as never) as Record<string, unknown>;

    expect(state.approvedCommandPrefixes).toEqual([]);
    expect(state.extraReadDirs).toEqual([]);
    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-safety-status-tool/v0",
      capability: "approval/sandbox safety",
      permission: {
        mode: "default",
        sessionApprovedShellPrefixes: {
          count: 0,
          prefixes: [],
          sessionOnly: true,
          appliesTo: "terminal_exec",
        },
        autoApproval: {
          allActions: false,
          fileEdits: false,
          shellCommands: false,
          deletes: false,
          mutationsBlocked: false,
        },
      },
      sandbox: {
        mode: "local",
        workspaceRoot: "/workspace",
        writesConfinedToWorkspace: true,
        inheritEnv: false,
        deniedCommands: expect.arrayContaining(["rm", "sudo"]),
        forbiddenPaths: expect.arrayContaining([".env", ".omega"]),
        antiLeak: true,
      },
      gates: {
        fileWrite: "diff-review or confirmation required",
        fileDelete: "confirmation required or fail-closed",
      },
      commands: {
        permissions: "/permissions --json",
        sandbox: "/sandbox --json",
      },
      nextActions: [
        "Risky shell, file delete, and write/action tools still require Omega approval gates; do not claim they can run unattended.",
        "No session-approved shell prefixes are present; high-risk shell commands need explicit approval.",
        "No extra read roots are visible; do not claim access outside the workspace without sandbox read-root evidence.",
        "Merge isolated background work through the background merge gate before claiming final code integration.",
      ],
      safety: {
        readOnly: true,
        noImplicitNetwork: true,
        writes: false,
        mutatesApprovals: false,
        mutatesSandbox: false,
      },
    });
  });

  it("surfaces permission mode, session-approved prefixes, and read roots", () => {
    const state = createDefaultChatOperatorState();
    state.permissionMode = "plan";
    state.approvedCommandPrefixes.push("npm test");
    state.extraReadDirs.push("../shared");
    const tool = createSafetyStatusTool({
      workspaceRoot: "/workspace/project",
      getOperatorState: () => state,
      getConfiguredReadRoots: () => ["docs"],
      getLastWorkflowReceipt: workflowReceipt,
    });

    const out = tool.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      permission: {
        mode: "plan",
        sessionApprovedShellPrefixes: {
          count: 1,
          prefixes: ["npm test"],
        },
        autoApproval: {
          mutationsBlocked: true,
        },
      },
      sandbox: {
        configuredReadRoots: {
          count: 1,
          roots: ["/workspace/project/docs"],
          writeAccess: false,
        },
        extraReadRoots: {
          count: 1,
          roots: ["/workspace/shared"],
          sessionOnly: true,
          writeAccess: false,
        },
      },
      gates: {
        fileWrite: "blocked by plan mode",
        shell: "blocked by plan mode",
      },
      nextActions: [
        "Plan mode blocks mutations; do not start file edits, shell commands, schedules, or background merges until permissions change.",
        "Merge isolated background work through the background merge gate before claiming final code integration.",
      ],
      latestWorkflow: {
        present: true,
        routeMode: "organism",
        source: "classifier",
        classifier: {
          route: "organism",
          signalCount: 2,
          signals: [
            "frontier autonomous chat-system work",
            "scheduling and safety posture",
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
            complexitySignals: ["approval-gated continuation", "merge review gate"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 210,
            environmentCapabilities: [
              "scheduling and safety",
              "sandbox permission controls",
              "background merge gate",
            ],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        safetyEvidence: {
          workflowSignals: expect.arrayContaining([
            "scheduling and safety posture",
            "approval-gated continuation",
            "merge review gate",
            "scheduling and safety",
            "sandbox permission controls",
            "background merge gate",
          ]),
          planningContextMentionsSafety: true,
          currentPermissionMode: "plan",
          currentMutationsBlocked: true,
          currentApprovedPrefixCount: 1,
          currentConfiguredReadRootCount: 1,
          currentExtraReadRootCount: 1,
          scheduleTaskGate: "approval-gated future autonomous turn",
          backgroundMergeGate: "merge review required before isolated coder work is final",
          contentIncluded: false,
        },
      },
    });
  });

  it("is advertised as read-only local safety posture", () => {
    const tool = createSafetyStatusTool({
      workspaceRoot: "/workspace",
      getOperatorState: createDefaultChatOperatorState,
    });

    expect(tool.name).toBe("safety_status");
    expect(tool.description).toContain("approval and sandbox posture");
    expect(tool.annotations).toMatchObject({
      readOnly: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });
});
