import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider } from "./index.js";
import type { ConversationFactInput, ConversationFactWriter } from "@omega/memory/ingest";

const provider: ModelProvider = { id: "fact-test-chat", supports: ["text"], async generate() { return { content: "Understood." }; } };
const agent: AgentSpec = { id: "fact-test-agent", name: "Test", model: provider.id, instructions: "Reply briefly.", memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: false, topK: 10 } };
function promotion(input: ConversationFactInput): unknown {
  return { facts: [{ subject: "Mira", relation: "promoted", object: "at work", content: "Mira was promoted yesterday.", kind: "semantic", assertionStatus: "completed", negated: false, event: true,
    supports: input.sources.map((s) => ({ recordId: s.recordId, start: s.start, end: s.end, quote: s.content })),
    eventTime: { recordId: input.sources.at(-1)!.recordId, phrase: "yesterday" } }] };
}
function runtime(writer?: ConversationFactWriter, timeout = 25, memoryWriteGate?: boolean) {
  const memory = new InMemoryMemoryStore({ embedder: null });
  return new OmegaRuntime({ memory, providers: new ProviderRegistry().register(provider), trace: new InMemoryTraceSink(), autoTracing: false,
    sandboxFactory: () => new NoopSandbox(), ...(writer ? { conversationFactWriter: writer, conversationFactTimeoutMs: timeout } : {}),
    ...(memoryWriteGate !== undefined ? { memoryWriteGate } : {}) });
}

