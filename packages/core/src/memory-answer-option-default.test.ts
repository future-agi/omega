import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { memoryTools } from "./memory-tools.js";
import { omegaAgentSpecSchema } from "./schema.js";
import type { AgentSpec, RuntimeContext, ToolExecutionContext } from "./types.js";

const spec: AgentSpec = {
  id: "answer-option", name: "Answer option", instructions: "Answer from memory.", model: "unused",
  memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false }
};
const context: RuntimeContext = { runId: "run", traceId: "trace", agent: spec, sessionId: "session", userId: "fixture-user" };

async function fixture() {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const record = await memory.put({ scope: "user", ownerId: "fixture-user", content: "I prefer tea.", tags: [], importance: 0.5 });
  const search = vi.spyOn(memory, "search").mockResolvedValue([{ record, score: 1 }]);
  return { memory, search };
}

describe("core recalled-evidence answer gate", () => {
  it.each([false, true])("exposes the boolean in the portable schema and preserves %s through JSON into context assembly", async (answerFromRecalledEvidence) => {
    expect(omegaAgentSpecSchema.$defs.MemoryRetrievalPolicy.properties.answerFromRecalledEvidence).toEqual({ type: "boolean" });
    const configured: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: { answerFromRecalledEvidence } } };
    const agent: AgentSpec = JSON.parse(JSON.stringify(configured));
    expect(agent.memory?.retrieval?.answerFromRecalledEvidence).toBe(answerFromRecalledEvidence);
    const { memory, search } = await fixture();
    const pack = await assembleContextPack({ memory, agent, context, input: { input: "What drink do I prefer?", userId: "fixture-user" } });
    expect(search.mock.calls.at(-1)?.[0].retrieval?.answerFromRecalledEvidence).toBe(answerFromRecalledEvidence);
    if (answerFromRecalledEvidence) expect(pack.answerPolicy).toContain("Memory answer contract");
    else expect(pack.answerPolicy).toBeUndefined();
  });

  it("omits the automatic contract and date line by default, then enables them from agent retrieval", async () => {
    const { memory, search } = await fixture();
    const request = { memory, agent: spec, context, input: { input: "What drink do I prefer?", userId: "fixture-user" } };
    // W-ON-1: the arm is ON by default, so the OFF baseline pins the opt-out with an own data false.
    const offAgent: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: { answerFromRecalledEvidence: false } } };
    const off = await assembleContextPack({ ...request, agent: offAgent });
    expect(off.answerPolicy).toBeUndefined();
    // W-ON-1: with no own retrieval the default profile renders the contract.
    expect((await assembleContextPack(request)).answerPolicy).toContain("Memory answer contract");
    const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: { answerFromRecalledEvidence: true } } };
    const on = await assembleContextPack({ ...request, agent });
    expect(on.answerPolicy).toContain("Memory answer contract");
    // Same evidence, citations and reasons; OFF keeps next's content estimate, ON measures rendered rows.
    const evidence = (entries: typeof on.entries) => entries.map(({ estimatedTokens: _tokens, ...entry }) => entry);
    expect(evidence(on.entries)).toEqual(evidence(off.entries));
    expect(search.mock.calls.at(-1)?.[0].retrieval).toMatchObject({ answerFromRecalledEvidence: true });
    const disabled = await assembleContextPack({ ...request, agent, options: { answerFromRecalledEvidence: false, answerContract: "question-sensitive" } });
    expect(disabled.answerPolicy).toBeUndefined();
    expect(search.mock.calls.at(-1)?.[0].retrieval).toMatchObject({ answerFromRecalledEvidence: false });
  });

  it("gates memory_search policy and passes the same option into retrieval", async () => {
    const { memory, search } = await fixture();
    const toolContext = { userId: "fixture-user", sessionId: "session" } as ToolExecutionContext;
    const off = memoryTools({ store: memory, answerContract: "question-sensitive" })[1];
    const before = await off.execute({ query: "tea" }, toolContext) as { note: string };
    expect(before.note).not.toContain("Memory answer contract");
    expect(search.mock.calls.at(-1)?.[0].retrieval).toBeUndefined();
    const on = memoryTools({ store: memory, answerFromRecalledEvidence: true })[1];
    const after = await on.execute({ query: "tea" }, toolContext) as { note: string };
    expect(after.note).toContain("Memory answer contract");
    expect(search.mock.calls.at(-1)?.[0].retrieval).toMatchObject({ answerFromRecalledEvidence: true });
  });
});

