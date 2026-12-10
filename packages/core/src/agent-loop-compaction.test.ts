import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry, defineTool, type AgentSpec, type Message, type MonitorThresholds } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

/** Compaction fires as soon as there is any transcript; every other rule is off. */
const compactOnly: MonitorThresholds = {
  compactAtTokenFraction: 0.0001,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 1_000_000,
  stallTurns: 1_000_000,
  maxFreshStarts: 0
};
const pad = (k: number) => `filler line ${k} `.repeat(30);
const history: Message[] = Array.from({ length: 14 }, (_, k) =>
  k % 2 === 0 ? ({ role: "user", content: k === 0 ? "The vault code is KESTREL-9921. " + pad(k) : pad(k) } as Message) : ({ role: "assistant", content: pad(k) } as Message)
);
const ping = defineTool({ name: "ping", description: "d", inputSchema: { type: "object", properties: {} }, execute: async () => ({ pong: true }) });
const agent = (model: string): AgentSpec => ({ id: "a", name: "a", instructions: "x", model, tools: ["ping"] });
const call = (id: string) => ({ toolCalls: [{ id, name: "ping", arguments: {} }] });

function runtimeWith(model: ReturnType<typeof scriptedModel>, summarizer: (i: { goal: string; transcript: string }) => Promise<string>, trace = new InMemoryTraceSink(), keepRecent = 2) {
  return {
    trace,
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(ping),
      trace,
      maxTurns: 6,
      contextManager: new RuntimeContextManager({ thresholds: compactOnly, windowMax: 100_000, compactionKeepRecent: keepRecent, transcriptSummarizer: summarizer })
    })
  };
}
const toolPairsIntact = (messages: readonly Message[]) => {
  const calls = new Set(messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
  const results = messages.filter((m) => m.role === "tool").map((m) => m.toolCallId as string);
  const resultIds = new Set(results);
  // Both directions: no orphan result, and no call left without its result.
  return results.every((id) => calls.has(id)) && [...calls].every((id) => resultIds.has(id));
};
const parallel = (a: string, b: string) => ({ toolCalls: [{ id: a, name: "ping", arguments: {} }, { id: b, name: "ping", arguments: {} }] });

describe("context engineering: compaction inside a run", () => {
  it("summarises the older turns with the injected summarizer and the next model request carries the summary, not the old turns", async () => {
    const model = scriptedModel({ turns: [call("c1"), call("c2"), "the vault code was KESTREL-9921"] });
    const seen: string[] = [];
    const { runtime, trace } = runtimeWith(model, async ({ transcript }) => { seen.push(transcript); return "PROGRESS: the user said the vault code is KESTREL-9921."; });
    const out = await runtime.run(agent(model.id), { input: "what was the vault code?", history, sessionId: "compact-a" });
    expect(out.content).toContain("KESTREL-9921");
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]).toContain("KESTREL-9921");
    expect(trace.events.filter((e) => e.kind === "context.compacted").length).toBeGreaterThanOrEqual(1);
    const last = model.requests.at(-1)!.messages;
    const text = JSON.stringify(last);
    expect(text).toContain("PROGRESS: the user said the vault code is KESTREL-9921.");
    expect(text).not.toContain("filler line 2 ");
    expect(toolPairsIntact(last)).toBe(true);
  });

  it("every request the model sees keeps tool calls and tool results paired", async () => {
    const model = scriptedModel({ turns: [call("c1"), call("c2"), call("c3"), "done"] });
    const { runtime } = runtimeWith(model, async () => "PROGRESS: nothing yet.");
    await runtime.run(agent(model.id), { input: "go", history, sessionId: "compact-b" });
    for (const request of model.requests) expect(toolPairsIntact(request.messages)).toBe(true);
  });

  it.each([1, 2, 3, 4])("a parallel tool turn is never split by a compaction boundary (keepRecent %i)", async (keepRecent) => {
    const model = scriptedModel({ turns: [parallel("p1", "p2"), parallel("p3", "p4"), "done"] });
    const { runtime, trace } = runtimeWith(model, async () => "PROGRESS: nothing yet.", new InMemoryTraceSink(), keepRecent);
    await runtime.run(agent(model.id), { input: "go", history, sessionId: `compact-par-${keepRecent}` });
    expect(trace.events.some((e) => e.kind === "context.compacted")).toBe(true);
    for (const request of model.requests) expect(toolPairsIntact(request.messages)).toBe(true);
  });

  it("a summarizer that throws leaves the transcript as it was: no compaction event, no lost turn, the run completes", async () => {
    const model = scriptedModel({ turns: [call("c1"), "finished anyway"] });
    const { runtime, trace } = runtimeWith(model, async () => { throw new Error("summariser down"); });
    const out = await runtime.run(agent(model.id), { input: "go", history, sessionId: "compact-c" });
    expect(out.content).toBe("finished anyway");
    expect(trace.events.some((e) => e.kind === "context.compacted")).toBe(false);
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("KESTREL-9921");
  });

  it.each([["blank", ""], ["whitespace", "  \n "]])("a %s summary is not adopted", async (_name, summary) => {
    const model = scriptedModel({ turns: [call("c1"), "ok"] });
    const { runtime, trace } = runtimeWith(model, async () => summary);
    await runtime.run(agent(model.id), { input: "go", history, sessionId: "compact-d" });
    expect(trace.events.some((e) => e.kind === "context.compacted")).toBe(false);
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("KESTREL-9921");
  });

  it("a summary longer than what it replaces is not adopted", async () => {
    const model = scriptedModel({ turns: [call("c1"), "ok"] });
    const { runtime, trace } = runtimeWith(model, async () => "X".repeat(200_000));
    await runtime.run(agent(model.id), { input: "go", history, sessionId: "compact-e" });
    expect(trace.events.some((e) => e.kind === "context.compacted")).toBe(false);
  });

  it("a run aborted while the summarizer works rejects and makes no further model call", async () => {
    const controller = new AbortController();
    const model = scriptedModel({ turns: [call("c1"), "never reached"] });
    const { runtime } = runtimeWith(model, async () => { controller.abort(new Error("stop during compaction")); return "PROGRESS: late."; });
    await expect(runtime.run(agent(model.id), { input: "go", history, sessionId: "compact-f", signal: controller.signal })).rejects.toBeDefined();
    expect(model.calls).toBeLessThanOrEqual(1);
  });
});
