import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { ingestMemoryConversation } from "@omega/memory/ingest";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ModelRequest } from "./types.js";

const recap = "What did we talk about?";
const identity = { userId: "ari", sessionId: "today" };
const topics = ["kiln", "sloop", "orchard", "glacier", "lantern", "harbor", "quarry", "meadow", "violin", "comet"];
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";

async function sessions(count: number): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  for (let session = 0; session < count; session += 1) {
    const topic = `${topics[session % topics.length]}${session}`;
    await ingestMemoryConversation({
      conversationId: `c${session}`, sessionId: `s${session}`, binding: { scope: "user", ownerId: "ari" },
      participants: [{ id: "ari", name: "Ari" }, { id: "omega", name: "Omega" }],
      turns: [0, 1, 2].map((turnIndex) => ({
        turnId: `s${session}:${turnIndex}`, turnIndex, speaker: turnIndex % 2 === 0 ? "ari" : "omega",
        role: turnIndex % 2 === 0 ? "user" as const : "assistant" as const,
        timestamp: `2026-01-${String(1 + (session % 28)).padStart(2, "0")}T10:0${turnIndex}:00.000Z`,
        content: `${topic} plan step ${turnIndex} settled.`
      }))
    }, { store });
  }
  return store;
}

async function recapRun(store: InMemoryMemoryStore, retrieval?: object) {
  const host = functionModel({ id: "host", respond: (request) => isSelection(request) ? "[m1]" : "answer" });
  const agent: AgentSpec = { id: "recap", name: "Recap", model: "host", instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["user"], ...(retrieval === undefined ? {} : { retrieval }) } };
  const app = createOmega({ providers: [host], memory: store, agents: [agent], defaultAgent: agent.id });
  const output = await app.run(recap, identity);
  return { selectorCalls: host.requests.filter(isSelection).length, recalled: (output.memoriesRecalled ?? []).map((record) => record.id) };
}

describe("session summaries add no answer-time selector call", () => {
  it.each([3, 6, 10, 40, 100])("a generic recap over %i sessions makes as many selector calls as the opt-out", async (count) => {
    const store = await sessions(count);
    const off = await recapRun(store, { sessionSummaries: false });
    const on = await recapRun(store);
    expect({ count, selectorCalls: on.selectorCalls }).toEqual({ count, selectorCalls: off.selectorCalls });
    // The recap still receives supplemental, cited turns the opt-out does not.
    expect(on.recalled.filter((id) => !off.recalled.includes(id)).length).toBeGreaterThan(0);
  });
});