describe("913 R8-F1: core activation reads only an own data opt-in", () => {
  const sentinel = () => { throw new Error("getter sentinel ran"); };
  const withAccessor = <T extends object>(target: T, get: () => unknown): T =>
    Object.defineProperty(target, "answerFromRecalledEvidence", { get, enumerable: true, configurable: true });

  it("assembly options or an agent policy holding a getter stay OFF and never run it", async () => {
    for (const get of [() => true, sentinel]) {
      const { memory, search } = await fixture();
      const request = { memory, agent: spec, context, input: { input: "What drink do I prefer?", userId: "fixture-user" } };
      const viaOptions = await assembleContextPack({ ...request, options: withAccessor({}, get) as never });
      // W-ON-1: the accessor is ignored (never run), so the ON default applies instead of OFF.
      expect(viaOptions.answerPolicy).toContain("Memory answer contract");
      expect(Object.getOwnPropertyDescriptor(search.mock.calls.at(-1)?.[0].retrieval ?? {}, "answerFromRecalledEvidence")?.value).toBe(true); // W-ON-1: the default profile (not the ignored getter) carries the ON value, as a data property
      const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: withAccessor({}, get) as never } };
      const viaPolicy = await assembleContextPack({ ...request, agent });
      // W-ON-1: the accessor is ignored (never run), so the ON default applies instead of OFF.
      expect(viaPolicy.answerPolicy).toContain("Memory answer contract");
    }
  });

  it("memoryTools with a getter option keeps next's descriptions and an unmarked search", async () => {
    for (const get of [() => true, sentinel]) {
      const { memory, search } = await fixture();
      const toolContext = { userId: "fixture-user", sessionId: "session" } as ToolExecutionContext;
      const tools = memoryTools(withAccessor({ store: memory, answerContract: "question-sensitive" }, get) as never);
      const result = await tools[1]!.execute({ query: "tea" }, toolContext) as { note: string };
      expect(result.note).not.toContain("Memory answer contract");
      expect(search.mock.calls.at(-1)?.[0].retrieval).toBeUndefined();
    }
  });

  it("control: a non-enumerable own data true opts in", async () => {
    const { memory } = await fixture();
    const options = Object.defineProperty({}, "answerFromRecalledEvidence", { value: true, enumerable: false });
    const on = await assembleContextPack({ memory, agent: spec, context, input: { input: "What drink do I prefer?", userId: "fixture-user" }, options: options as never });
    expect(on.answerPolicy).toContain("Memory answer contract");
  });
});

describe("913 R9-F4: an own-data override never reads the agent policy's opt-in getter", () => {
  const withAccessor = (get: () => unknown) => Object.defineProperty({}, "answerFromRecalledEvidence", { get, enumerable: true, configurable: true });

  it.each([false, true])("override %s with a returning-true or throwing policy getter", async (override) => {
    for (const get of [() => true, () => { throw new Error("policy getter ran"); }]) {
      const { memory, search } = await fixture();
      const agent: AgentSpec = { ...spec, memory: { ...spec.memory!, retrieval: withAccessor(get) as never } };
      const pack = await assembleContextPack({ memory, agent, context, input: { input: "What drink do I prefer?", userId: "fixture-user" }, options: { answerFromRecalledEvidence: override } });
      const sent = search.mock.calls.at(-1)?.[0].retrieval;
      expect(Object.getOwnPropertyDescriptor(sent ?? {}, "answerFromRecalledEvidence")?.value).toBe(override);
      if (override) expect(pack.answerPolicy).toContain("Memory answer contract");
      else expect(pack.answerPolicy).toBeUndefined();
    }
  });
});
