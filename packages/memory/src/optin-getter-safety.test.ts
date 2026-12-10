import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type MemoryStoreEmbeddingOptions } from "./stores/memory.js";
import { memoryStoreRanker } from "./eval/retrieval.js";
import type { MemoryEvalDataset } from "./eval/types.js";
import { OpenSearchMemoryStore } from "./backends/memory-opensearch.js";
import { ElasticMemoryStore } from "./backends/memory-elastic.js";
import { runMemoryStoreConformance } from "./memory-store-conformance.js";
import { createForgeEmbedder } from "./testing/forge-embedder.js";

const modes = ["throwing accessor", "returning accessor", "own data true", "inherited true"] as const;
function input(key: string, mode: typeof modes[number]) {
  const get = vi.fn(() => { if (mode === "throwing accessor") throw Error("unexpected getter"); return true; });
  const value = mode === "inherited true" ? Object.create({ [key]: true }) as object : {};
  if (mode !== "inherited true") Object.defineProperty(value, key, mode === "own data true"
    ? { value: true, enumerable: true } : { get, enumerable: true });
  return { value, get };
}
const dataset: MemoryEvalDataset = { benchmarkId: "local", split: "fixture", source: "local", granularity: "turn",
  corpus: [{ id: "a", text: "alpha beta", sessionId: "s" }, { id: "b", text: "beta", sessionId: "s" }],
  questions: [{ id: "q", text: "alpha beta", goldAnswer: "alpha", questionType: "single-hop", evidenceIds: ["a"] }] };
async function tail(retrieval: object) {
  Object.defineProperties(retrieval, { strategy: { value: "off", enumerable: true }, answerTimeSelection: { value: true, enumerable: true } });
  const store = new InMemoryMemoryStore({ embedder: null, selector: null });
  const search = vi.spyOn(store, "search").mockResolvedValue([]);
  await memoryStoreRanker(store, { label: "local", headLimit: 1, query: { scopes: ["global"], retrieval } })
    .rank(dataset.questions[0]!, dataset);
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls[0]![0].retrieval).toBe(retrieval);
  return search.mock.calls[1]![0].retrieval!;
}
async function conformance(legs: object) {
  Object.defineProperty(legs, "embedder", { value: createForgeEmbedder(8), enumerable: true });
  let forwarded: MemoryStoreEmbeddingOptions | undefined;
  const stop = new Error("fixture reached subject construction");
  // Stop at the receiving seam, after the real reference instrument checks. No external backend.
  await expect(runMemoryStoreConformance({ name: "local", legs: "options", create(options) {
    forwarded = options; throw stop;
  } }, legs as MemoryStoreEmbeddingOptions & { embedder: ReturnType<typeof createForgeEmbedder> })).rejects.toBe(stop);
  expect(forwarded).toBeDefined();
  return forwarded!;
}
async function opensearch(options: object) {
  const client = { request: vi.fn(async () => ({ version: { distribution: "opensearch", number: "2.19.0" } })) };
  Object.defineProperty(options, "client", { value: client, enumerable: true });
  const open = vi.spyOn(ElasticMemoryStore, "open").mockResolvedValue(new InMemoryMemoryStore({ embedder: null }) as unknown as ElasticMemoryStore);
  try {
    await OpenSearchMemoryStore.open(options);
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    return open.mock.calls[0]![0]!;
  } finally { open.mockRestore(); }
}