describe("accepted automatic writes to conversation facts", () => {
  it("keeps the absent callback path unchanged and preserves capture switches", async () => {
    const off = runtime();
    await off.run(agent, { input:"Mira was promoted yesterday.", sessionId: "s" });
    expect(await off.memory.list()).toHaveLength(1);
    const callback = vi.fn(async () => ({ facts: [] }));
    const on = runtime(callback);
    await on.run({ ...agent, memory: { ...agent.memory!, writeUserMessages: false, writeAssistantMessages: true } }, { input:"hello", sessionId: "s" });
    expect(callback).not.toHaveBeenCalled();
    await on.run({ ...agent, memory: { ...agent.memory!, enabled: false } }, { input:"hello", sessionId: "s" });
    expect(callback).not.toHaveBeenCalled();
  });

  it.each(["throw", "empty", "never", "late"] as const)("retains raw success for a %s extractor and fences late output", async (mode) => {
    let signal: AbortSignal | undefined;
    let resolveLate: ((value: unknown) => void) | undefined;
    let lateInput: ConversationFactInput | undefined;
    const callback: ConversationFactWriter = async (input) => {
      signal = input.signal;
      if (mode === "throw") throw new Error("offline");
      if (mode === "empty") return { facts: [] };
      lateInput = input;
      return new Promise((resolve) => { resolveLate = resolve; });
    };
    const app = runtime(callback, 15);
    const result = await app.run(agent, { input:"Mira was promoted yesterday.", sessionId: "s" });
    expect(result.content).toBe("Understood.");
    expect((await app.memory.list()).map((r) => r.content)).toEqual(["Mira was promoted yesterday."]);
    if (mode === "never" || mode === "late") {
      expect(signal?.aborted).toBe(true);
      resolveLate!(promotion(lateInput!));
      await Promise.resolve(); await Promise.resolve();
      expect(await app.memory.list()).toHaveLength(1);
    }
  }, 3000);

  it("never calls enrichment after the raw store refuses a write", async () => {
    const callback = vi.fn(async () => ({ facts: [] }));
    const app = runtime(callback);
    vi.spyOn(app.memory, "put").mockRejectedValue(new Error("write refused"));
    const result = await app.run(agent, { input:"Mira was promoted yesterday.", sessionId: "s" });
    expect(result.memoriesWritten).toEqual([]);
    expect(callback).not.toHaveBeenCalled();
  });

  it("passes only accepted bound sources, preserves the session binding, and does not recurse", async () => {
    const callback = vi.fn(async (input: ConversationFactInput) => input.sources.length > 1 ? promotion(input) : { facts: [] });
    const app = runtime(callback);
    await app.run(agent, { input:"My sister is Mira.", sessionId: "s" });
    await app.run(agent, { input:"She was promoted yesterday.", sessionId: "s", history: [{ role: "user", content: "Unaccepted history is not evidence." }] });
    expect(callback).toHaveBeenCalledTimes(2);
    const window = callback.mock.calls[1]![0];
    expect(window.records.map((r) => r.content)).toEqual(["My sister is Mira.", "She was promoted yesterday."]);
    const stored = await app.memory.list();
    const fact = stored.find((r) => r.metadata?.fact !== undefined)!;
    expect(fact).toMatchObject({ scope: "session", sessionId: "s", agentId: agent.id, kind: "semantic" });
    expect(fact.content).toContain("Mira was promoted");
    expect(fact.metadata?.fact).toMatchObject({ sourceRecordIds: window.records.map((r) => r.id) });
  });

  it.each(["default", "store-only"] as const)("materializes an independent preference after the %s screen masks an accepted turn", async (screen) => {
    const original = "Contact Mira at mira@example.test. Mira likes tea.";
    const callback = vi.fn(async (input: ConversationFactInput) => {
      const source = input.sources[0]!;
      const quote = "Mira likes tea.";
      const start = source.content.indexOf(quote);
      return { facts: [{ subject: "Mira", relation: "likes", object: "tea", content: quote, kind: "preference",
        assertionStatus: "asserted", negated: false, event: false,
        supports: [{ recordId: source.recordId, start, end: start + quote.length, quote }] }] };
    });
    const app = runtime(callback, 1000, screen === "store-only" ? false : undefined);
    const result = await app.run(agent, { input: original, sessionId: "masked-s" });
    expect(result.content).toBe("Understood.");
    expect(callback).toHaveBeenCalledTimes(1);
    const stored = await app.memory.list();
    const raw = stored.find((r) => r.metadata?.fact === undefined)!;
    expect(raw.content).not.toContain("mira@example.test");
    expect(raw.content.length).not.toBe(original.length);
    expect(raw.metadata?.source).toMatchObject({ coordinateSystem: "stored-record", originalSpan: { start: 0, end: original.length } });
    expect(callback.mock.calls[0]![0].sources[0]).toMatchObject({ content: raw.content, start: 0, end: raw.content.length, coordinateSystem: "stored-record" });
    const fact = stored.find((r) => r.metadata?.fact !== undefined)!;
    expect(fact.content).toBe("Mira likes tea.");
    const start = raw.content.indexOf("Mira likes tea.");
    expect(fact.metadata?.fact).toMatchObject({ sourceRecordIds: [raw.id], sourceSpans: [{ recordId: raw.id, start,
      end: start + "Mira likes tea.".length, quote: "Mira likes tea.", coordinateSystem: "stored-record" }] });
    expect(result.memoriesWritten.map((r) => r.id)).toEqual([raw.id, fact.id]);
    expect(JSON.stringify(stored)).not.toContain("mira@example.test");
    const recalled = await app.memory.search({ text: "Mira tea", scopes: ["session"], sessionId: "masked-s", agentId: agent.id, limit: 10 });
    expect(recalled.some((r) => r.record.id === raw.id)).toBe(true);
    expect(recalled.some((r) => r.record.id === fact.id)).toBe(true);
  });

  it("does not expose a replaced fact ID in memoriesWritten for same-call duplicate proposals", async () => {
    const callback = vi.fn(async (input: ConversationFactInput) => input.sources.length < 2 ? { facts: [] } : ({
      facts: input.sources.map((s) => ({ subject: "Mira", relation: "likes", object: "tea", content: "Mira likes tea.",
        kind: "preference", assertionStatus: "asserted", negated: false, event: false,
        supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }] }))
    }));
    const app = runtime(callback, 1000);
    await app.run(agent, { input: "Mira likes tea.", sessionId: "duplicate-s" });
    const result = await app.run(agent, { input: "Mira likes tea a lot.", sessionId: "duplicate-s" });
    expect(callback).toHaveBeenCalledTimes(2);
    const stored = await app.memory.list();
    const storedFacts = stored.filter((r) => r.metadata?.fact !== undefined);
    const returnedFacts = result.memoriesWritten.filter((r) => r.metadata?.fact !== undefined);
    expect(storedFacts).toHaveLength(1);
    expect(returnedFacts.map((r) => r.id)).toEqual(storedFacts.map((r) => r.id));
    expect(result.memoriesWritten.every((r) => stored.some((s) => s.id === r.id))).toBe(true);
    expect(storedFacts[0]!.metadata?.fact).toMatchObject({ sourceRecordIds: callback.mock.calls[1]![0].sources.map((s) => s.recordId) });
  });
});
