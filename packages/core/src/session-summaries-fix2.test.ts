import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestMemoryConversation, type MemoryDocumentBinding } from "@omega/memory/ingest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall, pinRecallNow } from "./agent-memory-recall.js";
import { assembleContextPack } from "./contexts.js";
import { createOmega } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ModelRequest } from "./types.js";

const recap = "What did we talk about?";
const lookup = "orbit ledger";
const identity = { userId: "ari", workspaceId: "studio", sessionId: "today" };
const fixedTime = "2026-02-01T00:00:00.000Z";
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
const agentSpec = (memory: NonNullable<AgentSpec["memory"]>): AgentSpec =>
  ({ id: "recap", name: "Recap", model: "host", instructions: "Answer from memory.", memory });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fixedTime));
  let serial = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () => `00000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`
  );
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function seedSessions(store: InMemoryMemoryStore, binding: MemoryDocumentBinding, count: number, turnCount: number) {
  const recordIds: string[] = [];
  for (let session = 0; session < count; session += 1) {
    const sourceSession = `s${session}`;
    const { rawRecords } = await ingestMemoryConversation({
      conversationId: `c${session}`, sessionId: sourceSession, binding,
      participants: [{ id: "ari", name: "Ari" }, { id: "omega", name: "Omega" }],
      turns: Array.from({ length: turnCount }, (_, turnIndex) => ({
        turnId: `${sourceSession}:${turnIndex}`, turnIndex, speaker: turnIndex % 2 === 0 ? "ari" : "omega",
        role: turnIndex % 2 === 0 ? "user" as const : "assistant" as const,
        timestamp: new Date(Date.UTC(2026, 0, 1, session, turnIndex)).toISOString(),
        content: `Kiln${session} plan step ${turnIndex} settled.`
      }))
    }, { store });
    recordIds.push(...rawRecords.map((record) => record.id));
  }
  return recordIds;
}

async function runLookup(store: InMemoryMemoryStore, route: "exact lookup" | "memory_search", optOut: boolean) {
  const toolRoute = route === "memory_search";
  const tools = toolRoute ? memoryTools({ store, scope: "workspace", searchScopes: ["workspace"], limit: 4 }) : [];
  const agent = { ...agentSpec({ enabled: !toolRoute, scopes: ["workspace"], topK: 4,
    ...(optOut ? { retrieval: { sessionSummaries: false } } : {}) }), tools: tools.map((tool) => tool.name) };
  let toolCalled = false;
  const host = functionModel({ id: "host", respond: (request) => {
    if (isSelection(request)) return "[m3]";
    if (toolRoute && !toolCalled) {
      toolCalled = true;
      return { toolCalls: [{ id: "lookup", name: "memory_search", arguments: { query: lookup } }] };
    }
    return "answer";
  } });
  const app = createOmega({ agents: [agent], defaultAgent: agent.id, memory: store, providers: [host], tools });
  const output = await app.run(toolRoute ? "Look up the notes" : `"${lookup}"`, identity);
  expect(host.requests.filter(isSelection)).toHaveLength(1);
  expect(output.content).toBe("answer");
  const toolOutput = output.toolResults[0]?.content as { records: Array<{ id: string }> } | undefined;
  const records = toolRoute ? toolOutput?.records : output.memoriesRecalled;
  return records?.map((record) => record.id);
}

describe("D-01", () => {
  it("keeps the default unpadded rows on exact lookup and memory_search when only recaps are disabled", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    const rankedIds: string[] = [];
    for (let rank = 1; rank <= 6; rank += 1) {
      const record = await store.put({ scope: "workspace", workspaceId: identity.workspaceId,
        content: `${lookup} note ${rank}`, tags: [], importance: (7 - rank) / 7 });
      rankedIds.push(record.id);
    }
    const search = vi.spyOn(store, "search");
    for (const route of ["exact lookup", "memory_search"] as const) {
      search.mockClear();
      const defaults = await runLookup(store, route, false);
      const optedOut = await runLookup(store, route, true);
      expect(search).toHaveBeenCalledTimes(2);
      if (route === "exact lookup") {
        expect(search.mock.calls.map(([query]) => query.retrieval?.mode)).toEqual(["exact", "exact"]);
      }
      expect(defaults, route).toEqual([rankedIds[2], rankedIds[0]]);
      expect.soft(optedOut, route).toEqual(defaults);
    }
  });
});

describe("A-01", () => {
  it("forwards an explicit recap switch with a ranking policy to the upstream handoff search", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const recordIds = await seedSessions(store, {
      scope: "session", ownerId: identity.userId, sessionId: identity.sessionId, agentId: "front"
    }, 2, 2);
    expect(recordIds).toHaveLength(4);
    const agent = agentSpec({ enabled: true, scopes: ["session"], contextBudget: 1800,
      retrieval: { mode: "keyword", sessionSummaries: true } });
    const search = vi.spyOn(store, "search");
    const pack = await assembleContextPack({ memory: store, agent,
      input: { input: recap, ...identity, metadata: { handoffFrom: ["front"] } },
      context: { runId: "run", traceId: "trace", agent, ...identity } });
    expect(search.mock.calls.map(([query]) => query.agentId)).toEqual([agent.id, "front"]);
    expect.soft(search.mock.calls[1]?.[0].retrieval?.sessionSummaries).toBe(true);
    expect.soft(pack.entries.map(({ record }) => record.id).sort()).toEqual(recordIds.sort());
  });
});

describe("B-cost-2", () => {
  it("caps runtime recap rows at the budget-first pick without selecting", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await seedSessions(store, { scope: "user", ownerId: identity.userId }, 60, 3);
    const agent = agentSpec({ enabled: true, scopes: ["user"], contextBudget: 12_000 });
    const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? "[m1]" : "answer" });
    const bound = await assembleContextPack({ memory: store, agent, input: { input: recap, ...identity },
      context: { runId: "direct", traceId: "direct", agent, ...identity },
      recallMemory: pinRecallNow(createAgentMemoryRecall({ agent, provider: host }), fixedTime) });
    const app = createOmega({ agents: [agent], defaultAgent: agent.id, memory: store, providers: [host] });
    const output = await app.run(recap, identity);
    expect(bound.entries).toHaveLength(99);
    expect(output.memoriesRecalled).toHaveLength(99);
    // The same recap rows as the bound pick: openings first, newest stream first.
    expect(output.memoriesRecalled!.map(({ id }) => id)).toEqual(bound.entries.map(({ record }) => record.id));
    expect(host.requests.filter(isSelection)).toHaveLength(0);
  });

  it.each([false, true])("preserves every non-recap match without selecting (opt-out: %s)", async (optOut) => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 110; ++i) {
      await store.put({ scope: "user", ownerId: identity.userId, content: `Orbit ledger note ${i}`, tags: [], importance: 0.5 });
    }
    const agent = agentSpec({ enabled: true, scopes: ["user"], contextBudget: 12_000,
      ...(optOut ? { retrieval: { sessionSummaries: false } } : {}) });
    const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? "[m1]" : "answer" });
    const app = createOmega({ agents: [agent], defaultAgent: agent.id, memory: store, providers: [host] });
    const output = await app.run(lookup, identity);
    expect(output.memoriesRecalled).toHaveLength(110);
    expect(host.requests.filter(isSelection)).toHaveLength(0);
  });
});
