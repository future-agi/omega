import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { MemorySelectionRequest, MemorySelector } from "../memory-selection.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryQuery, MemorySearchResult } from "../types.js";
import { AzureAISearchMemoryStore } from "./memory-azure-ai-search.js";
import { createAzureAISearchFakeService } from "./memory-azure-ai-search-fake.js";
import { NeptuneAnalyticsMemoryStore } from "./memory-neptune-analytics.js";
import { createFakeNeptuneAnalyticsTransport } from "./memory-neptune-analytics-fake.js";
import { NeptuneMemoryStore } from "./memory-neptune.js";
import { createFakeNeptuneTransport } from "./memory-neptune-fake.js";
import { PineconeMemoryStore } from "./memory-pinecone.js";
import { createFakePineconeTransport } from "./memory-pinecone-fake.js";
import { SqliteVectorMemoryStore } from "./memory-sqlite-vector.js";
import { TrajectDbMemoryStore } from "./memory-trajectdb.js";
import { TurbopufferMemoryStore } from "./memory-turbopuffer.js";
import { createFakeTurbopufferTransport } from "./memory-turbopuffer-fake.js";
import { UpstashVectorMemoryStore } from "./memory-upstash-vector.js";
import { createFakeUpstashVectorIndex } from "./memory-upstash-vector-fake.js";

/**
 * Answer-time selection (the L2 lever) must reach every backend, not only InMemory/File.
 * Fixture evidence only: in-process fakes and a local SQLite file, synthetic records.
 */
const directories: string[] = [];
afterAll(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const legs = { embedder: null, lexical: null } as const;
const factories: Record<string, () => Promise<MemoryStore>> = {
  "sqlite-vector": () => {
    const directory = mkdtempSync(join(tmpdir(), "pss-sqlite-")); directories.push(directory);
    return SqliteVectorMemoryStore.open(join(directory, "m.db"), legs);
  },
  trajectdb: () => {
    const directory = mkdtempSync(join(tmpdir(), "pss-trajectdb-")); directories.push(directory);
    return TrajectDbMemoryStore.open(join(directory, "m.tedge"), legs);
  },
  pinecone: () => PineconeMemoryStore.open({ ...legs, client: createFakePineconeTransport({ dimension: 32 }) }),
  azure: () => AzureAISearchMemoryStore.open({ ...legs, client: createAzureAISearchFakeService().client, indexPrefix: "pss" }),
  neptune: () => NeptuneMemoryStore.open({ ...legs, client: createFakeNeptuneTransport() }),
  "neptune-analytics": () => NeptuneAnalyticsMemoryStore.open({ ...legs, client: createFakeNeptuneAnalyticsTransport({ vectorDimension: 32 }) }),
  turbopuffer: () => TurbopufferMemoryStore.open({ ...legs, client: createFakeTurbopufferTransport() }),
  upstash: () => UpstashVectorMemoryStore.open({ ...legs, client: createFakeUpstashVectorIndex({ dimension: 32 }).client })
};

const search = (store: MemoryStore, query: MemoryQuery, selector?: MemorySelector) =>
  (store.search as (query: MemoryQuery, options?: { selector: MemorySelector }) => Promise<MemorySearchResult[]>)(
    query, selector === undefined ? undefined : { selector });
function scripted(reply: string) {
  return { id: "fixture-selector", select: vi.fn(async (_request: MemorySelectionRequest) => ({ text: reply })) };
}
async function seeded(make: () => Promise<MemoryStore>) {
  const store = await make();
  for (let index = 0; index < 6; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5
  });
  return store;
}
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const enabled = { ...query, retrieval: { answerTimeSelection: true } };

describe.each(Object.entries(factories))("per-search selector: %s backend", (_name, make) => {
  it("declares an own literal-true host capability", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(await make(), "perSearchSelector");
    expect(descriptor).toHaveProperty("value", true);
    expect(descriptor).not.toHaveProperty("get");
  });

  it("calls the run selector once and serves only its picks", async () => {
    const store = await seeded(make);
    const ranked = await store.search({ ...query, limit: 6 });
    const run = scripted("[m6] [m1]");
    const selected = await search(store, enabled, run);
    expect(run.select).toHaveBeenCalledTimes(1);
    expect(selected.map((row) => row.record.id)).toEqual([ranked[5]!.record.id, ranked[0]!.record.id]);
  });

  it("does not select when the query opts out or the pool is short", async () => {
    const store = await seeded(make);
    const run = scripted("[m6] [m1]");
    await search(store, { ...query, retrieval: { answerTimeSelection: false } }, run);
    await search(store, { ...enabled, limit: 100 }, run);
    await store.search(enabled);
    expect(run.select).not.toHaveBeenCalled();
  });

  it("still excludes a record deleted during the selector's reply", async () => {
    const store = await seeded(make);
    const ranked = await store.search({ ...query, limit: 6 });
    const removed = ranked[5]!.record.id;
    const run: MemorySelector = { async select() { await store.delete(removed); return { text: "[m6] [m1]" }; } };
    const selected = await search(store, enabled, run);
    expect(selected.map((row) => row.record.id)).not.toContain(removed);
  });
});

describe("every search-bearing backend routes through the selection seam", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(here).filter((file) => /^memory-.*\.ts$/.test(file) && !/(\.test|-fake|-client|-protocol|-frames|-packstream|-bson|-candidates|-scan)\.ts$/.test(file));
  const owners = files.filter((file) => /async search\(/.test(readFileSync(join(here, file), "utf8")));
  it("finds the backends", () => { expect(owners.length).toBeGreaterThanOrEqual(27); });
  it.each(owners)("%s advertises perSearchSelector and accepts the argument", (file) => {
    const source = readFileSync(join(here, file), "utf8");
    expect(source).toMatch(/perSearchSelector = true as const/);
    expect(source).toMatch(/async search\(given: MemoryQuery, selection\?/);
  });
});
