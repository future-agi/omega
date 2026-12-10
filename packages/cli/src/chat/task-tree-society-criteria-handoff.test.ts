import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, type ChatTaskPlanNode } from "./task-tree-tool.js";

describe("task-tree society criteria handoff", () => {
  it("carries every typed node criterion through the actual delegate, charter and native planner", async () => {
    const seen: string[] = [];
    const criteria = Array.from({ length: 13 }, (_, i) => `Criterion ${i}: ${"preserve exact evidence wording; ".repeat(8)}END_${i}`);
    const node: ChatTaskPlanNode = { id: "capabilities", title: "Map capability stack", objective: "Map current capability evidence.",
      role: "memory_steward", lane: "society", dependsOn: [], successCriteria: criteria, expectedEvidence: ["Observed source references"] };
    const before = structuredClone(node);
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", reasoningEffort: "medium", tokenSource: async () => "fixture-token",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const prompt = body.contents[0].parts[0].text as string;
        if (prompt.startsWith("Task instruction:")) seen.push(prompt);
        const text = prompt.startsWith("Task instruction:")
          ? JSON.stringify({ mode: "society", rationale: "Separate sources and conclusion", subtasks: [
              { id: "subtask-1", objective: "Gather source references", role: "explore", dependsOn: [], successCriterion: "Evidence recorded" },
              { id: "subtask-2", objective: "Write the conclusion", role: "package", dependsOn: ["subtask-1"], successCriterion: "Conclusion recorded" },
            ] })
          : "Evidence recorded. Conclusion recorded.";
        return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
      },
    });
    const autonomy = createChatAutonomyTools({ provider, createSocietyMemberRunner: () => async () => "Evidence recorded. Conclusion recorded." });
    autonomy.attachBackgroundRuntime({ getBackgroundTasks: () => [], waitForRunningBackgroundTasks: async () => {}, prepareMergeTask: (id) => ({ id }),
      startBackgroundTaskFromTool: async () => ({ ok: true, id: "unused" }),
      recordTaskTreeNodeArtifact: async () => ({ ok: true, taskId: "fixture-task", artifactId: "fixture-artifact", inspectCommand: "/task fixture-task" }),
    });
    await autonomy.tools.find((tool) => tool.name === "run_task_tree_society")!.execute({
      dispatch: { ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL, planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
        mode: "tree", task: "Root task text is context, not a replacement criterion", rationale: "Inspect the requested capability node", startedCount: 0, nodes: JSON.parse(JSON.stringify([node])) },
      nodeId: node.id, depth: 0, roles: ["researcher", "integrator"],
    }, {} as never);
    expect(seen).toHaveLength(1);
    const line = seen[0]!.split("\n").find((text) => text.startsWith("Assigned society success criteria (all required): "));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("Assigned society success criteria (all required): ".length))).toEqual(criteria);
    expect(node).toEqual(before);
  });
});
