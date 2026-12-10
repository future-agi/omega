// An ingestion pipeline chains document transformations, caches each step and indexes through the record manager.
// Deterministic fixtures: counting steps, a word embedder, in-memory stores and a scripted model; no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import type { IngestionCache, IngestionPipelineOptions, IngestionTransformation } from "./ingestion-pipeline.js";
import { functionModel } from "./testing/scripted-model.js";
import type { Doc } from "./vector-store.js";

const SENTINEL = "ip-sentinel-7d2e";
const WORDS = ["alpha", "beta", "gamma", "delta", "money"];

function wordEmbedder() {
  const embed = (text: string) => {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return WORDS.map((word) => words.filter((w) => w === word).length);
  };
  return { dimensions: WORDS.length, embedBatch: async (texts: string[]) => texts.map(embed) };
}

function stores(namespace = "ip-test") {
  let tick = 0;
  const recordManager = new core.InMemoryRecordManager({ namespace, clock: () => (tick += 1) });
  const vectorStore = new core.InMemoryVectorStore({ embedder: wordEmbedder() });
  const stored = async () => (await vectorStore.similaritySearch("alpha", 10_000)).map((doc) => doc.pageContent).sort();
  return { recordManager, vectorStore, stored };
}

/** A step that counts its calls and appends a suffix to every node. */
function counting(name = "mark", suffix = "") {
  const calls = { n: 0 };
  const step: IngestionTransformation = {
    name,
    config: { suffix },
    transform: (nodes) => { calls.n += 1; return nodes.map((node) => ({ ...node, pageContent: `${node.pageContent}${suffix}` })); }
  };
  return { step, calls };
}

const doc = (source: string, pageContent: string, extra: Record<string, unknown> = {}): Doc => ({ pageContent, metadata: { source, ...extra } });
const three = () => [doc("alpha.md", "alpha one"), doc("beta.md", "beta two"), doc("gamma.md", "gamma three")];

async function refusal(promise: Promise<unknown> | (() => unknown), code: string): Promise<InstanceType<typeof core.IngestionPipelineError>> {
  let error: unknown;
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(core.IngestionPipelineError);
  const failure = error as InstanceType<typeof core.IngestionPipelineError>;
  expect(failure.code).toBe(code);
  expect(failure.message).not.toContain(SENTINEL);
  return failure;
}

