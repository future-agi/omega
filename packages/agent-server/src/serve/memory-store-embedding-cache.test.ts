import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAzureOpenAIEmbedder,
  createOpenAIEmbedder,
  createVertexEmbedder,
  type MemoryEmbedder,
  type MemoryEmbedding,
  type MemoryEmbeddingKind,
} from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { deployEnvNameProblem } from "../deploy/protocol.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { readMemoryStoreConfig } from "./memory-store-config.js";
import {
  serveEmbeddingCache,
  type ServeMemoryStoreEmbeddingCacheOptions,
} from "./memory-store-embedding-cache.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const DIM = 16;
const CHUNK = 64;
let directory: string;
let sequence = 0;
const handles: AgentServerHandle[] = [];
beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-store-embedding-cache-"));
});
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** A deterministic vector per text and kind, frozen so any write to it throws. */
function vectorOf(text: string, kind: MemoryEmbeddingKind | undefined, dim = DIM): number[] {
  const out: number[] = [];
  let seed = kind === "query" ? 7 : 3;
  for (let i = 0; i < text.length; i++) seed = (seed * 31 + text.charCodeAt(i)) % 1_000_003;
  for (let i = 0; i < dim; i++) {
    seed = (seed * 48_271) % 2_147_483_647;
    out.push((seed % 1000) / 1000 + 0.001);
  }
  return Object.freeze(out) as number[];
}

/** The counting stub: one embedMany call is split into 64-text chunks, each a provider request. */
function countingEmbedder(
  options: {
    id?: string;
    embedMany?: boolean;
    dim?: () => number;
    bad?: (text: string) => Partial<MemoryEmbedding> | undefined;
    /** Runs after the vectors of a call are made and before it answers: it may wait, or throw. */
    before?: (texts: readonly string[], kind: MemoryEmbeddingKind | undefined) => unknown;
    /** True: embedMany answers one result too few for documents, and `embed` gives a substitute it cannot mark. */
    short?: () => boolean;
  } = {},
) {
  const log = {
    calls: [] as Array<{ texts: readonly string[]; kind: MemoryEmbeddingKind | undefined }>,
    texts: 0,
    requests: 0,
    embedManyCalls: 0,
  };
  const one = (text: string, kind?: MemoryEmbeddingKind): MemoryEmbedding => {
    const override = options.bad?.(text);
    return { vector: vectorOf(text, kind, options.dim?.() ?? DIM), ...override };
  };
  const embedder: { id?: string } & MemoryEmbedder = {
    ...(options.id === undefined && "id" in options
      ? {}
      : { id: options.id ?? "counting-stub-v1" }),
    embed: (text, kind) => {
      log.calls.push({ texts: [text], kind });
      log.texts += 1;
      log.requests += 1;
      if (options.short?.() === true) return new Array(DIM).fill(1);
      return one(text, kind).vector;
    },
    ...(options.embedMany === false
      ? {}
      : {
          embedMany: async (texts: readonly string[], kind?: MemoryEmbeddingKind) => {
            log.calls.push({ texts: [...texts], kind });
            log.embedManyCalls += 1;
            const out: MemoryEmbedding[] = [];
            for (let start = 0; start < texts.length; start += CHUNK) {
              const chunk = texts.slice(start, start + CHUNK);
              log.requests += 1;
              log.texts += chunk.length;
              out.push(...chunk.map((text) => one(text, kind)));
            }
            await options.before?.(texts, kind);
            return kind === "document" && options.short?.() === true ? out.slice(1) : out;
          },
        }),
  };
  const take = () => {
    const snapshot = {
      texts: log.texts,
      requests: log.requests,
      embedManyCalls: log.embedManyCalls,
    };
    log.texts = 0;
    log.requests = 0;
    log.embedManyCalls = 0;
    log.calls = [];
    return snapshot;
  };
  return { embedder, log, take };
}

