import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, OmegaRuntime, type AgentSpec, type MemoryRecord } from "./index.js";

const agent: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Answer briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: false }
};

/** A store whose recall or write (or both) throws, to show the run keeps answering. */
class FlakyStore extends InMemoryMemoryStore {
  constructor(private readonly fail: { search?: boolean; put?: boolean }) {
    super();
  }
  override async search(...args: Parameters<InMemoryMemoryStore["search"]>) {
    if (this.fail.search) throw new Error("recall backend down");
    return super.search(...args);
  }
  override async put(...args: Parameters<InMemoryMemoryStore["put"]>): Promise<MemoryRecord> {
    if (this.fail.put) throw new Error("write backend down");
    return super.put(...args);
  }
}

describe("a run with memory enabled", () => {
  it("writes exactly one record per user turn with the content, scope, owner, session and agent", async () => {
    const memory = new InMemoryMemoryStore();
    const output = await new OmegaRuntime({ memory }).run(agent, { input: "My badge is 77-B.", sessionId: "s1", userId: "ada" });
    expect(output.memoriesWritten).toHaveLength(1);
    expect(output.memoriesWritten[0]).toMatchObject({
      scope: "session",
      content: "My badge is 77-B.",
      ownerId: "ada",
      sessionId: "s1",
      agentId: "assistant",
      tags: ["conversation"]
    });
    expect(output.memoriesWritten[0]!.id).toEqual(expect.any(String));
    const stored = await memory.search({ text: "badge", scopes: ["session"], sessionId: "s1", ownerId: "ada" });
    expect(stored.map((r) => r.record.id)).toContain(output.memoriesWritten[0]!.id);
  });

  it("two users on the same session id, run concurrently, each recall only their own fact", async () => {
    const memory = new InMemoryMemoryStore();
    const runtime = new OmegaRuntime({ memory });
    const seed = (userId: string, fact: string) => runtime.run(agent, { input: fact, sessionId: "shared", userId });
    await Promise.all([seed("ada", "Ada locker code is AAA-111."), seed("bob", "Bob locker code is BBB-222.")]);

    const [adaRun, bobRun] = await Promise.all([
      runtime.run(agent, { input: "What is my locker code?", sessionId: "shared", userId: "ada" }),
      runtime.run(agent, { input: "What is my locker code?", sessionId: "shared", userId: "bob" })
    ]);
    const recalled = (o: typeof adaRun) => (o.memoriesRecalled ?? []).map((r) => JSON.stringify(r.content)).join("|");
    expect(recalled(adaRun)).toContain("AAA-111");
    expect(recalled(adaRun)).not.toContain("BBB-222");
    expect(recalled(bobRun)).toContain("BBB-222");
    expect(recalled(bobRun)).not.toContain("AAA-111");
  });

  it("still answers when the store throws on recall", async () => {
    const trace = new InMemoryTraceSink();
    const output = await new OmegaRuntime({ memory: new FlakyStore({ search: true }), trace }).run(agent, { input: "hello there", sessionId: "s2", userId: "ada" });
    expect(String(output.content).length).toBeGreaterThan(0);
    expect(output.memoriesRecalled ?? []).toHaveLength(0);
    expect(trace.events.find((e) => e.kind === "memory.recalled")?.data).toMatchObject({ count: 0, recallError: "recall backend down" });
    expect(trace.events.some((e) => e.kind === "run.failed")).toBe(false);
  });

  it("still answers when the store throws on write, and reports nothing written", async () => {
    const trace = new InMemoryTraceSink();
    const output = await new OmegaRuntime({ memory: new FlakyStore({ put: true }), trace }).run(agent, { input: "hello there", sessionId: "s3", userId: "ada" });
    expect(String(output.content).length).toBeGreaterThan(0);
    expect(output.memoriesWritten).toHaveLength(0);
    expect(trace.events.find((e) => e.kind === "memory.write.failed")?.data).toMatchObject({ scope: "session", error: "write backend down" });
  });

  it("a memory-disabled agent neither recalls nor writes even with write flags set", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "session", sessionId: "s4", ownerId: "ada", content: "secret 9", tags: [], importance: 0.5 });
    const output = await new OmegaRuntime({ memory }).run(
      { ...agent, memory: { enabled: false, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true } },
      { input: "secret?", sessionId: "s4", userId: "ada" }
    );
    expect(output.memoriesWritten).toHaveLength(0);
    expect(output.memoriesRecalled ?? []).toHaveLength(0);
  });
});
