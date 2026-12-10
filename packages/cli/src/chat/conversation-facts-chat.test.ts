// Moved from packages/core/src/runtime-conversation-facts.test.ts: it drives the real CLI chat composition, so it
// lives with the CLI (core tests must not import another package's source; check:product-boundary).
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, type ModelProvider } from "@omega/core";
import type { ConversationFactInput } from "@omega/memory/ingest";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { chatAgent } from "./agent-runtime.js";

const provider: ModelProvider = { id: "fact-test-chat", supports: ["text"], async generate() { return { content: "Understood." }; } };
function promotion(input: ConversationFactInput): unknown {
  return { facts: [{ subject: "Mira", relation: "promoted", object: "at work", content: "Mira was promoted yesterday.", kind: "semantic", assertionStatus: "completed", negated: false, event: true,
    supports: input.sources.map((s) => ({ recordId: s.recordId, start: s.start, end: s.end, quote: s.content })),
    eventTime: { recordId: input.sources.at(-1)!.recordId, phrase: "yesterday" } }] };
}

describe("conversation facts through the real ordinary chat composition", () => {
  it("wires an explicitly budgeted fact provider through the real ordinary chat composition", async () => {
    let calls = 0;
    const factProvider: ModelProvider = { id: "scripted-facts", supports: ["text"], async generate(request) {
      calls++;
      const prompt = String(request.messages[0]!.content);
      const payload = JSON.parse(prompt.slice(prompt.indexOf("SOURCE_WINDOW\n") + "SOURCE_WINDOW\n".length)) as { sources: ConversationFactInput["sources"] };
      expect(request.maxOutputTokens).toBe(512);
      const sources = payload.sources.filter((s) => s.role === "user");
      return { content: JSON.stringify(sources.length < 2 ? { facts: [] } : promotion({ sources, records: [], participants: [], signal: request.signal! })) };
    } };
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: true });
    const search = vi.spyOn(memory, "search");
    const chat = createChatOmegaRuntime({ args: ["--lean"], cfgArgs: [], provider, model: provider.id, tools: [], memory,
      approveTool: () => ({ approved: true }), sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: false, json: true, io: { env: {} },
      conversationFacts: { provider: factProvider, maxOutputTokens: 512, timeoutMs: 1000 } });
    const configuredChat = chatAgent(provider.id, [], undefined, { memoryProfile: "conversational-fixed50" });
    await chat.app.runtime.run(configuredChat.spec, { input:"My sister is Mira.", sessionId: "chat-s" });
    await chat.app.runtime.run(configuredChat.spec, { input:"She was promoted yesterday.", sessionId: "chat-s" });
    // Each accepted turn runs one user-fact pass and one assistant-statement pass (both on by default), so two turns make four calls.
    expect(calls).toBe(4);
    const stored = await memory.list();
    const fact = stored.find((r) => r.metadata?.fact !== undefined)!;
    expect(fact.content).toContain("Mira was promoted");
    expect((fact.metadata?.fact as { sourceRecordIds: string[] }).sourceRecordIds).toHaveLength(2);
    expect(fact).toMatchObject({ scope: "session", sessionId: "chat-s", agentId: configuredChat.spec.id });
    expect((await memory.search({ text: "Mira promoted", scopes: ["session"], sessionId: "chat-s", agentId: configuredChat.spec.id, limit: 10 })).some((r) => r.record.id === fact.id)).toBe(true);
    // Bind the actual chat factory and recall request, not another hand-authored AgentSpec.
    expect(search.mock.calls[0]![0]).toMatchObject({ limit: 10, retrieval: {
      replyPromotion: true, replyPromotionRadius: 1, selectionRerank: "deterministic-v1",
      selectionRerankPool: 50, answerTimeSelection: false
    } });
    expect(configuredChat.spec.memory?.contextBudget).toBe(2048);
    const old = createChatOmegaRuntime({ args: ["--lean"], cfgArgs: [], provider, model: provider.id, tools: [], memory: new InMemoryMemoryStore({ embedder: null }),
      approveTool: () => ({ approved: true }), sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: false, json: true, io: { env: {} } });
    expect(old.app.runtime.conversationFactWriter).toBeUndefined();
  });
});
