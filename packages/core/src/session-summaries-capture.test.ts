import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, OmegaRuntime, ProviderRegistry, type AgentSpec, type ModelProvider } from "./index.js";
import type { ConversationFactWriter } from "@omega/memory/ingest";

// Pins which writers give a raw turn the source position the session-summary recap reads (metadata.source with
// conversationId, sessionId and turnIndex). Plain runtime capture writes none, so a generic recap over it gets no
// session-summary rows; runtime capture with a conversationFactWriter writes one, and the recap is supplemented.
const recap = "What did we talk about?";
const provider: ModelProvider = { id: "capture-chat", supports: ["text"], async generate() { return { content: "Noted." }; } };
const agent: AgentSpec = { id: "capture-agent", name: "Capture", model: provider.id, instructions: "Reply briefly.",
  memory: { enabled: true, scopes: ["user"], writeUserMessages: true, writeAssistantMessages: true } };

function runtime(writer?: ConversationFactWriter) {
  return new OmegaRuntime({ memory: new InMemoryMemoryStore({ embedder: null }), providers: new ProviderRegistry().register(provider),
    trace: new InMemoryTraceSink(), autoTracing: false, sandboxFactory: () => new NoopSandbox(),
    ...(writer === undefined ? {} : { conversationFactWriter: writer }) });
}

async function captureAndRecap(writer?: ConversationFactWriter) {
  const app = runtime(writer);
  await app.run(agent, { input: "Kiln firing schedule settled.", userId: "ari", sessionId: "monday" });
  await app.run(agent, { input: "Sloop rigging checklist settled.", userId: "ari", sessionId: "tuesday" });
  const captured = await app.memory.list();
  const rows = await app.memory.search({ text: recap, scopes: ["user"], ownerId: "ari", retrieval: { sessionSummaries: true } });
  return { captured, rows };
}

const hasSourcePosition = (metadata: unknown) => {
  const source = (metadata as { source?: Record<string, unknown> } | undefined)?.source;
  return typeof source?.conversationId === "string" && typeof source.sessionId === "string" && typeof source.turnIndex === "number";
};

describe("session summaries and runtime capture", () => {
  it("plain runtime capture writes no source position, so a generic recap gets no session-summary rows", async () => {
    const { captured, rows } = await captureAndRecap();
    expect(captured.length).toBeGreaterThanOrEqual(4);
    expect(captured.some((record) => hasSourcePosition(record.metadata))).toBe(false);
    expect(rows.filter((row) => row.reason === "session-summary")).toEqual([]);
  });

  it("runtime capture with a conversationFactWriter writes source positions, and the recap is supplemented", async () => {
    const { captured, rows } = await captureAndRecap(async () => ({ facts: [] }));
    expect(captured.filter((record) => hasSourcePosition(record.metadata)).length).toBeGreaterThanOrEqual(2);
    expect(rows.filter((row) => row.reason === "session-summary").length).toBeGreaterThan(0);
  });
});
