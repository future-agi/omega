import { InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createMemoryStatusTool } from "./memory-status-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { SocietyBrain } from "../society/brain.js";

const PROJECT_ID = "project-alpha";
const SESSION_ID = "session-1";
const AGENT_ID = "omega-chat";

class CountingMemoryStore implements MemoryStore {
  readonly inner = new InMemoryMemoryStore();
  lists = 0;
  searches = 0;
  deletes = 0;

  async put(record: Parameters<MemoryStore["put"]>[0], opts?: Parameters<MemoryStore["put"]>[1]): ReturnType<MemoryStore["put"]> {
    return this.inner.put(record, opts);
  }

  async search(query: Parameters<MemoryStore["search"]>[0]): ReturnType<MemoryStore["search"]> {
    this.searches += 1;
    return this.inner.search(query);
  }

  async list(scope?: Parameters<MemoryStore["list"]>[0]): ReturnType<MemoryStore["list"]> {
    this.lists += 1;
    return this.inner.list(scope);
  }

  async delete(id: string, opts?: Parameters<MemoryStore["delete"]>[1]): ReturnType<MemoryStore["delete"]> {
    this.deletes += 1;
    return this.inner.delete(id, opts);
  }
}

function brain(): SocietyBrain {
  return {
    dir: "/tmp/omega-brain",
    shared: true,
    async recall() {
      return { insights: [], verifiedSolutions: [], decompositions: [], toolNames: [] };
    },
    async contribute() {
      return { written: false, reason: "test" };
    },
  };
}

describe("memory_status tool", () => {
  it("returns passive scoped memory posture without reading content through search/delete paths", async () => {
    const store = new CountingMemoryStore();
    const learned = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer reusable memory receipts",
      tags: ["convention", "learned"],
      importance: 0.8,
      metadata: { learned: true },
    });
    await store.put({
      scope: "session",
      sessionId: SESSION_ID,
      content: "session-only detail should not be copied into the status receipt",
      tags: ["note"],
      importance: 0.4,
    });
    await store.put({
      scope: "workspace",
      workspaceId: "project-beta",
      agentId: AGENT_ID,
      content: "other project should not count",
      tags: ["note"],
      importance: 0.2,
    });

    const tool = createMemoryStatusTool({
      memory: store,
      getProjectId: () => PROJECT_ID,
      getSessionId: () => SESSION_ID,
      getAgentId: () => AGENT_ID,
      getBrain: brain,
      getLastWorkflowReceipt: () => ({
        protocol: "omega-chat-workflow-turn-receipt/v0",
        routeMode: "organism",
        source: "classifier",
        classifier: {
          route: "organism",
          reason: "memory integration",
          signalCount: 2,
          signals: ["memory, tool, MCP, platform, or society integration", "frontier"],
          suggestedTool: "run_task_tree",
        },
        routeControl: true,
        execution: {
          modelTurn: true,
          suggestedTool: "run_task_tree",
          organismStatus: {
            toolCalled: true,
            toolName: "organism_status",
            resultId: "organism-status",
            ok: true,
            fullCapabilityVisible: false,
            statusOrgansReady: false,
            missingStatusOrgans: ["realtime_status"],
            nextActions: [
              "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
            ],
          },
          taskTree: {
            expected: true,
            toolCalled: true,
            toolName: "run_task_tree",
            ok: true,
            phase: "drive",
            planningContext: {
              planningIntent: "organism_entry",
              complexitySignalCount: 1,
              complexitySignals: ["memory workstream"],
              environmentSnapshotPresent: true,
              environmentSnapshotChars: 180,
              environmentCapabilities: ["memory", "society/direct synthesis"],
              workstreamContract: organismEntryWorkstreamContract(),
            },
          },
        },
      }),
    });

    const out = await tool.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-memory-status-tool/v0",
      capability: "memory/learning status",
      memory: {
        recordCount: 2,
        learnedCount: 1,
        scopes: {
          counts: {
            workspace: 1,
            session: 1,
          },
          projectId: PROJECT_ID,
          sessionId: SESSION_ID,
          isolation: "fail-closed",
        },
        capabilities: {
          searchSupported: true,
          rollbackSupported: true,
          safety: {
            noSecretReads: true,
            noModelTurn: true,
            noNetwork: true,
          },
        },
        recentRecords: expect.arrayContaining([
          expect.objectContaining({
            id: learned.id,
            scope: "workspace",
            learned: true,
            contentIncluded: false,
          }),
        ]),
      },
      sharedBrain: {
        attached: true,
        dir: "/tmp/omega-brain",
        shared: true,
        recallAvailable: true,
        contributeAvailable: true,
        contentIncluded: false,
      },
      latestWorkflow: {
        present: true,
        routeMode: "organism",
        classifier: {
          route: "organism",
          signalCount: 2,
          suggestedTool: "run_task_tree",
        },
        organismStatus: {
          fullCapabilityVisible: false,
          statusOrgansReady: false,
          missingStatusOrgans: ["realtime_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
          ],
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
            complexitySignalCount: 1,
            complexitySignals: ["memory workstream"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 180,
            environmentCapabilities: ["memory", "society/direct synthesis"],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        memoryEvidence: {
          workflowSignals: expect.arrayContaining([
            "memory, tool, MCP, platform, or society integration",
            "memory workstream",
            "memory",
          ]),
          planningContextMentionsMemory: true,
          sharedBrainAvailableInReceipt: true,
          contentIncluded: false,
        },
      },
      commands: {
        memory: "/memory --json",
        search: "/memory search <query> --json",
        recallTool: "recall",
      },
      nextActions: [
        "Use recall before claiming remembered project/session context; memory_status reports posture and record metadata only.",
      ],
      safety: {
        readOnly: true,
        noImplicitNetwork: true,
        writes: false,
        searchesMemory: false,
        deletesMemory: false,
        contentIncluded: false,
      },
    });
    expect(JSON.stringify(out)).not.toContain("prefer reusable memory receipts");
    expect(JSON.stringify(out)).not.toContain("session-only detail");
    expect(JSON.stringify(out)).not.toContain("other project");
    expect(store.lists).toBe(1);
    expect(store.searches).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("is advertised as read-only local memory posture", () => {
    const tool = createMemoryStatusTool({
      memory: new InMemoryMemoryStore(),
      getProjectId: () => PROJECT_ID,
      getSessionId: () => SESSION_ID,
      getAgentId: () => AGENT_ID,
    });

    expect(tool.name).toBe("memory_status");
    expect(tool.description).toContain("memory storage status");
    expect(tool.annotations).toMatchObject({
      readOnly: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });
});