describe("an ingestion pipeline", () => {
  it("run passes each document through the transformations in order and returns the nodes", async () => {
    const first = counting("first", "-1");
    const second = counting("second", "-2");
    const pipeline = core.createIngestionPipeline({ transformations: [first.step, second.step] });
    const result = await pipeline.run(three());
    expect(result.nodes.map((node) => node.pageContent)).toEqual(["alpha one-1-2", "beta two-1-2", "gamma three-1-2"]);
    expect(result.nodes.map((node) => node.metadata.source)).toEqual(["alpha.md", "beta.md", "gamma.md"]);
    expect([first.calls.n, second.calls.n]).toEqual([3, 3]);
    expect(result).toMatchObject({ added: 0, updated: 0, skipped: 0, deleted: 0, cacheHits: 0, cacheMisses: 6 });
  });

  it("a second run with the same cache makes no transformation calls and returns equal nodes", async () => {
    const { step, calls } = counting("mark", "!");
    const cache = new core.InMemoryIngestionCache();
    const options: IngestionPipelineOptions = { transformations: [step], cache, namespace: "ns" };
    const first = await core.createIngestionPipeline(options).run(three());
    expect(calls.n).toBe(3);
    const second = await core.createIngestionPipeline(options).run(three());
    expect(calls.n).toBe(3);
    expect(second.nodes).toEqual(first.nodes);
    expect(second).toMatchObject({ cacheHits: 3, cacheMisses: 0 });
  });

  it("the cache key changes with the transformation name or config, the node text or metadata, and the namespace", async () => {
    const seen = new Set<string>();
    const cache: IngestionCache = { get: async (key) => { seen.add(key); return undefined; }, put: async () => undefined };
    const keyOf = async (step: IngestionTransformation, document: Doc, namespace = "ns") => {
      seen.clear();
      await core.createIngestionPipeline({ transformations: [step], cache, namespace }).run([document]);
      expect(seen.size).toBe(1);
      return [...seen][0]!;
    };
    const base = await keyOf(counting("a", "x").step, doc("alpha.md", "alpha one"));
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyOf(counting("a", "x").step, doc("alpha.md", "alpha one"))).toBe(base);
    const others = [
      await keyOf(counting("b", "x").step, doc("alpha.md", "alpha one")),
      await keyOf(counting("a", "y").step, doc("alpha.md", "alpha one")),
      await keyOf(counting("a", "x").step, doc("alpha.md", "alpha two")),
      await keyOf(counting("a", "x").step, doc("alpha.md", "alpha one", { page: 2 })),
      await keyOf(counting("a", "x").step, doc("alpha.md", "alpha one"), "other")
    ];
    expect(new Set([base, ...others]).size).toBe(6);
  });

  it("only the changed document runs its transformations again", async () => {
    const { step, calls } = counting();
    const options: IngestionPipelineOptions = { transformations: [step], cache: new core.InMemoryIngestionCache(), namespace: "ns" };
    const pipeline = core.createIngestionPipeline(options);
    await pipeline.run(three());
    expect(calls.n).toBe(3);
    const changed = three();
    changed[1] = doc("beta.md", "beta two, edited");
    const result = await pipeline.run(changed);
    expect(calls.n).toBe(4);
    expect(result).toMatchObject({ cacheHits: 2, cacheMisses: 1 });
  });

  it("upserts adds the changed document's new nodes, deletes its old nodes and skips unchanged ones", async () => {
    const { recordManager, vectorStore, stored } = stores();
    const big = doc("gamma.md", Array.from({ length: 150 }, (_, index) => `gamma line ${index}`).join("\n"));
    const split = core.splitterTransformation({ chunkSize: 20, chunkOverlap: 0, separators: ["\n"] });
    const pipeline = core.createIngestionPipeline({ transformations: [split], recordManager, vectorStore });
    const first = await pipeline.run([doc("alpha.md", "alpha one"), doc("beta.md", "beta two"), big]);
    expect(first.added).toBe(first.nodes.length);
    expect(first.nodes.length).toBeGreaterThan(150);
    const before = await stored();
    const second = await pipeline.run([doc("alpha.md", "alpha one"), doc("beta.md", "beta two, edited"), big]);
    expect(second).toMatchObject({ added: 1, deleted: 1, updated: 0, skipped: first.nodes.length - 1 });
    const after = await stored();
    expect(after).toContain("beta two, edited");
    expect(after).not.toContain("beta two");
    expect(after.filter((text) => text.startsWith("gamma"))).toEqual(before.filter((text) => text.startsWith("gamma")));
    expect(after).toHaveLength(before.length);
  });

  it("duplicates_only keeps the old nodes of a changed document", async () => {
    const { recordManager, vectorStore, stored } = stores();
    const pipeline = core.createIngestionPipeline({ transformations: [counting().step], recordManager, vectorStore, strategy: "duplicates_only" });
    await pipeline.run([doc("alpha.md", "alpha one"), doc("beta.md", "beta two")]);
    const result = await pipeline.run([doc("alpha.md", "alpha one"), doc("beta.md", "beta two, edited")]);
    expect(result).toMatchObject({ added: 1, deleted: 0, skipped: 1 });
    expect(await stored()).toEqual(["alpha one", "beta two", "beta two, edited"]);
  });

  it("upserts_and_delete deletes the nodes of documents missing from the run", async () => {
    const { recordManager, vectorStore, stored } = stores();
    const pipeline = core.createIngestionPipeline({ transformations: [counting().step], recordManager, vectorStore, strategy: "upserts_and_delete" });
    await pipeline.run(three());
    const result = await pipeline.run([doc("alpha.md", "alpha one"), doc("beta.md", "beta two")]);
    expect(result).toMatchObject({ added: 0, deleted: 1, skipped: 2 });
    expect(await stored()).toEqual(["alpha one", "beta two"]);
  });

  it("forceUpdate re-adds unchanged nodes and counts them as updated", async () => {
    const { recordManager, vectorStore } = stores();
    const make = (forceUpdate: boolean) => core.createIngestionPipeline({ transformations: [counting().step], recordManager, vectorStore, forceUpdate });
    await make(false).run(three());
    const result = await make(true).run(three());
    expect(result).toMatchObject({ added: 0, updated: 3, skipped: 0, deleted: 0 });
  });

  it("InMemoryIngestionCache evicts the least recently used entries past maxEntries or maxBytes and skips an entry over maxBytes", async () => {
    const node = (text: string): Doc[] => [{ pageContent: text, metadata: {} }];
    const byCount = new core.InMemoryIngestionCache({ maxEntries: 2 });
    await byCount.put("a", node("a"));
    await byCount.put("b", node("b"));
    expect(await byCount.get("a")).toEqual(node("a"));
    await byCount.put("c", node("c"));
    expect(await byCount.get("b")).toBeUndefined();
    expect(await byCount.get("a")).toEqual(node("a"));
    expect(await byCount.get("c")).toEqual(node("c"));

    const size = new TextEncoder().encode(JSON.stringify(node("x".repeat(40)))).byteLength;
    const byBytes = new core.InMemoryIngestionCache({ maxBytes: size * 2 });
    await byBytes.put("a", node("a".repeat(40)));
    await byBytes.put("b", node("b".repeat(40)));
    await byBytes.put("c", node("c".repeat(40)));
    expect(await byBytes.get("a")).toBeUndefined();
    expect(await byBytes.get("b")).toBeDefined();
    expect(await byBytes.get("c")).toBeDefined();
    await byBytes.put("huge", node("h".repeat(size * 3)));
    expect(await byBytes.get("huge")).toBeUndefined();
    expect(await byBytes.get("b")).toBeDefined();

    const copy = await byCount.get("a");
    copy![0]!.pageContent = "changed";
    expect(await byCount.get("a")).toEqual(node("a"));
  });

  it("ingestionCacheFromByteStore on a LocalFileStore serves a second pipeline from the first run's entries", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-ingestion-"));
    try {
      const open = (extra: { maxEntryBytes?: number; maxEntries?: number } = {}) =>
        core.ingestionCacheFromByteStore(new core.LocalFileStore({ rootPath: dir }), { namespace: "ip", ...extra });
      const first = counting("mark", "?");
      await core.createIngestionPipeline({ transformations: [first.step], cache: open(), namespace: "ns" }).run(three());
      expect(first.calls.n).toBe(3);
      const second = counting("mark", "?");
      const result = await core.createIngestionPipeline({ transformations: [second.step], cache: open(), namespace: "ns" }).run(three());
      expect(second.calls.n).toBe(0);
      expect(result.nodes.map((node) => node.pageContent)).toEqual(["alpha one?", "beta two?", "gamma three?"]);

      const store = new core.LocalFileStore({ rootPath: dir });
      const keys: string[] = [];
      for await (const key of store.yieldKeys("ip:")) keys.push(key);
      expect(keys).toHaveLength(3);
      await store.mset([[keys[0]!, new TextEncoder().encode("not json {")]]);
      const third = counting("mark", "?");
      await core.createIngestionPipeline({ transformations: [third.step], cache: open(), namespace: "ns" }).run(three());
      expect(third.calls.n).toBe(1);

      const big = doc("alpha.md", "alpha ".repeat(100));
      const limited = counting("limited", "");
      await core.createIngestionPipeline({ transformations: [limited.step], cache: open({ maxEntryBytes: 200 }), namespace: "ns" }).run([big]);
      await core.createIngestionPipeline({ transformations: [limited.step], cache: open({ maxEntryBytes: 200 }), namespace: "ns" }).run([big]);
      expect(limited.calls.n).toBe(2);
      let count = 0;
      for await (const _key of store.yieldKeys("ip:")) count += 1;
      expect(count).toBe(3);

      const capped = counting("capped", "");
      const cappedCache = open({ maxEntries: 3 });
      await core.createIngestionPipeline({ transformations: [capped.step], cache: cappedCache, namespace: "ns" }).run([doc("delta.md", "delta text")]);
      await core.createIngestionPipeline({ transformations: [capped.step], cache: cappedCache, namespace: "ns" }).run([doc("delta.md", "delta text")]);
      expect(capped.calls.n).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ingestionCacheFromByteStore counts maxEntries within its own namespace, not across a shared store", async () => {
    const store = new core.InMemoryByteStore();
    const filler = new TextEncoder().encode("[]");
    await store.mset([["other:k0", filler], ["other:k1", filler], ["other:k2", filler]]);
    const cache = core.ingestionCacheFromByteStore(store, { namespace: "ip", maxEntries: 3 });
    const nodes: Doc[] = [{ pageContent: "alpha one", metadata: { source: "alpha.md" } }];
    await cache.put("k", nodes);
    expect(await cache.get("k")).toEqual(nodes);
    const keys: string[] = [];
    for await (const key of store.yieldKeys("ip:")) keys.push(key);
    expect(keys).toEqual(["ip:k"]);
  });

  it("splitterTransformation and metadataTransformation run the existing splitter and extractors as steps", async () => {
    const prompts: string[] = [];
    const model = functionModel({ id: "ip-model", respond: (request) => { prompts.push(String(request.messages[0]?.content ?? "")); return "A short title"; } });
    const split = core.splitterTransformation({ chunkSize: 12, chunkOverlap: 0, separators: ["\n"], addStartIndex: true });
    const enrich = core.metadataTransformation({ model, extractors: [core.titleExtractor()] });
    expect(split.name).toBe("split-recursive");
    expect(enrich.name).toBe("extract-metadata");
    const cache = new core.InMemoryIngestionCache();
    const pipeline = core.createIngestionPipeline({ transformations: [split, enrich], cache, namespace: "ns" });
    const input = [doc("alpha.md", "alpha line\nalpha more\nalpha end")];
    const result = await pipeline.run(input);
    expect(result.nodes.length).toBeGreaterThan(1);
    for (const node of result.nodes) expect(node.metadata).toMatchObject({ source: "alpha.md", document_title: "A short title" });
    expect(result.nodes.map((node) => node.metadata.startIndex)).toEqual([0, 11, 22]);
    const calls = prompts.length;
    expect(calls).toBeGreaterThan(0);
    await pipeline.run(input);
    expect(prompts.length).toBe(calls);
    const other = core.metadataTransformation({ model, extractors: [core.titleExtractor()], config: { edition: 2 } });
    await core.createIngestionPipeline({ transformations: [split, other], cache, namespace: "ns" }).run(input);
    expect(prompts.length).toBeGreaterThan(calls);
  });
});

