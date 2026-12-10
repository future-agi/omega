import { describe, expect, it, vi } from "vitest";
import {
  createOmega, InMemoryDurableRunStore, InMemoryMemoryStore,
  type AgentSpec, type ModelProvider, type ModelUsage, type ToolDefinition,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// The first lane remains in a tool after its first model response. Releasing only when
// its run settles would deadlock the second lane here; dropping usage loses the two receipts.
describe("background first-response callback composition", () => {
  it("releases the next lane before the first run settles and forwards each response once", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let inTool = false;
    let askedTool = false;
    const calls: string[] = [];
    const usage: Array<ModelUsage | undefined> = [];
    const provider: ModelProvider = {
      id: "composed-callback-fixture", supports: ["text"],
      async generate(request) {
        const text = request.messages.map((m) => typeof m.content === "string" ? m.content : "").join("\n");
        const task = /Task: (.+)/.exec(text)?.[1] ?? "unknown";
        calls.push(task);
        if (task === "lane-a" && !askedTool) {
          askedTool = true;
          return { content: "", toolCalls: [{ id: "hold", name: "read_file", arguments: {} }], usage: { inputTokens: 7, outputTokens: 3 } };
        }
        return { content: `artifact for ${task}`, usage: { inputTokens: 11, outputTokens: 5 } };
      },
    };
    const tool: ToolDefinition = {
      name: "read_file", description: "Read the deterministic held fixture.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, risk: "low", provenance: { kind: "local" } },
      async execute() { inTool = true; await held; return { content: "fixture" }; },
    };
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [tool] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "chat", name: "Chat", instructions: "fixture", model: provider.id, tools: [tool.name] };
    const sessionRecord = await sessionStore.create({ agent, input: { input: "", sessionId: "callbacks", workspaceId: "project" }, metadata: { chatSessionId: "callbacks", projectId: "project" } });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app, provider, memory, tools: [tool], io: {}, isTty: false, json: true,
      sessionStore, sessionRecord, sessionId: "callbacks", projectId: "project", workspaceRoot: process.cwd(),
      getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [],
      sleep: () => new Promise<void>(() => {}), onLaneUsage: (value) => { usage.push(value); },
      subagents: [{ id: "researcher", name: "Researcher", scope: "read-only", instructions: "Inspect only." }],
      worktreeSweepFs: { listCandidates: () => [], directorySizeBytes: () => 0, removeDirectory: () => {} },
    });
    try {
      const first = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "lane-a" });
      expect(first.ok).toBe(true);
      await vi.waitFor(() => expect(inTool).toBe(true));
      const second = await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: "lane-b" });
      expect(second.ok).toBe(true);
      await vi.waitFor(() => expect(runtime.tasks.find((t) => t.id === second.id)?.status).toBe("done"));
      expect(runtime.tasks.find((t) => t.id === first.id)?.status).toBe("running");
      expect(calls).toEqual(["lane-a", "lane-b"]);
      expect(usage).toEqual([{ inputTokens: 7, outputTokens: 3 }, { inputTokens: 11, outputTokens: 5 }]);
      release();
      await vi.waitFor(() => expect(runtime.tasks.find((t) => t.id === first.id)?.status).toBe("done"));
      expect(calls).toEqual(["lane-a", "lane-b", "lane-a"]);
      expect(usage).toEqual([{ inputTokens: 7, outputTokens: 3 }, { inputTokens: 11, outputTokens: 5 }, { inputTokens: 11, outputTokens: 5 }]);
    } finally {
      release();
      await Promise.allSettled(runtime.tasks.map((t) => t.promise));
    }
  });
});