async function serve(
  embedder: MemoryEmbedder,
  embeddingCache?: ServeMemoryStoreEmbeddingCacheOptions,
  env?: NodeJS.ProcessEnv,
) {
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: FIXTURE,
    port: 0,
    token,
    storePath: path.join(directory, `store-${++sequence}.sqlite`),
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
    memoryStore: { embedder, ...(embeddingCache === undefined ? {} : { embeddingCache }) },
  });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(handle.url + route, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  const put = async (namespace: string[], key: string, text: string) => {
    expect(
      (await call("PUT", ITEMS, { namespace, key, value: { text }, index: ["text"] })).status,
    ).toBe(200);
  };
  const search = async (query: string, namespacePrefix: string[] = []) =>
    call("POST", SEARCH, { namespace_prefix: namespacePrefix, query, limit: 5 });
  return { call, put, search };
}

/** A 300-600 character value for item i. */
const valueText = (i: number) => `item ${i}: ` + "memory about the store, ".repeat(12 + (i % 12));
async function fill(served: Awaited<ReturnType<typeof serve>>, count: number) {
  for (let i = 0; i < count; i++)
    await served.put(["corpus"], `k${String(i).padStart(5, "0")}`, valueText(i));
}
const ranked = (answer: { body: any }) =>
  answer.body.items.map((item: any) => [item.key, item.score]);

