import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, OmegaRuntime, type AgentSpec } from "./index.js";

const agent: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true }
};

describe("automatic memory writes carry the run's tenant ids", () => {
  it("stamps orgId and workspaceId on both automatic session records", async () => {
    const memory = new InMemoryMemoryStore();
    const runtime = new OmegaRuntime({ memory });

    const output = await runtime.run(agent, {
      input: "My order is A-1042.",
      sessionId: "chat-7",
      userId: "user-1",
      orgId: "org-acme",
      workspaceId: "ws-support"
    });

    expect(output.memoriesWritten).toHaveLength(2);
    for (const record of output.memoriesWritten) {
      expect(record).toMatchObject({ scope: "session", sessionId: "chat-7", orgId: "org-acme", workspaceId: "ws-support" });
    }
  });

  it("the next turn of the same session still recalls them", async () => {
    const memory = new InMemoryMemoryStore();
    const runtime = new OmegaRuntime({ memory });
    const identity = { sessionId: "chat-8", userId: "user-1", orgId: "org-acme", workspaceId: "ws-support" };

    await runtime.run(agent, { input: "My order is A-1042.", ...identity });
    const second = await runtime.run(agent, { input: "Which order did I mention?", ...identity });

    expect((second.memoriesRecalled ?? []).some((record) => String(record.content).includes("A-1042"))).toBe(true);
  });

  it("adds no tenant ids when the run has none", async () => {
    const output = await new OmegaRuntime().run(agent, { input: "hi", sessionId: "chat-9" });

    for (const record of output.memoriesWritten) {
      expect(record).not.toHaveProperty("orgId");
      expect(record).not.toHaveProperty("workspaceId");
    }
  });
});
