import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { MemorySelectionRequest, MemorySelector } from "@omega/memory/machinery";
import type { MemoryStore } from "@omega/memory/stores";
import { assembleContextPack, type MemoryRecallDetail } from "./contexts.js";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { SqliteMemoryStore } from "./sqlite.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, MemorySearchResult } from "./types.js";

/** Fixture evidence only: a local SQLite file and an in-process Vertex fake, synthetic records. */
const directories: string[] = [];
afterAll(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const factories: Record<string, () => Promise<MemoryStore>> = {
  sqlite: () => {
    const directory = mkdtempSync(join(tmpdir(), "pss-core-")); directories.push(directory);
    return SqliteMemoryStore.open(join(directory, "m.db"));
  },
  vertex: async () => {
    const fake = createVertexVectorSearchFakeService();
    return VertexVectorSearchMemoryStore.open({
      indexName: fake.indexName, endpointName: fake.endpointName, deployedIndexId: fake.deployedIndexId,
      queryBaseUrl: fake.queryBaseUrl, vectorDimensions: fake.dimensions, transport: fake.transport, embedder: null, lexical: null
    });
  }
};
const search = (store: MemoryStore, query: MemoryQuery, selector?: MemorySelector) =>
  (store.search as (query: MemoryQuery, options?: { selector: MemorySelector }) => Promise<MemorySearchResult[]>)(
    query, selector === undefined ? undefined : { selector });
const scripted = (reply: string) => ({ id: "fixture-selector", select: vi.fn(async (_request: MemorySelectionRequest) => ({ text: reply })) });
async function seeded(make: () => Promise<MemoryStore>) {
  const store = await make();
  for (let index = 0; index < 6; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
  });
  return store;
}
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const enabled = { ...query, retrieval: { answerTimeSelection: true } };

describe.each(Object.entries(factories))("per-search selector: %s store", (_name, make) => {
  it("declares an own literal-true host capability", async () => {
    expect(Object.getOwnPropertyDescriptor(await make(), "perSearchSelector")).toHaveProperty("value", true);
  });
  it("calls the run selector once and serves only its picks", async () => {
    const store = await seeded(make);
    const ranked = await store.search({ ...query, limit: 6 });
    const run = scripted("[m6] [m1]");
    const selected = await search(store, enabled, run);
    expect(run.select).toHaveBeenCalledTimes(1);
    expect(selected.map((row) => row.record.id)).toEqual([ranked[5]!.record.id, ranked[0]!.record.id]);
  });
  it("still excludes a record deleted during the selector's reply", async () => {
    const store = await seeded(make);
    const ranked = await store.search({ ...query, limit: 6 });
    const removed = ranked[5]!.record.id;
    const run: MemorySelector = { async select() { await store.delete(removed); return { text: "[m6] [m1]" }; } };
    expect((await search(store, enabled, run)).map((row) => row.record.id)).not.toContain(removed);
  });
});

describe("runtime default recall on a non-InMemory store", () => {
  it("a run with no retrieval policy calls the run selector once and serves only its picks (sqlite)", async () => {
    const store = await seeded(factories.sqlite!);
    for (let index = 6; index < 14; index += 1) await store.put({
      scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
    });
    const ranked = await store.search({ ...query, limit: 14, text: "recall the orbit ledger" });
    const agent: AgentSpec = { id: "a", name: "Recall", instructions: "Answer.", model: "host", memory: { enabled: true, scopes: ["workspace"] } };
    const respond = vi.fn(() => "[m6]");
    const onRecalled = vi.fn<(detail: MemoryRecallDetail) => void>();
    const recallMemory = createAgentMemoryRecall({ agent, provider: functionModel({ id: "host", respond }) });
    const pack = await assembleContextPack({
      memory: store, agent, context: { runId: "r", traceId: "t", sessionId: "s", agent },
      input: { input: "recall the orbit ledger", workspaceId: "w", orgId: "o" }, onRecalled, recallMemory
    });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(pack)).toContain(ranked[5]!.record.content);
  });
});
