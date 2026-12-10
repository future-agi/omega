import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRealtimeStatusTool } from "./realtime-status-tool.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const attachment: ChatSessionRealtimeAttachment = {
  sessionId: "rt-attached",
  serverUrl: "http://127.0.0.1:8787",
  attachedAt: "2026-06-30T00:00:00.000Z",
  source: "operator",
};

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "realtime session continuity",
      signalCount: 2,
      signals: [
        "frontier autonomous chat-system work",
        "realtime/session continuity",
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
          complexitySignals: ["realtime session continuity", "notification receipt readiness"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 205,
          environmentCapabilities: [
            "realtime/session continuity",
            "notification receipts",
            "long-running task continuation",
          ],
          workstreamContract: organismEntryWorkstreamContract(),
        },
      },
    },
  };
}

describe("realtime_status tool", () => {
  it("returns passive realtime posture without live network probes", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-realtime-tool-"));
    let fetchCalls = 0;
    const tool = createRealtimeStatusTool({
      workspaceRoot,
      getProjectId: () => "project",
      getSessionId: () => "chat-session",
      getAgentId: () => "omega-chat",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture-provider",
      getAttachment: () => undefined,
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("unexpected network call");
      }) as typeof fetch,
    });

    const out = await tool.execute({}, {} as never) as Record<string, unknown>;

    expect(fetchCalls).toBe(0);
    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-realtime-status-tool/v0",
      capability: "realtime/session continuity",
      realtime: {
        chatSessionId: "chat-session",
        projectId: "project",
        serverSource: "none",
        attached: false,
        notificationReceipt: {
          mode: "passive",
          requested: false,
        },
      },
      commands: {
        status: "/realtime --json",
        liveProbe: "/realtime --live --json",
      },
      nextActions: [
        "No realtime session is attached; do not claim live session continuity until /realtime attach or a restored attachment proves it.",
        "Personal realtime process state is not visible; do not claim background live-session supervision from realtime_status.",
        "Notification receipt follow-up is not requested; do not claim autonomous notification continuation from realtime_status.",
      ],
      safety: {
        noImplicitNetwork: true,
        liveNetwork: false,
        writes: false,
      },
    });
  });

  it("surfaces restored realtime attachments and prepared inspection commands", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-realtime-tool-attached-"));
    const tool = createRealtimeStatusTool({
      workspaceRoot,
      getProjectId: () => "project",
      getSessionId: () => "chat-session",
      getAgentId: () => "omega-chat",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture-provider",
      getAttachment: () => attachment,
      getLastWorkflowReceipt: workflowReceipt,
    });

    const out = await tool.execute({ sessionId: "rt-attached" }, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      realtime: {
        serverSource: "attachment",
        serverUrl: "http://127.0.0.1:8787",
        attached: true,
        attachedSessionId: "rt-attached",
        requestedSessionId: "rt-attached",
        notificationReceipt: {
          attachedSessionId: "rt-attached",
        },
      },
      commands: {
        liveProbe: "/realtime --live --json",
        attach: "/realtime attach rt-attached --server http://127.0.0.1:8787 --json",
      },
      nextActions: [
        "Personal realtime process state is not visible; do not claim background live-session supervision from realtime_status.",
        "Notification receipt follow-up is not requested; do not claim autonomous notification continuation from realtime_status.",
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
            "realtime/session continuity",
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
            complexitySignals: ["realtime session continuity", "notification receipt readiness"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 205,
            environmentCapabilities: [
              "realtime/session continuity",
              "notification receipts",
              "long-running task continuation",
            ],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        realtimeEvidence: {
          workflowSignals: expect.arrayContaining([
            "realtime/session continuity",
            "realtime session continuity",
            "notification receipt readiness",
            "notification receipts",
            "long-running task continuation",
          ]),
          planningContextMentionsRealtime: true,
          currentAttached: true,
          currentAttachedSessionId: "rt-attached",
          currentRequestedSessionId: "rt-attached",
          currentServerSource: "attachment",
          currentPersonalProcessVisible: false,
          currentNotificationReceiptRequested: false,
          currentNotificationReceiptStatus: "ready",
          contentIncluded: false,
        },
      },
    });
  });

  it("is advertised as a read-only local realtime/session-continuity organ", () => {
    const tool = createRealtimeStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project",
      getSessionId: () => "chat-session",
      getAgentId: () => "omega-chat",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture-provider",
      getAttachment: () => undefined,
    });

    expect(tool.name).toBe("realtime_status");
    expect(tool.description).toContain("realtime/session-continuity");
    expect(tool.annotations).toMatchObject({
      readOnly: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });
});
