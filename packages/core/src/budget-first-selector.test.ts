import { expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { assembleContextPack } from "./contexts.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

it.each([6000, 6060])("ON_RUN_BOUND_SELECTOR_PROMOTES_EVIDENCE_AT_%i_TOKENS", async (contextBudget) => {
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 105; i++) {
    await memory.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger note ${i}`,
      tags: [], importance: 1 - i / 200 });
  }
  const agent: AgentSpec = { id: "a", name: "Recall", instructions: "Recall notes.", model: "host",
    memory: { enabled: true, scopes: ["workspace"], contextBudget, budgetFirstRecall: true } };
  const request = { agent, memory, options: { maxEntries: 1 }, input: { input: "orbit ledger", workspaceId: "w" },
    context: { agent, runId: "r", traceId: "t", sessionId: "s", workspaceId: "w" } };
  // Same records and packing cap; without the run selector, retrieval still widens to 100/101.
  let staticCount = 0;
  const staticPack = await assembleContextPack({ ...request, onRecalled: ({ resultCount }) => { staticCount = resultCount; } });
  expect(staticCount).toBe(contextBudget / 60);

  const provider = functionModel({ id: "host", respond: () => "[m100]" });
  const recallMemory = createAgentMemoryRecall({ agent, provider })!;
  const pack = await assembleContextPack({ ...request, recallMemory });
  expect(provider.calls).toBe(1); // Real dispatch through the run binding and the store, not a search spy.
  const prompt = provider.requests[0]!.messages.find(({ role }) => role === "user")?.content;
  if (typeof prompt !== "string") throw new Error("expected the selector's text prompt");
  const candidates = prompt.split("\n").filter((line) => line.startsWith('{"id":')).map((line) =>
    JSON.parse(line) as { id: string; content: string });
  expect(candidates).toHaveLength(100);
  expect(candidates[99]!.id).toBe("m100");
  expect(pack.entries.map(({ record }) => record.content)).toEqual([candidates[99]!.content]);
  expect(pack.entries[0]!.record.id).not.toBe(staticPack.entries[0]!.record.id);
});
