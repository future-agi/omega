import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { agent, runAgent } from "./framework.js";
import type { AgentSpec, ModelProvider } from "./types.js";

type Policy = NonNullable<AgentSpec["memory"]>;
const editors = ["memory_block_replace", "memory_block_append", "memory_block_rewrite", "update_working_memory"];

/** The block editor names the model is offered on a run's first request. */
async function offered(store: MemoryStore, memory: Policy, run: Record<string, string>): Promise<string[]> {
  const names: string[][] = [];
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate(request) {
    names.push(request.tools.map((tool) => tool.name).filter((name) => editors.includes(name)));
    return { content: "ok" };
  } };
  await runAgent(agent({ id: "atlas", name: "Atlas", instructions: "Answer.", model: provider.id, memory }), "Status?",
    { providers: [provider], memory: store, run: { sessionId: "s", ...run } });
  return names[0]!;
}

const quiet = { writeUserMessages: false, writeAssistantMessages: false } as const;

describe("block editors are offered only where the run's tenancy check lets them act", () => {
  it("a multi-tenant store run without an orgId is not offered update_working_memory", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    expect(await offered(store, { enabled: true, scopes: ["session"], ...quiet }, { userId: "rhea" })).toEqual([]);
  });

  it("a multi-tenant store is not offered the shared-block editors, with or without an orgId", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const block = await store.createBlock({ label: "plan", scope: "agent", content: "Team plan." });
    const memory: Policy = { enabled: true, scopes: ["agent"], sharedBlockIds: [block.id], sharedBlockEditors: true, unboundBlockEdits: true, ...quiet };
    expect(await offered(store, memory, { userId: "rhea" })).toEqual([]);
    expect(await offered(store, memory, { userId: "rhea", orgId: "acme" })).toEqual([]);
  });

  it("a multi-tenant store run with an orgId is offered update_working_memory", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    expect(await offered(store, { enabled: true, scopes: ["session"], ...quiet }, { userId: "rhea", orgId: "acme" })).toEqual(["update_working_memory"]);
  });

  it("a single-org store is offered every editor its policy opts in to", async () => {
    const store = new InMemoryMemoryStore();
    const block = await store.createBlock({ label: "plan", scope: "agent", content: "Team plan." });
    const memory: Policy = { enabled: true, scopes: ["agent", "session"], sharedBlockIds: [block.id], sharedBlockEditors: true, ...quiet };
    expect(await offered(store, memory, { userId: "rhea" })).toEqual(editors);
  });
});
