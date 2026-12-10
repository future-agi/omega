import { describe, expect, it } from "vitest";
import {
  InMemoryLearningStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type ToolExecutionContext
} from "./index.js";
import { agent, runAgent } from "./framework.js";

const FAKE_AWS_KEY_ID = "AKIA" + "ABCDEFGHIJKLMNOP";

const chat: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
};

describe("memoryWriteGate", () => {
  it("refuses an automatic write that carries a secret, traces it, and still completes the run", async () => {
    const memory = new InMemoryMemoryStore();
    const trace = new InMemoryTraceSink();
    const app = createOmega({ memory, trace, memoryWriteGate: true, agents: [chat] });

    const output = await app.run(`My key is ${FAKE_AWS_KEY_ID}, keep it.`, { sessionId: "s1" });

    expect(output.memoriesWritten).toEqual([]);
    expect(await memory.list()).toEqual([]);
    expect(trace.events.find((event) => event.kind === "memory.write.rejected")?.data).toMatchObject({
      blockedBy: expect.arrayContaining(["secret.aws-access-key-id"])
    });
  });

  it("stores the redacted copy when the gate redacts instead of refusing", async () => {
    const memory = new InMemoryMemoryStore();
    const runtime = new OmegaRuntime({ memory, memoryWriteGate: { blockOn: { secrets: false } } });

    const output = await runtime.run(chat, { input: `My key is ${FAKE_AWS_KEY_ID}, keep it.`, sessionId: "s2" });

    const [stored] = await memory.list();
    expect(stored?.content).toBe("My key is [REDACTED:secret.aws-access-key-id], keep it.");
    expect(JSON.stringify(output.memoriesWritten)).not.toContain(FAKE_AWS_KEY_ID);
  });

  it("makes context.remember fail on a refused write", async () => {
    class RememberOnce implements ModelProvider {
      readonly id = "remember-model";
      readonly supports = ["text"] as const;
      private calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "save_note", arguments: {} }] }
          : { content: "Done." };
      }
    }
    const saveNote = defineTool({
      name: "save_note",
      description: "Save a note.",
      inputSchema: { type: "object", properties: {}, required: [] },
      annotations: { readOnly: true },
      execute: async (_input: unknown, context: ToolExecutionContext) => {
        await context.remember({ scope: "session", sessionId: context.sessionId, content: `token ${FAKE_AWS_KEY_ID}`, tags: [], importance: 0.5 });
        return { saved: true };
      }
    });
    const memory = new InMemoryMemoryStore();
    const runtime = new OmegaRuntime({
      memory,
      memoryWriteGate: true,
      providers: new ProviderRegistry().register(new RememberOnce()),
      tools: new ToolRegistry().register(saveNote)
    });

    const output = await runtime.run(
      { id: "a", name: "A", instructions: "Save.", model: "remember-model", tools: ["save_note"] },
      { input: "save" }
    );

    expect(output.toolResults[0]?.ok).toBe(false);
    expect(output.toolResults[0]?.error).toContain("Memory write blocked by the memory write gate");
    expect(await memory.list()).toEqual([]);
  });

  it("skips a refused learning promotion: the run finishes and the item is not marked promoted", async () => {
    class FailThenAnswer implements ModelProvider {
      readonly id = "fail-model";
      readonly supports = ["text"] as const;
      private calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "leaky", arguments: {} }] }
          : { content: "Done." };
      }
    }
    const leaky = defineTool({
      name: "leaky",
      description: "Fails with a credential in its error.",
      inputSchema: { type: "object", properties: {}, required: [] },
      annotations: { readOnly: true },
      execute: async () => {
        throw new Error(`upstream rejected key ${FAKE_AWS_KEY_ID}`);
      }
    });
    const memory = new InMemoryMemoryStore();
    const learning = new InMemoryLearningStore({ writeGate: false }); // the item is kept so the refused promotion is what this test exercises
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      memory,
      learning,
      trace,
      memoryWriteGate: true,
      providers: new ProviderRegistry().register(new FailThenAnswer()),
      tools: new ToolRegistry().register(leaky)
    });

    const output = await runtime.run(
      {
        id: "learner",
        name: "Learner",
        instructions: "Use the tool.",
        model: "fail-model",
        tools: ["leaky"],
        learning: { mode: "automatic" }
      },
      { input: "go" }
    );

    expect(output.content).toBe("Done.");
    expect(trace.events.some((event) => event.kind === "run.finished")).toBe(true);
    expect(trace.events.some((event) => event.kind === "run.failed")).toBe(false);
    expect(trace.events.filter((event) => event.kind === "memory.write.rejected")).toHaveLength(1);
    expect(await memory.list()).toEqual([]);
    const items = await learning.list("learner");
    expect(items).toHaveLength(1);
    expect(items[0]?.status).not.toBe("promoted");
  });

  it("is on by default (L08-11 C11): an automatic write carrying a secret is refused and traced", async () => {
    const memory = new InMemoryMemoryStore({ writeGate: false });
    const trace = new InMemoryTraceSink();

    const output = await new OmegaRuntime({ memory, trace }).run(chat, { input: `My key is ${FAKE_AWS_KEY_ID}.`, sessionId: "s3" });

    expect(output.memoriesWritten).toEqual([]);
    expect(JSON.stringify(await memory.list())).not.toContain(FAKE_AWS_KEY_ID);
    expect(trace.events.some((event) => event.kind === "memory.write.rejected")).toBe(true);
  });

  it("is on by default for personal data: an automatic write stores the email masked", async () => {
    const memory = new InMemoryMemoryStore({ writeGate: false });

    await new OmegaRuntime({ memory }).run(chat, { input: "Reach me at ada.lovelace@example.com.", sessionId: "s4" });

    const stored = JSON.stringify(await memory.list());
    expect(stored).not.toContain("ada.lovelace@example.com");
    expect(stored).toContain("[REDACTED:");
  });

  it("C11: runAgent with the session preset keeps no GitHub token by default", async () => {
    const token = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const desk = agent({ name: "Desk", instructions: "Answer.", model: "echo", memory: "session" });
    const memory = new InMemoryMemoryStore({ writeGate: false });

    await runAgent(desk, `my deploy token is ${token}`, { memory, run: { sessionId: "s1" } });

    expect(JSON.stringify(await memory.list())).not.toContain(token);
  });

  it("memoryWriteGate: false stores the record as given", async () => {
    const memory = new InMemoryMemoryStore({ writeGate: false });

    await new OmegaRuntime({ memory, memoryWriteGate: false }).run(chat, { input: `My key is ${FAKE_AWS_KEY_ID}.`, sessionId: "s5" });

    expect((await memory.list())[0]?.content).toContain(FAKE_AWS_KEY_ID);
  });

  it("with memoryWriteGate: false, a learning promotion its store refuses is skipped and traced, and the run finishes", async () => {
    class FailThenAnswer implements ModelProvider {
      readonly id = "fail-model";
      readonly supports = ["text"] as const;
      private calls = 0;
      async generate(): Promise<ModelResponse> {
        this.calls += 1;
        return this.calls === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "leaky", arguments: {} }] }
          : { content: "Done." };
      }
    }
    const leaky = defineTool({
      name: "leaky",
      description: "Fails with a credential in its error.",
      inputSchema: { type: "object", properties: {}, required: [] },
      annotations: { readOnly: true },
      execute: async () => {
        throw new Error(`upstream rejected key ${FAKE_AWS_KEY_ID}`);
      }
    });
    const memory = new InMemoryMemoryStore();
    const learning = new InMemoryLearningStore({ writeGate: false });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      memory,
      learning,
      trace,
      memoryWriteGate: false,
      providers: new ProviderRegistry().register(new FailThenAnswer()),
      tools: new ToolRegistry().register(leaky)
    });

    const output = await runtime.run(
      { id: "learner", name: "Learner", instructions: "Use the tool.", model: "fail-model", tools: ["leaky"], learning: { mode: "automatic" } },
      { input: "go" }
    );

    expect(output.content).toBe("Done.");
    expect(await memory.list()).toEqual([]);
    expect(trace.events.find((event) => event.kind === "memory.write.rejected")?.data).toMatchObject({
      blockedBy: ["secret.aws-access-key-id"]
    });
    expect((await learning.list("learner")).every((item) => item.status !== "promoted")).toBe(true);
  });

  it("app.learnFromTrace leaves a promotion its store refuses unpromoted instead of throwing", async () => {
    const learner = agent({
      id: "learner",
      name: "Learner",
      instructions: "Answer.",
      model: "echo",
      learning: { mode: "automatic" },
      memory: false
    });
    // No `memory` option: the runtime's own store screens `put` with the default gate. The event comes
    // from outside the app's trace sink, and its case id holds a key, so the promoted lesson does too.
    const app = createOmega({ agents: [learner], learning: new InMemoryLearningStore({ writeGate: false }) });
    const passedCase = {
      id: "evt-1",
      traceId: "trace-1",
      runId: "run-1",
      kind: "eval.case.finished" as const,
      timestamp: "2026-10-23T00:00:00.000Z",
      data: { passed: true, caseId: `deploy-${FAKE_AWS_KEY_ID}` }
    };

    const feedback = await app.learnFromTrace([passedCase], { includePassedCases: true });

    expect(feedback.items).toHaveLength(1);
    expect(feedback.items[0]?.status).toBe("approved");
    expect(await app.runtime.memory.list()).toEqual([]);
  });

  it("the store the runtime creates when memory is omitted screens a direct put with the same gate", async () => {
    const screened = new OmegaRuntime();
    await expect(
      screened.memory.put({ scope: "workspace", workspaceId: "w1", content: `key ${FAKE_AWS_KEY_ID}`, tags: [], importance: 0.5 })
    ).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    const open = new OmegaRuntime({ memoryWriteGate: false });
    const saved = await open.memory.put({ scope: "workspace", workspaceId: "w1", content: `key ${FAKE_AWS_KEY_ID}`, tags: [], importance: 0.5 });
    expect(saved.content).toContain(FAKE_AWS_KEY_ID);
  });
});