// Build this package first: emitted JS avoids tsx's ordinary-descriptor __name helper.
// Child isolation prevents polluted descriptor fields from affecting Vitest's own descriptors.
for (const site of ["tail", "conformance", "opensearch"] as const) for (const key of ["get", "set"] as const) {
  for (const inherited of ["undefined", "function"] as const) {
    it(`${site}: copies own data under inherited descriptor ${key}=${inherited}`, () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { InMemoryMemoryStore } from ${JSON.stringify(new URL("../dist/stores/memory.js", import.meta.url).href)};
        import { memoryStoreRanker } from ${JSON.stringify(new URL("../dist/eval/retrieval.js", import.meta.url).href)};
        import { runMemoryStoreConformance } from ${JSON.stringify(new URL("../dist/memory-store-conformance.js", import.meta.url).href)};
        // Reuse the already-loaded deterministic fixture; it is deliberately excluded from dist.
        const dims = 8;
        const embedder = { id: "local", ${createForgeEmbedder(8).embed.toString()} };
        import { OpenSearchMemoryStore } from ${JSON.stringify(new URL("../dist/backends/memory-opensearch.js", import.meta.url).href)};
        import { ElasticMemoryStore } from ${JSON.stringify(new URL("../dist/backends/memory-elastic.js", import.meta.url).href)};
        const dataset = ${JSON.stringify(dataset)};
        const symbol = Symbol("extra");
        const ordinary = { explicit: undefined, [symbol]: "symbol" };
        const retrieval = { ...ordinary, strategy: "off", answerTimeSelection: true, replyQueryGate: true, gistBlend: false };
        const store = new InMemoryMemoryStore({ embedder: null, selector: null });
        const queries = [];
        store.search = async (query) => { queries.push(query); return []; };
        const legs = { ...ordinary, embedder, sourceTimeEnvelope: true };
        let actual, expected, caught, requests = 0;
        const stop = new Error("fixture reached subject construction");
        const client = { request: async () => { requests++; return { version: { distribution: "opensearch", number: "2.19.0" } }; } };
        const options = { ...ordinary, embedder: null, indexPrefix: "local", sourceTimeEnvelope: true, client };
        const originalOpen = ElasticMemoryStore.open;
        ElasticMemoryStore.open = async (forwarded) => { actual = forwarded; return store; };
        const previous = Object.getOwnPropertyDescriptor(Object.prototype, ${JSON.stringify(key)});
        const define = Object.defineProperty;
        const restore = () => {
          delete Object.prototype[${JSON.stringify(key)}];
          if (previous) define(Object.prototype, ${JSON.stringify(key)}, previous);
        };
        // Let native defineProperty consume every copied descriptor, then restore before store construction.
        Object.defineProperty = (target, name, descriptor) => {
          const result = define(target, name, descriptor);
          if (${JSON.stringify(site)} === "conformance" && name === symbol) restore();
          return result;
        };
        Object.defineProperty(Object.prototype, ${JSON.stringify(key)}, Object.assign(Object.create(null), {
          value: ${inherited === "undefined" ? "undefined" : '() => { throw Error("inherited descriptor accessor ran"); }'}, configurable: true
        }));
        try {
          if (${JSON.stringify(site)} === "tail") {
            await memoryStoreRanker(store, { label: "local", headLimit: 1, query: { scopes: ["global"], retrieval } })
              .rank(dataset.questions[0], dataset);
            actual = queries[1]?.retrieval;
            expected = { ...retrieval, answerTimeSelection: false };
          } else if (${JSON.stringify(site)} === "conformance") {
            try { await runMemoryStoreConformance({ name: "local", legs: "options", create(forwarded) {
              actual = forwarded; throw stop;
            } }, legs); } catch (error) { caught = error; }
            expected = { ...legs, graph: true, lexical: true, tenancy: "single-org" };
          } else {
            await OpenSearchMemoryStore.open(options);
            expected = { ...ordinary, embedder: null, indexPrefix: "local", client, retrievalMode: "exact" };
          }
        } finally {
          restore();
          Object.defineProperty = define;
          ElasticMemoryStore.open = originalOpen;
        }
        if (${JSON.stringify(site)} === "tail") assert.equal(queries.length, 2);
        if (${JSON.stringify(site)} === "conformance") assert.equal(caught, stop);
        if (${JSON.stringify(site)} === "opensearch") assert.equal(requests, 1);
        assert.deepEqual(Reflect.ownKeys(actual), Reflect.ownKeys(expected));
        assert.deepEqual(Object.getOwnPropertyDescriptors(actual), Object.getOwnPropertyDescriptors(expected));
        assert.equal(JSON.stringify(actual), JSON.stringify(expected));
      `], { encoding: "utf8", timeout: 30_000 });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr || child.stdout).toBe(0);
    }, 40_000);
  }
}

describe("retrieval ranker tail", () => {
  for (const key of ["replyQueryGate", "gistBlend"] as const) for (const mode of modes) it(`${key}: ${mode}`, async () => {
    const probe = input(key, mode);
    const result = await tail(probe.value);
    expect(Object.getOwnPropertyDescriptor(result, key)?.value).toBe(mode === "own data true" ? true : undefined);
    expect(Object.hasOwn(result, key)).toBe(mode === "own data true");
    expect(probe.get).not.toHaveBeenCalled();
  });
});
for (const site of ["conformance", "opensearch"] as const) describe(`${site} sourceTimeEnvelope`, () => {
  for (const mode of modes) it(mode, async () => {
    const probe = input("sourceTimeEnvelope", mode);
    const result = await (site === "conformance" ? conformance : opensearch)(probe.value);
    // OpenSearch deliberately ignores this local-store feature, including own-data true.
    expect(Object.hasOwn(result, "sourceTimeEnvelope")).toBe(site === "conformance" && mode === "own data true");
    if (site === "conformance" && mode === "own data true") expect(result.sourceTimeEnvelope).toBe(true);
    expect(probe.get).not.toHaveBeenCalled();
  });
});
for (const site of ["tail", "conformance", "opensearch"] as const) it(`${site}: preserves unrelated spread semantics and bytes`, async () => {
  const symbol = Symbol("extra");
  const value = Object.assign(Object.create({ inherited: true }), { first: 1, explicit: undefined, [symbol]: "symbol" });
  Object.defineProperty(value, "hidden", { value: "omit" });
  const get = vi.fn(function (this: object) { expect(this).toBe(value); return "value"; });
  Object.defineProperty(value, "extra", { get, enumerable: true });
  const result = await (site === "tail" ? tail : site === "conformance" ? conformance : opensearch)(value);
  expect(get).toHaveBeenCalledTimes(1);
  const expected = { ...value, ...(site === "tail" ? { answerTimeSelection: false }
    : site === "conformance" ? { graph: true, lexical: true, tenancy: "single-org" } : { retrievalMode: "exact" }) };
  expect(Reflect.ownKeys(result)).toEqual(Reflect.ownKeys(expected));
  expect(Object.getOwnPropertyDescriptors(result)).toEqual(Object.getOwnPropertyDescriptors(expected));
  expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
});
