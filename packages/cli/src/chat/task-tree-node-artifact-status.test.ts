import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmega, InMemoryDurableRunStore, InMemoryMemoryStore, type AgentSpec, type ModelProvider } from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { dependencyBlocker, taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { taskTreeNodeArtifactCompleted, taskTreeNodeArtifactPersisted, type TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const node = { id: "review", title: "Review", role: "critic" as const, lane: "society" as const,
  objective: "Review supplied evidence", dependsOn: [], successCriteria: ["Completed decision"], expectedEvidence: ["Decision"] };

describe("task-tree artifact completion authority", () => {
  it("persists a failed artifact without completing dependencies or exposing a merge, then accepts a later completed attempt", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-artifact-status-"));
    try {
      const provider: ModelProvider = { id: "artifact-status", supports: ["text"], generate: async () => ({ content: "unused" }) };
      const memory = new InMemoryMemoryStore();
      const app = createOmega({ providers: [provider], memory, tools: [] });
      const store = new InMemoryDurableRunStore();
      const agent: AgentSpec = { id: "chat", name: "Chat", model: provider.id, instructions: "Fixture" };
      const record = await store.create({ agent, input: { input: "", sessionId: "artifact-status" } });
      const runtime = await createChatBackgroundRuntime({ browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [],
        io: { stdout: { write: () => true } }, isTty: false, json: false, sessionStore: store,
        sessionRecord: record, sessionId: "artifact-status", projectId: "fixture", workspaceRoot,
        getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], subagents: [], sleep: async () => {} });
      const input: TaskTreeNodeArtifactInput = { source: "task_tree_elastic", rootTask: "inspect", node,
        prompt: "LARGE CONTROL PREFIX ".repeat(200), result: { text: "actual producer evidence" }, status: "failed", error: "deadline" };
      const failed = await runtime.recordTaskTreeNodeArtifact(input);
      expect(taskTreeNodeArtifactPersisted(failed)).toBe(true);
      expect(taskTreeNodeArtifactCompleted(failed)).toBe(false);
      expect(failed).toMatchObject({ ok: true, status: "failed", reason: "deadline" });
      const restored = restoreBackgroundTaskRecords((await store.get(record.id))!);
      expect(restored[0]).toMatchObject({ status: "failed", error: "deadline" });
      const dependent = { ...node, id: "integrate", dependsOn: ["review"] };
      const evidence = taskTreeEvidenceForRoot(restored.map((task) => ({ ...task, promise: Promise.resolve() })), "inspect");
      expect(dependencyBlocker(dependent, evidence)).toBe("dependency_failed");
      expect(evidence.get("review")?.summary).toContain("actual producer evidence");
      expect(runtime.prepareMergeTask(failed.taskId!)).not.toHaveProperty("prompt");
      const { error: _error, ...completeInput } = input;
      const complete = await runtime.recordTaskTreeNodeArtifact({ ...completeInput, status: "done" });
      expect(taskTreeNodeArtifactCompleted(complete)).toBe(true);
      expect(complete.taskId).not.toBe(failed.taskId);
      expect(runtime.prepareMergeTask(complete.taskId!)).toHaveProperty("prompt");
      expect(dependencyBlocker(dependent, taskTreeEvidenceForRoot(runtime.tasks, "inspect"))).toBeUndefined();
    } finally { rmSync(workspaceRoot, { recursive: true, force: true }); }
  });
});