describe("serve store opt-in embedding cache", () => {
  it("default: no option and no env makes exactly the uncached call, every search", async () => {
    const stub = countingEmbedder();
    const served = await serve(stub.embedder);
    await served.put(["a"], "one", "first text");
    await served.put(["a"], "two", "second text");
    for (let i = 0; i < 2; i++) {
      expect((await served.search("question")).status).toBe(200);
      expect(stub.log.calls).toEqual([
        { texts: ["first text", "second text"], kind: "document" },
        { texts: ["question"], kind: "query" },
      ]);
      stub.take();
    }
  });

  it("1k items: texts, provider requests and embedMany calls per search, cache off vs on", async () => {
    const N = 1_000;
    const off = countingEmbedder();
    const offServed = await serve(off.embedder);
    await fill(offServed, N);
    const on = countingEmbedder();
    const onServed = await serve(on.embedder, { maxEntries: 20_000, maxBytes: 256 * 1024 * 1024 });
    await fill(onServed, N);
    const half = countingEmbedder();
    const halfServed = await serve(half.embedder, {
      maxEntries: N / 2,
      maxBytes: 256 * 1024 * 1024,
    });
    await fill(halfServed, N);

    // Cache off: ceil(1000 / 64) = 16 document requests plus 1 query request, on every search.
    const offFirst = await offServed.search("where is the store");
    expect(off.take()).toEqual({ texts: 1_001, requests: 17, embedManyCalls: 2 });
    const offSecond = await offServed.search("where is the store");
    expect(off.take()).toEqual({ texts: 1_001, requests: 17, embedManyCalls: 2 });
    const offOther = await offServed.search("another question");
    expect(off.take()).toEqual({ texts: 1_001, requests: 17, embedManyCalls: 2 });

    const cold = await onServed.search("where is the store");
    expect(on.take()).toEqual({ texts: 1_001, requests: 17, embedManyCalls: 2 });
    const warm = await onServed.search("where is the store");
    expect(on.take()).toEqual({ texts: 1, requests: 1, embedManyCalls: 1 });
    const warmOther = await onServed.search("another question");
    expect(on.take()).toEqual({ texts: 1, requests: 1, embedManyCalls: 1 });
    // Same results, same exact scores: the cached doubles are the provider's, and the route did not change them.
    expect(ranked(cold)).toEqual(ranked(offFirst));
    expect(ranked(warm)).toEqual(ranked(offSecond));
    expect(ranked(warmOther)).toEqual(ranked(offOther));

    // One PUT changes one field: only it and the query are embedded.
    await onServed.put(["corpus"], "k00007", "a changed value for item seven");
    expect((await onServed.search("where is the store")).status).toBe(200);
    expect(on.take()).toEqual({ texts: 2, requests: 2, embedManyCalls: 2 });
    await offServed.put(["corpus"], "k00007", "a changed value for item seven");
    expect(ranked(await onServed.search("another question"))).toEqual(
      ranked(await offServed.search("another question")),
    );
    on.take();
    off.take();

    // Cap at half the corpus: a sequential scan keeps re-embedding the half it evicted, never more.
    expect((await halfServed.search("where is the store")).status).toBe(200);
    expect(half.take()).toEqual({ texts: 1_001, requests: 17, embedManyCalls: 2 });
    for (let i = 0; i < 2; i++) {
      expect((await halfServed.search("where is the store")).status).toBe(200);
      expect(half.take()).toEqual({ texts: 501, requests: 9, embedManyCalls: 2 });
    }
  }, 120_000);

  it("a 503 caches nothing and the next search recovers; a changed space under the same id costs one 503", async () => {
    let poison: Partial<MemoryEmbedding> | undefined = { degraded: true };
    const stub = countingEmbedder({ bad: (text) => (text === "bad text" ? poison : undefined) });
    const served = await serve(stub.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    await served.put(["a"], "good", "good text");
    await served.put(["a"], "bad", "bad text");
    for (const value of [
      { degraded: true },
      { vector: new Array(DIM).fill(0) },
      { vector: [Number.NaN, ...new Array(DIM - 1).fill(1)] },
    ]) {
      poison = value;
      expect((await served.search("q")).status).toBe(503);
      expect(stub.take().texts).toBe(3);
      poison = value; // Still bad: nothing was cached, so both documents are embedded again.
      expect((await served.search("q")).status).toBe(503);
      expect(stub.take().texts).toBe(3);
    }
    poison = undefined;
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(3);
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(1);

    let dim = DIM;
    const shifting = countingEmbedder({ dim: () => dim });
    const second = await serve(shifting.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    await second.put(["a"], "one", "first text");
    expect((await second.search("q")).status).toBe(200);
    shifting.take();
    dim = DIM * 2; // The space changes under the same id: cached vectors no longer match the query.
    expect((await second.search("q")).status).toBe(503);
    expect(shifting.take().texts).toBe(1);
    expect((await second.search("q")).status).toBe(200);
    expect(shifting.take().texts).toBe(2);
  });

  it("a failed or degraded provider answer drops nothing, and keeps nothing of its own search", async () => {
    let failure: "throws" | "degraded" | "degraded document" | undefined;
    const stub = countingEmbedder({
      bad: (text) =>
        (text === "q" && failure === "degraded") ||
        (text.startsWith("new text") && failure === "degraded document")
          ? { degraded: true }
          : undefined,
      before: (_texts, kind) => {
        if (kind === "query" && failure === "throws") throw new Error("429");
      },
    });
    const served = await serve(stub.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    await served.put(["a"], "one", "first text");
    await served.put(["a"], "two", "second text");
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(3);
    for (const [index, kind] of (["throws", "degraded", "degraded document"] as const).entries()) {
      failure = kind;
      await served.put(["a"], `new-${index}`, `new text ${index}`);
      expect((await served.search("q")).status).toBe(503);
      expect(stub.take().texts).toBe(2);
      failure = undefined;
      // The new text again and the query. The vectors that were cached before the failure still serve.
      expect((await served.search("q")).status).toBe(200);
      expect(stub.take().texts).toBe(2);
      expect((await served.search("q")).status).toBe(200);
      expect(stub.take().texts).toBe(1);
    }
  });

  it("a changed vector length costs one 503 over all namespaces, and a search from before it puts nothing back", async () => {
    let dim = DIM;
    let release = () => {};
    let waiting = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    const stub = countingEmbedder({
      dim: () => dim,
      before: (texts, kind) => {
        if (kind !== "query" || texts[0] !== "slow") return undefined;
        waiting();
        return gate;
      },
    });
    const served = await serve(stub.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    for (const name of ["a", "b", "c"]) await served.put([name], "k", `text of ${name}`);
    for (const name of ["a", "b"]) expect((await served.search("q", [name])).status).toBe(200);
    const slow = served.search("slow", ["c"]); // Its vectors are of the old length; it answers last.
    await reached;
    dim = DIM * 2;
    expect((await served.search("q", ["a"])).status).toBe(503);
    expect((await served.search("q", ["b"])).status).toBe(200);
    release();
    expect((await slow).status).toBe(200);
    stub.take();
    expect((await served.search("q", ["c"])).status).toBe(200);
    expect(stub.take().texts).toBe(2);
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(2); // Only a's text is still missing.
  });

  it("vectors of the one-by-one fallback after a wrong embedMany count are not cached", async () => {
    let short = true;
    const stub = countingEmbedder({ short: () => short });
    const plain = countingEmbedder();
    const served = await serve(stub.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    const plainServed = await serve(plain.embedder);
    for (const target of [served, plainServed]) {
      await target.put(["a"], "one", "first text");
      await target.put(["a"], "two", "second text");
    }
    expect((await served.search("q")).status).toBe(200); // As without the cache.
    short = false;
    stub.take();
    const healthy = await served.search("q");
    expect(stub.take().texts).toBe(3);
    expect(ranked(healthy)).toEqual(ranked(await plainServed.search("q")));
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(1);
  });

  it("searches at the same time, with a PUT and a DELETE in between, rank as without the cache", async () => {
    const texts = 6;
    let gate: Promise<void> | undefined;
    let waiting = () => {};
    const stub = countingEmbedder({
      before: (_texts, kind) => {
        if (kind !== "document") return undefined;
        waiting();
        return gate;
      },
    });
    const plain = countingEmbedder();
    // Exactly room for the corpus.
    const served = await serve(stub.embedder, {
      maxEntries: texts,
      maxBytes: texts * (8 * DIM + 2 * 64 + 160),
    });
    const plainServed = await serve(plain.embedder);
    const both = [served, plainServed];
    for (const target of both)
      for (let i = 0; i < texts; i++) await target.put(["a"], `k${i}`, `text ${i}`);
    const expected = ranked(await plainServed.search("q"));
    for (const answer of await Promise.all([1, 2, 3].map(() => served.search("q"))))
      expect(ranked(answer)).toEqual(expected);
    stub.take();
    expect(ranked(await served.search("q"))).toEqual(expected);
    expect(stub.take().texts).toBe(1);

    let release = () => {};
    gate = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    await served.put(["a"], "k5", "written before the search");
    await plainServed.put(["a"], "k5", "written before the search");
    const before = await plainServed.search("q");
    const running = served.search("q");
    await reached;
    for (const target of both) {
      await target.put(["a"], "k1", "written during the search");
      const item = new URLSearchParams({ namespace: JSON.stringify(["a"]), key: "k2" });
      const removed = await target.call("DELETE", `${ITEMS}?${item}`);
      expect(removed.status).toBe(200);
    }
    gate = undefined;
    release();
    expect(ranked(await running)).toEqual(ranked(before)); // It ranks the rows it read, as without the cache.
    stub.take();
    const after = await served.search("q");
    expect(stub.take().texts).toBe(2);
    expect(ranked(after)).toEqual(ranked(await plainServed.search("q")));
    expect(after.body.items.map((item: any) => item.key)).not.toContain("k2");
  });

  it("many rows with one text take time in step with the rows", async () => {
    const cache = serveEmbeddingCache({ maxEntries: 10, maxBytes: 1_000_000 })!;
    const stub = countingEmbedder();
    const rows = Array.from({ length: 60_000 }, () => ["[]", "one text"] as const);
    const started = performance.now();
    const pass = cache.open(stub.embedder, "counting-stub-v1", rows)!;
    // About 0.3 s. Work that grows with the square of the rows takes over 20 s on the same machine.
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(await pass.documents).toHaveLength(rows.length);
    expect(stub.take().texts).toBe(1);
  });

  it("a hit is the provider's vector, holes included, so it passes the same checks", async () => {
    const holed = new Array<number>(DIM); // The route's checks pass over a hole and the score reads it as 0.
    holed[0] = 1;
    holed[2] = 2;
    const sparse = countingEmbedder({
      bad: (text) => (text === "holed" ? { vector: holed } : undefined),
    });
    const served = await serve(sparse.embedder, { maxEntries: 10, maxBytes: 1_000_000 });
    await served.put(["a"], "k", "holed");
    const first = await served.search("q");
    expect(first.status).toBe(200);
    expect(await served.search("q")).toEqual(first);
  });

  it("namespaces are isolated, an id change misses, and embedders without an id or embedMany skip the cache", async () => {
    const stub = countingEmbedder();
    const served = await serve(stub.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
    await served.put(["a"], "k", "same text");
    await served.put(["a"], "k2", "same text"); // Same namespace, same text: embedded once.
    expect((await served.search("q", ["a"])).status).toBe(200);
    expect(stub.take().texts).toBe(2);
    await served.put(["b"], "k", "same text");
    expect((await served.search("q", ["b"])).status).toBe(200);
    expect(stub.take().texts).toBe(2);
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(1);
    (stub.embedder as { id?: string }).id = "counting-stub-v2";
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(3);

    for (const skipped of [
      countingEmbedder({ id: undefined }),
      countingEmbedder({ embedMany: false }),
    ]) {
      const plain = await serve(skipped.embedder, { maxEntries: 100, maxBytes: 1_000_000 });
      await plain.put(["a"], "one", "first text");
      await plain.put(["a"], "two", "second text");
      for (let i = 0; i < 2; i++) {
        expect((await plain.search("q")).status).toBe(200);
        expect(skipped.take().texts).toBe(3);
      }
    }
  });

  it("an embedder that caches per text gains nothing from the cache", async () => {
    const counts: number[] = [];
    const selfCaching = () => {
      const own = new Map<string, number[]>();
      let provider = 0;
      const embedder: MemoryEmbedder = {
        id: "self-caching-v1",
        embed: (text, kind) => vectorOf(text, kind),
        embedMany: async (texts, kind) =>
          texts.map((text) => {
            const key = `${kind}:${text}`;
            if (!own.has(key)) {
              provider += 1;
              own.set(key, vectorOf(text, kind));
            }
            return { vector: own.get(key)! };
          }),
      };
      return {
        embedder,
        take: () => {
          const n = provider;
          provider = 0;
          return n;
        },
      };
    };
    for (const cache of [undefined, { maxEntries: 100, maxBytes: 1_000_000 }]) {
      const stub = selfCaching();
      const served = await serve(stub.embedder, cache);
      for (let i = 0; i < 20; i++) await served.put(["a"], `k${i}`, valueText(i));
      for (const query of ["q", "q", "other"]) {
        expect((await served.search(query)).status).toBe(200);
        counts.push(stub.take());
      }
    }
    expect(counts).toEqual([21, 0, 1, 21, 0, 1]);
  });

  it("an embedder of @omega/core keeps its vectors itself: the cache leaves it alone", async () => {
    const options = {
      apiKey: "test-key",
      dimensions: DIM,
      fetch: (async () => {
        throw new Error("no network");
      }) as typeof fetch,
    };
    const own = countingEmbedder().embedder;
    const embedders: MemoryEmbedder[] = [
      createOpenAIEmbedder(options),
      createAzureOpenAIEmbedder({
        ...options,
        endpoint: "https://example.invalid",
        deployment: "d",
      }),
      createVertexEmbedder({
        dimensions: DIM,
        fetch: options.fetch,
        project: "p",
        getToken: () => "t",
      }),
    ];
    const cache = serveEmbeddingCache({ maxEntries: 10, maxBytes: 1_000_000 })!;
    for (const embedder of embedders) {
      expect(typeof embedder.embedMany, embedder.id).toBe("function");
      expect(cache.open(embedder, embedder.id, [["[]", "x"]]), embedder.id).toBeUndefined();
    }
    expect(cache.open(own, own.id, [["[]", "x"]])).toBeDefined(); // One of your own without a cache.
  });

  it("evicts by count and by bytes, and never stores an entry larger than maxBytes", async () => {
    const entryBytes = 8 * DIM + 2 * 64 + 160;
    for (const [bounds, warmTexts] of [
      // Three of six held: the warm search embeds the three evicted texts and the query.
      [{ maxEntries: 3, maxBytes: 1_000_000 }, 4],
      [{ maxEntries: 100, maxBytes: entryBytes * 3 }, 4],
      [{ maxEntries: 100, maxBytes: entryBytes - 1 }, 7],
      [{ maxEntries: 6, maxBytes: entryBytes * 6 }, 1],
    ] as Array<[ServeMemoryStoreEmbeddingCacheOptions, number]>) {
      const stub = countingEmbedder();
      const served = await serve(stub.embedder, bounds);
      for (let i = 0; i < 6; i++) await served.put(["a"], `k${i}`, `text ${i}`);
      expect((await served.search("q")).status).toBe(200);
      expect(stub.take().texts).toBe(7);
      expect((await served.search("q")).status).toBe(200);
      expect(stub.take().texts).toBe(warmTexts);
    }
  });

  it("hits share the cached array without a copy, and bounds must be positive safe integers", async () => {
    const cache = serveEmbeddingCache({ maxEntries: 10, maxBytes: 1_000_000 })!;
    const stub = countingEmbedder();
    const first = cache.open(stub.embedder, "counting-stub-v1", [["[]", "x"]])!;
    const fresh = await first.documents;
    first.commit();
    const a = await cache.open(stub.embedder, "counting-stub-v1", [["[]", "x"]])!.documents;
    const b = await cache.open(stub.embedder, "counting-stub-v1", [["[]", "x"]])!.documents;
    expect(a[0]!.vector).toBe(b[0]!.vector);
    expect(a[0]!.vector).not.toBe(fresh[0]!.vector); // Copied once, when stored.
    expect(a[0]!.vector).toEqual(fresh[0]!.vector);
    expect(cache.open(stub.embedder, undefined, [["[]", "x"]])).toBeUndefined();

    const entryBytes = 8 * DIM + 2 * 64 + 160;
    const embedded = async (
      target: typeof cache,
      items: ReadonlyArray<readonly [string, string]>,
      embedder: MemoryEmbedder = stub.embedder,
      identity = "counting-stub-v1",
    ) => {
      stub.take();
      const pass = target.open(embedder, identity, items)!;
      await pass.documents;
      pass.commit();
      return stub.take().texts;
    };

    // The key: the declared dimensions, where one part ends, and every UTF-16 unit.
    const keyed = serveEmbeddingCache({ maxEntries: 100, maxBytes: 1_000_000 })!;
    const declared = (dimensions: number) => ({ ...stub.embedder, dimensions });
    expect(await embedded(keyed, [["[]", "x"]])).toBe(1);
    expect(await embedded(keyed, [["[]", "x"]], declared(DIM))).toBe(1);
    expect(await embedded(keyed, [["[]", "x"]], declared(DIM))).toBe(0);
    expect(await embedded(keyed, [["[]", "x"]], declared(1), "space-")).toBe(1);
    expect(await embedded(keyed, [["[]", "x"]], stub.embedder, "space-1")).toBe(1);
    expect(
      await embedded(keyed, [
        ["[]", "\ud800"],
        ["[]", "\ud801"],
      ]),
    ).toBe(2);

    // An entry that is too large pushes nothing out. Two searches that store the same text count it once.
    const three = serveEmbeddingCache({ maxEntries: 10, maxBytes: 3 * entryBytes })!;
    expect(await embedded(three, [["[]", "oldest"]])).toBe(1);
    const large = countingEmbedder({ dim: () => 10 * DIM });
    const oversized = three.open(large.embedder, "large-v1", [["[]", "large"]])!;
    await oversized.documents;
    oversized.commit();
    const twice = [1, 2].map(
      () =>
        three.open(stub.embedder, "counting-stub-v1", [
          ["[]", "x"],
          ["[]", "y"],
        ])!,
    );
    for (const pass of twice) await pass.documents;
    for (const pass of twice) pass.commit();
    expect(
      await embedded(three, [
        ["[]", "oldest"],
        ["[]", "x"],
        ["[]", "y"],
      ]),
    ).toBe(0);

    // Emptied by a query vector of another length: the full byte bound is free again.
    const tight = serveEmbeddingCache({ maxEntries: 10, maxBytes: 2 * entryBytes })!;
    const items = [
      ["[]", "x"],
      ["[]", "y"],
    ] as const;
    for (const [length, texts] of [
      [DIM, 2],
      [DIM, 0],
      [DIM * 2, 0],
      [DIM, 2],
      [DIM, 0],
    ] as const) {
      stub.take();
      const pass = tight.open(stub.embedder, "counting-stub-v1", items)!;
      await pass.documents;
      expect(stub.take().texts).toBe(texts);
      if (length === DIM) pass.commit();
      else {
        pass.refuse({ vector: new Array(length).fill(0) }); // Says nothing about the space.
        pass.refuse({ vector: new Array(length).fill(1), degraded: true });
        await tight.open(stub.embedder, "counting-stub-v1", items)!.documents;
        expect(stub.take().texts).toBe(0);
        pass.refuse({ vector: new Array(length).fill(1) });
      }
    }
    expect(serveEmbeddingCache(undefined)).toBeUndefined();
    for (const bad of [
      { maxEntries: 0, maxBytes: 1 },
      { maxEntries: 1, maxBytes: 1.5 },
      { maxEntries: 1 },
      { maxEntries: 2 ** 53, maxBytes: 1 },
    ]) {
      expect(() => serveEmbeddingCache(bad as ServeMemoryStoreEmbeddingCacheOptions)).toThrow(
        /^Invalid memory store embedding cache bounds$/,
      );
    }
  });

  it("bad bounds in the option stop startup before a store is opened, and deployments may set both names", async () => {
    const embeddingCache = { maxEntries: 0, maxBytes: 1 };
    const storePath = path.join(directory, "never-opened.sqlite");
    const { embedder } = countingEmbedder();
    await expect(
      startAgentServer({
        projectPath: FIXTURE,
        port: 0,
        token: mintServeToken(),
        storePath,
        memoryStore: { embedder, embeddingCache },
      }),
    ).rejects.toThrow(/^Invalid memory store embedding cache bounds$/);
    expect(existsSync(storePath)).toBe(false);
    for (const name of ["OMEGA_STORE_EMBEDDING_CACHE_ENTRIES", "OMEGA_STORE_EMBEDDING_CACHE_BYTES"])
      expect(deployEnvNameProblem(name)).toBeUndefined();
  });

  it("env: both variables are required, bad values stop startup, and an explicit option wins", async () => {
    const root = process.cwd();
    const options = { clock: () => 1 };
    expect(await readMemoryStoreConfig(root, undefined, {}, false)).toBeUndefined();
    expect(await readMemoryStoreConfig(root, options, {}, false)).toBe(options);
    expect(
      await readMemoryStoreConfig(
        root,
        options,
        {
          OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "20000",
          OMEGA_STORE_EMBEDDING_CACHE_BYTES: "268435456",
        },
        false,
      ),
    ).toEqual({ ...options, embeddingCache: { maxEntries: 20_000, maxBytes: 268_435_456 } });
    const explicit = { embeddingCache: { maxEntries: 5, maxBytes: 5_000 } };
    expect(
      await readMemoryStoreConfig(
        root,
        explicit,
        { OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "x" },
        false,
      ),
    ).toBe(explicit);
    for (const env of [
      { OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "10" },
      { OMEGA_STORE_EMBEDDING_CACHE_BYTES: "10" },
      { OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "0", OMEGA_STORE_EMBEDDING_CACHE_BYTES: "10" },
      { OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "10", OMEGA_STORE_EMBEDDING_CACHE_BYTES: "1e6" },
      {
        OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "10",
        OMEGA_STORE_EMBEDDING_CACHE_BYTES: "9007199254740993",
      },
      { OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "", OMEGA_STORE_EMBEDDING_CACHE_BYTES: "10" },
      // Checked before the embedder module is resolved, so the message stays the cache's own.
      { OMEGA_STORE_EMBEDDER: "./missing.mjs#embedder", OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "10" },
    ]) {
      await expect(readMemoryStoreConfig(root, undefined, env, false)).rejects.toThrow(
        /^Invalid memory store embedding cache configuration$/,
      );
    }
    await expect(
      readMemoryStoreConfig(
        root,
        undefined,
        {
          OMEGA_STORE_EMBEDDER: "./missing.mjs#embedder",
          OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "10",
          OMEGA_STORE_EMBEDDING_CACHE_BYTES: "10000",
        },
        false,
      ),
    ).rejects.toThrow(/^Invalid memory store embedder configuration$/);

    // The env switch applies to an embedder passed in code.
    const stub = countingEmbedder();
    const served = await serve(stub.embedder, undefined, {
      OMEGA_STORE_EMBEDDING_CACHE_ENTRIES: "100",
      OMEGA_STORE_EMBEDDING_CACHE_BYTES: "1000000",
    });
    await served.put(["a"], "one", "first text");
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(2);
    expect((await served.search("q")).status).toBe(200);
    expect(stub.take().texts).toBe(1);
  });
});