describe("ingestion pipeline refusals", () => {
  it("invalid options throw invalid_option without the bad value", async () => {
    const ok = counting().step;
    const { recordManager, vectorStore } = stores();
    const make = (options: unknown) => () => core.createIngestionPipeline(options as IngestionPipelineOptions);
    await refusal(make({ transformations: [] }), "invalid_option");
    await refusal(make({ transformations: Array.from({ length: 33 }, () => ok) }), "invalid_option");
    await refusal(make({ transformations: [{ ...ok, name: `bad name ${SENTINEL}` }] }), "invalid_option");
    await refusal(make({ transformations: [{ ...ok, name: "" }] }), "invalid_option");
    await refusal(make({ transformations: [{ ...ok, name: "x".repeat(65) }] }), "invalid_option");
    await refusal(make({ transformations: [{ ...ok, config: { when: new Date(0), sentinel: SENTINEL } }] }), "invalid_option");
    await refusal(make({ transformations: [{ ...ok, config: { text: "x".repeat(20_000) } }] }), "invalid_option");
    await refusal(make({ transformations: [ok], recordManager }), "invalid_option");
    await refusal(make({ transformations: [ok], vectorStore }), "invalid_option");
    await refusal(make({ transformations: [ok], strategy: "upserts" }), "invalid_option");
    await refusal(make({ transformations: [ok], recordManager, vectorStore, strategy: SENTINEL }), "invalid_option");
    await refusal(make({ transformations: [ok], cache: new core.InMemoryIngestionCache() }), "invalid_option");
    await refusal(make({ transformations: [ok], namespace: "" }), "invalid_option");
    await refusal(() => new core.InMemoryIngestionCache({ maxEntries: 0 }), "invalid_option");
    await refusal(() => new core.InMemoryIngestionCache({ maxBytes: -1 }), "invalid_option");
    await refusal(() => core.ingestionCacheFromByteStore(new core.InMemoryByteStore(), { maxEntryBytes: 1.5 }), "invalid_option");
    const lengthFunction = await refusal(() => core.splitterTransformation({ chunkSize: 10, lengthFunction: (text: string) => text.length }), "invalid_option");
    expect(lengthFunction.detail).toBe("lengthFunction");
    const named = await refusal(make({ transformations: [{ ...ok, name: "bad name" }] }), "invalid_option");
    expect(named.detail).toBe("transformations");
    expect(named.message).not.toContain("bad name");
  });

  it("splitterTransformation passes isSeparatorRegex to the splitter and keys the cache on it", async () => {
    const text = "First sentence here. Second sentence here! Third sentence here? Fourth one.";
    const options = { chunkSize: 30, chunkOverlap: 0, separators: ["(?<=[.!?])\\s+", ""] };
    const regex = core.splitterTransformation({ ...options, isSeparatorRegex: true });
    const literal = core.splitterTransformation(options);
    expect(regex.config).toMatchObject({ isSeparatorRegex: true });
    expect(literal.config).not.toHaveProperty("isSeparatorRegex");
    const regexNodes = await regex.transform([{ pageContent: text, metadata: {} }]);
    expect(regexNodes.map((node) => node.pageContent)).toEqual(["First sentence here.", "Second sentence here!", "Third sentence here?", "Fourth one."]);
    const literalNodes = await literal.transform([{ pageContent: text, metadata: {} }]);
    expect(literalNodes.map((node) => node.pageContent)).not.toEqual(regexNodes.map((node) => node.pageContent));
    expect(() => core.splitterTransformation({ ...options, isSeparatorRegex: SENTINEL } as unknown as Parameters<typeof core.splitterTransformation>[0])).toThrow(/isSeparatorRegex/);
  });

  it("a boolean option that is not true or false throws a TypeError naming the factory and option without the value", () => {
    const model = functionModel({ id: "ip-model", respond: () => "A short title" });
    const cases: [() => unknown, string][] = [
      [() => core.createIngestionPipeline({ transformations: [counting().step], forceUpdate: SENTINEL } as unknown as IngestionPipelineOptions), "createIngestionPipeline: forceUpdate must be true or false."],
      [() => core.splitterTransformation({ chunkSize: 10, addStartIndex: SENTINEL } as unknown as Parameters<typeof core.splitterTransformation>[0]), "splitterTransformation: addStartIndex must be true or false."],
      [() => core.splitterTransformation({ chunkSize: 10, stripWhitespace: SENTINEL } as unknown as Parameters<typeof core.splitterTransformation>[0]), "splitterTransformation: stripWhitespace must be true or false."],
      [() => core.metadataTransformation({ model, extractors: [core.titleExtractor()], overwrite: SENTINEL } as unknown as Parameters<typeof core.metadataTransformation>[0]), "metadataTransformation: overwrite must be true or false."]
    ];
    for (const [make, message] of cases) {
      let error: unknown;
      try {
        make();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(message);
    }
    expect(core.splitterTransformation({ chunkSize: 10, addStartIndex: false, stripWhitespace: true }).name).toBe("split-recursive");
    expect(core.metadataTransformation({ model, extractors: [core.titleExtractor()], overwrite: true }).name).toBe("extract-metadata");
  });

  it("metadataTransformation refuses a concurrency outside 1 to 8 or a maxCalls that is not a positive integer with invalid_option when built", async () => {
    const model = functionModel({ id: "ip-model", respond: () => "A short title" });
    for (const [extra, detail] of [[{ concurrency: 0 }, "concurrency"], [{ concurrency: 9 }, "concurrency"], [{ concurrency: "2" }, "concurrency"], [{ maxCalls: 0 }, "maxCalls"], [{ maxCalls: 1.5 }, "maxCalls"]] as const) {
      const error = await refusal(() => core.metadataTransformation({ model, extractors: [core.titleExtractor()], ...extra } as unknown as Parameters<typeof core.metadataTransformation>[0]), "invalid_option");
      expect(error.detail).toBe(detail);
    }
  });

  it("a document without its source id under upserts or with non-JSON metadata rejects with invalid_document before any transformation runs", async () => {
    const { step, calls } = counting();
    const { recordManager, vectorStore } = stores();
    const indexed = core.createIngestionPipeline({ transformations: [step], recordManager, vectorStore });
    const missing = await refusal(indexed.run([doc("alpha.md", "alpha one"), { pageContent: SENTINEL, metadata: {} }]), "invalid_document");
    expect(missing).toMatchObject({ detail: "sourceIdKey", document: 1 });
    await refusal(indexed.run([{ pageContent: SENTINEL, metadata: { source: "" } }]), "invalid_document");
    const plain = core.createIngestionPipeline({ transformations: [step] });
    await refusal(plain.run([doc("alpha.md", SENTINEL, { when: new Date(0) })]), "invalid_document");
    await refusal(plain.run([doc("alpha.md", "ok"), { pageContent: 5, metadata: {} } as unknown as Doc]), "invalid_document");
    await refusal(plain.run([]), "invalid_document");
    expect(calls.n).toBe(0);
  });

  it("a transformation that throws rejects with transform_failed, malformed nodes with invalid_transform_output and a throwing cache with cache_failed; messages hold no node text", async () => {
    const throwing: IngestionTransformation = { name: "throws", transform: () => { throw new Error(SENTINEL); } };
    const failed = await refusal(core.createIngestionPipeline({ transformations: [counting().step, throwing] }).run([doc("alpha.md", SENTINEL)]), "transform_failed");
    expect(failed).toMatchObject({ step: 1, document: 0 });
    expect(failed).not.toHaveProperty("cause");
    const rejecting: IngestionTransformation = { name: "rejects", transform: async () => { throw new Error(SENTINEL); } };
    await refusal(core.createIngestionPipeline({ transformations: [rejecting] }).run([doc("alpha.md", "x")]), "transform_failed");
    for (const output of [{ nodes: 1 }, [{ pageContent: 5, metadata: {} }], [{ pageContent: SENTINEL, metadata: [] }], [{ pageContent: SENTINEL, metadata: { when: new Date(0) } }], [{ pageContent: SENTINEL, metadata: {}, id: 7 }]]) {
      const malformed: IngestionTransformation = { name: "malformed", transform: () => output as unknown as Doc[] };
      const error = await refusal(core.createIngestionPipeline({ transformations: [malformed] }).run([doc("alpha.md", "x")]), "invalid_transform_output");
      expect(error).toMatchObject({ step: 0, document: 0 });
    }
    const tooMany: IngestionTransformation = { name: "many", transform: () => Array.from({ length: core.INGESTION_PIPELINE_LIMITS.nodesPerDocument + 1 }, () => ({ pageContent: "x", metadata: {} })) };
    await refusal(core.createIngestionPipeline({ transformations: [tooMany] }).run([doc("alpha.md", "x")]), "invalid_transform_output");
    const brokenGet: IngestionCache = { get: async () => { throw new Error(SENTINEL); }, put: async () => undefined };
    const brokenPut: IngestionCache = { get: async () => undefined, put: async () => { throw new Error(SENTINEL); } };
    for (const cache of [brokenGet, brokenPut]) {
      const error = await refusal(core.createIngestionPipeline({ transformations: [counting().step], cache, namespace: "ns" }).run([doc("alpha.md", "x")]), "cache_failed");
      expect(error).toMatchObject({ step: 0, document: 0 });
      expect(error).not.toHaveProperty("cause");
    }
  });

  it("an aborted signal rejects with aborted before any transformation; an abort during a step stops the next step", async () => {
    const { step, calls } = counting();
    const controller = new AbortController();
    controller.abort();
    await refusal(core.createIngestionPipeline({ transformations: [step], signal: controller.signal }).run(three()), "aborted");
    await refusal(core.createIngestionPipeline({ transformations: [step] }).run(three(), { signal: controller.signal }), "aborted");
    expect(calls.n).toBe(0);

    const during = new AbortController();
    const second = counting("second");
    const aborting: IngestionTransformation = { name: "aborts", transform: (nodes) => { during.abort(); return nodes; } };
    await refusal(core.createIngestionPipeline({ transformations: [aborting, second.step] }).run(three(), { signal: during.signal }), "aborted");
    expect(second.calls.n).toBe(0);

    // A step that ignores the signal and never settles still ends the run as aborted.
    const late = new AbortController();
    const stuck: IngestionTransformation = { name: "stuck", transform: () => new Promise<Doc[]>(() => { setTimeout(() => late.abort(), 5); }) };
    await refusal(core.createIngestionPipeline({ transformations: [stuck] }).run(three(), { signal: late.signal }), "aborted");
  });
});
