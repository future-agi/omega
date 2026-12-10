import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import * as contexts from "./contexts.js";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec, MemoryQuery, MemoryRetrievalPolicy, RuntimeContext } from "./types.js";

// The runtime default recall (an agent with no memory.retrieval ranking policy) reasons over memories and
// prefers current conversation facts automatically. Deterministic fixtures only: a mocked store search, no model call.
const LINE = "Before you answer, work out privately: the date each relevant memory refers to (use its source time, "
  + "not its write time), which conversation it comes from, and who said it. For dated changes, use the value valid at the time asked. Use the requested short form (name, date, number or list) when it fits. Keep required units, qualifiers and reasons. Do not show this reasoning.";
const timestamp = "2026-01-01T00:00:00.000Z";
const contents = ["Caroline researched adoption agencies.", "Melanie went camping."];
const question = "What did Caroline research?";
const dateOff: ContextAssemblyOptions = { currentDate: false };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function assemble(retrieval?: MemoryRetrievalPolicy, options: ContextAssemblyOptions = dateOff) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  const search = vi.spyOn(memory, "search").mockImplementation(async (_query: MemoryQuery) => contents.map((content, index) => ({
    record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1,
      createdAt: timestamp, updatedAt: timestamp },
    score: 1 - index / 10
  })));
  const agent: AgentSpec = { id: "default-reasoning", name: "Default reasoning", instructions: "Answer the question.", model: "unused",
    memory: { enabled: true, scopes: ["user"], ...(retrieval === undefined ? {} : { retrieval }) } };
  const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
  const pack = await assembleContextPack({ memory, agent, context, input: { input: question, userId: "user" }, options });
  expect(search).toHaveBeenCalledTimes(1);
  return { pack, prompt: renderContextPack(pack), query: search.mock.calls[0]![0] };
}

describe("runtime default recall: reasoning over memories and conversation-fact validity are on", () => {
  it("DEFAULT_PROFILE_VALUES: RUNTIME_DEFAULT_RECALL sets reasonOverMemories true and conversationFactValidity \"auto\"", () => {
    const profile = contexts.RUNTIME_DEFAULT_RECALL as Readonly<Record<string, unknown>>;
    expect(profile["reasonOverMemories"]).toBe(true);
    expect(profile["conversationFactValidity"]).toBe("auto");
  });

  it("DEFAULT_AGENT_GETS_THE_LINE: an agent with no retrieval policy carries the hidden-reasoning line once", async () => {
    const { pack, prompt } = await assemble();
    expect(pack.answerPolicy).toContain("answerPolicyGate: evidence");
    expect(pack.answerPolicy!.split("\n").filter((line) => line === LINE)).toHaveLength(1);
    expect(prompt).toContain(LINE);
  });

  it("DEFAULT_QUERY_CARRIES_AUTO: the store query of an agent with no retrieval policy carries conversationFactValidity \"auto\"", async () => {
    const { query } = await assemble();
    expect(query.retrieval?.conversationFactValidity).toBe("auto");
    expect(Object.hasOwn(query.retrieval!, "reasonOverMemories")).toBe(false);
  });

  it("DEFAULT_OWN_FALSE_OPTS_OUT: an own data false keeps the rest of the profile and drops only the line", async () => {
    const defaulted = await assemble();
    const off = await assemble({ reasonOverMemories: false } as MemoryRetrievalPolicy);
    expect(off.pack.answerPolicy).toBeTypeOf("string");
    expect(off.pack.answerPolicy).not.toContain(LINE);
    expect(off.query.retrieval).toStrictEqual(defaulted.query.retrieval);
    expect(off.pack.answerPolicy!.split("\n")).toEqual(defaulted.pack.answerPolicy!.replaceAll("Answer the part the memories support and name the part they lack (\"I have X; your Y is not in memory.\"). If they support none of it, say exactly: not in memory.", "If the memories do not contain the answer, say exactly: not in memory.").replaceAll("not in memory", "no information available").split("\n").filter((line) => line !== LINE));
    const optionsOff = await assemble(undefined, { ...dateOff, reasonOverMemories: false });
    expect(optionsOff.pack.answerPolicy).toBe(off.pack.answerPolicy);
  });

  it("EXPLICIT_RANKING_POLICY_KEEPS_ITS_OWN_VALUE: a ranking policy is not given the default \"auto\" or the line", async () => {
    const off = await assemble({ mode: "hybrid", conversationFactValidity: "off" } as MemoryRetrievalPolicy);
    expect(off.query.retrieval?.conversationFactValidity).toBe("off");
    const plain = await assemble({ mode: "keyword" } as MemoryRetrievalPolicy);
    expect(Object.hasOwn(plain.query.retrieval!, "conversationFactValidity")).toBe(false);
    expect(plain.pack.answerPolicy ?? "").not.toContain(LINE);
  });
});
