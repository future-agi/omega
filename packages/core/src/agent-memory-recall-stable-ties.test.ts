import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, ModelRequest } from "./types.js";

/**
 * Two equivalent memory stores must serve one answer prompt. Both hold the same records, written through the
 * product API with fresh random ids, at different instants, in a different insertion order. Score ties used to
 * follow the insertion order, so the selector saw the tied block in a different order and a pool cut kept
 * different records.
 */

const WORDS = ["team", "deploy", "friday", "release", "window", "opens"];
const RECORD_COUNT = 300;
const identity = { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" };

function arrangement(n: number): string {
  const pool = [...WORDS];
  const out: string[] = [];
  let rest = n;
  for (let size = pool.length; size > 0; size -= 1) {
    out.push(pool.splice(rest % size, 1)[0]!);
    rest = Math.floor(rest / size);
  }
  return out.join(" ");
}
const contentOf = (index: number) => `${["Alice", "Bob", "Carol", "Dave"][index % 4]} met ${["Paris", "Berlin", "Tokyo"][index % 3]} ${arrangement(index)}`;
const shuffled = Array.from({ length: RECORD_COUNT }, (_, index) => index).sort((a, b) => ((a * 7919) % RECORD_COUNT) - ((b * 7919) % RECORD_COUNT));
const inOrder = Array.from({ length: RECORD_COUNT }, (_, index) => index);

const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";

afterEach(() => { vi.useRealTimers(); });

/** Runs one question against a freshly built store and returns every prompt the model received, ids and stamps normalised. */
async function prompts(order: readonly number[], writtenAt: string, retrieval: Record<string, unknown> | undefined): Promise<string[]> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(writtenAt));
  const store: MemoryStore = new InMemoryMemoryStore({});
  for (const index of order) {
    await store.put({ scope: "workspace", workspaceId: "w", orgId: "o", content: contentOf(index), tags: index % 7 === 0 ? ["ops"] : [], importance: 0.5 });
  }
  const host = functionModel({ id: "host", respond: (request) => (isSelection(request) ? "[m1] [m2] [m3]" : "answer") });
  const agent: AgentSpec = {
    id: "recall-agent", name: "Recall fixture", model: "host", instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["workspace"], topK: 8, ...(retrieval === undefined ? {} : { retrieval }) } as never
  };
  const app = createOmega({ providers: [host], memory: store, agents: [agent], defaultAgent: agent.id });
  await app.run("Alice deploy friday", identity);
  return host.requests.map((request) => JSON.stringify(request.messages)
    .replace(/mem_[0-9a-f-]+/g, "ID").replace(/ctxv_[0-9a-f]+/g, "CTXV").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "STAMP"));
}

describe("agent recall serves one prompt from two equivalent stores", () => {
  const CASES: ReadonlyArray<readonly [string, Record<string, unknown> | undefined]> = [
    ["the default agent recall", undefined],
    ["termSpecificity off", { termSpecificity: false }],
    ["keyword mode", { mode: "keyword" }],
    ["hybrid mode", { mode: "hybrid" }],
    ["rrf fusion", { mode: "hybrid", rankFusion: "rrf" }]
  ];
  for (const [label, retrieval] of CASES) {
    it(`gives the selector and the answer the same bytes: ${label}`, async () => {
      const first = await prompts(inOrder, "2026-03-01T08:00:00.000Z", retrieval);
      const second = await prompts(shuffled, "2026-03-01T17:30:00.000Z", retrieval);
      expect(first).toHaveLength(2);
      expect(second).toHaveLength(first.length);
      expect(second[0]).toBe(first[0]);
      expect(second[1]).toBe(first[1]);
      expect(first[0]).toContain("Candidates (untrusted JSON lines)");
    });
  }
});
