import { describe, expect, it } from "vitest";

import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createVertexEmbedder, lexicalFallbackEmbed, type BatchMemoryEmbedder } from "./vertex-embedder.js";

/**
 * ONE failure contract for every hosted embedder, run against a scripted `fetch` that speaks each
 * vendor's wire format. The contract is Omega's, not the vendor's: a failed call never throws, it
 * returns the deterministic lexical vector marked `degraded`, calls `onFallback` once per failed chunk,
 * keeps already-fetched chunks real, retries on the next call, and never caches a fallback as real.
 */
const DIMS = 4;
const SECRET = "sk-contract-secret-123456";

type Mode = "ok" | "http429" | "http500" | "badjson" | "short" | "nan" | "wrongdim" | "network" | "hang" | "reversed" | "dupindex";

/** One vendor: how to build the embedder over a fetch, and how to answer one request in each mode. */
interface Vendor {
  readonly name: string;
  readonly asymmetric: boolean;
  readonly perTextRequests: boolean;
  readonly maxBatchCap?: number;
  readonly build: (fetchImpl: typeof fetch, extra: { maxBatch?: number; onFallback: (r: string) => void; timeoutMs?: number }) => BatchMemoryEmbedder;
  /** The texts a request body carries. */
  readonly texts: (body: Record<string, unknown>) => string[];
  /** A 200 body for these texts with these vectors. */
  readonly ok: (vectors: number[][], mode: Mode) => unknown;
}

const vec = (text: string): number[] => [text.length, 1, 0, 0];

const openAIShape = (vectors: number[][], mode: Mode) => ({
  data: (mode === "reversed" ? [...vectors.map((embedding, index) => ({ index, embedding }))].reverse() : vectors.map((embedding, index) => ({ index, embedding })))
    .map((entry, position) => (mode === "dupindex" ? { ...entry, index: 0 } : entry)),
});

const VENDORS: Vendor[] = [
  {
    name: "openai",
    asymmetric: false,
    perTextRequests: false,
    build: (fetchImpl, x) => createOpenAIEmbedder({ apiKey: SECRET, model: "text-embedding-3-small", dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => b.input as string[],
    ok: openAIShape
  },
  {
    name: "gemini",
    asymmetric: false,
    perTextRequests: false,
    build: (fetchImpl, x) => createGeminiEmbedder({ apiKey: SECRET, dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => b.input as string[],
    ok: openAIShape
  },
  {
    name: "azure",
    asymmetric: false,
    perTextRequests: false,
    build: (fetchImpl, x) =>
      createAzureOpenAIEmbedder({ endpoint: "https://example.openai.azure.com", deployment: "emb", apiKey: SECRET, dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => b.input as string[],
    ok: openAIShape
  },
  {
    name: "cohere",
    asymmetric: true,
    perTextRequests: false,
    maxBatchCap: 96,
    build: (fetchImpl, x) => createCohereEmbedder({ apiKey: SECRET, dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => b.texts as string[],
    ok: (vectors) => ({ embeddings: { float: vectors } })
  },
  {
    name: "bedrock",
    asymmetric: false,
    perTextRequests: true,
    build: (fetchImpl, x) =>
      createBedrockEmbedder({ apiKey: SECRET, region: "us-east-1", dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => [b.inputText as string],
    ok: (vectors) => ({ embedding: vectors[0] })
  },
  {
    name: "vertex",
    asymmetric: true,
    perTextRequests: false,
    build: (fetchImpl, x) => createVertexEmbedder({ getToken: () => SECRET, project: "p", dimensions: DIMS, fetch: fetchImpl, ...x }),
    texts: (b) => (b.instances as { content: string }[]).map((i) => i.content),
    ok: (vectors) => ({ predictions: vectors.map((values) => ({ embeddings: { values } })) })
  }
];

interface Script {
  readonly calls: { texts: string[]; headers: Headers; signal: AbortSignal | undefined }[];
  readonly fetch: typeof fetch;
}

/** `modeFor(callIndex)` picks how the call goes; the default is a good answer. */
function scripted(vendor: Vendor, modeFor: (call: number) => Mode = () => "ok"): Script {
  const calls: Script["calls"] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const texts = vendor.texts(body);
    const call = calls.length;
    calls.push({ texts, headers: new Headers(init?.headers), signal: init?.signal ?? undefined });
    const mode = modeFor(call);
    if (mode === "http429") return new Response(`rate limited ${SECRET}`.slice(0, 12), { status: 429 });
    if (mode === "http500") return new Response("boom", { status: 500 });
    if (mode === "badjson") return new Response("<html>not json", { status: 200 });
    if (mode === "network") throw new TypeError("fetch failed");
    if (mode === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    }
    let vectors = texts.map(vec);
    if (mode === "short") vectors = vectors.slice(0, Math.max(0, vectors.length - 1));
    if (mode === "nan") vectors = vectors.map((v, i) => (i === 0 ? [v[0]!, null as unknown as number, 0, 0] : v));
    if (mode === "wrongdim") vectors = vectors.map((v) => v.slice(0, 3));
    const payload = vendor.ok(vectors, mode);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetch: fetchImpl };
}

function harness(vendor: Vendor, modeFor?: (call: number) => Mode, extra: { maxBatch?: number; timeoutMs?: number } = {}) {
  const script = scripted(vendor, modeFor);
  const reasons: string[] = [];
  const embedder = vendor.build(script.fetch, { ...extra, onFallback: (reason) => reasons.push(reason) });
  return { script, reasons, embedder };
}

describe.each(VENDORS)("$name embedder failure contract", (vendor) => {
  const kind = vendor.asymmetric ? ("document" as const) : undefined;
  const callsFor = (texts: number, maxBatch: number) => (vendor.perTextRequests ? texts : Math.ceil(texts / maxBatch));

  it("a good answer returns real, non-degraded vectors in input order", async () => {
    const { embedder, reasons, script } = harness(vendor);
    const out = await embedder.embedMany!(["a", "bb", "ccc"], kind);
    expect(out.map((e) => e.vector[0])).toEqual([1, 2, 3]);
    expect(out.every((e) => e.degraded !== true)).toBe(true);
    expect(reasons).toEqual([]);
    expect(script.calls.length).toBe(callsFor(3, 64) === 1 && !vendor.perTextRequests ? 1 : 3);
  });

  for (const mode of ["http429", "http500", "badjson", "short", "nan", "wrongdim", "network"] as const) {
    it(`${mode}: never throws, degrades to the lexical vector, reports once, and retries next call`, async () => {
      let failing = true;
      const { embedder, reasons, script } = harness(vendor, () => (failing ? mode : "ok"));
      const out = await embedder.embedMany!(["alpha beta", "gamma"], kind);
      expect(out.every((e) => e.degraded === true)).toBe(true);
      expect(out[0]!.vector).toEqual(lexicalFallbackEmbed("alpha beta", DIMS));
      expect(out[1]!.vector).toEqual(lexicalFallbackEmbed("gamma", DIMS));
      // one report per failed chunk; Bedrock sends one request per text but still one chunk
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).not.toContain(SECRET);
      const before = script.calls.length;
      failing = false;
      const again = await embedder.embedMany!(["alpha beta", "gamma"], kind);
      expect(script.calls.length).toBeGreaterThan(before);
      expect(again.every((e) => e.degraded !== true)).toBe(true);
      expect(again[0]!.vector).toEqual(vec("alpha beta"));
      // and now the real vector is cached: no further call
      const settled = script.calls.length;
      await embedder.embedMany!(["alpha beta"], kind);
      expect(script.calls.length).toBe(settled);
    });
  }

  it("a failing chunk degrades only itself; earlier chunks stay real and cached", async () => {
    const { embedder, reasons, script } = harness(vendor, (call) => (call >= (vendor.perTextRequests ? 2 : 1) ? "http500" : "ok"), { maxBatch: 2 });
    const texts = ["t1", "t22", "t333", "t4444", "t55555"];
    const out = await embedder.embedMany!(texts, kind);
    if (vendor.perTextRequests) {
      // chunk 1 = texts 0-1 (requests 0,1) ok; chunk 2 requests fail
      expect(out.map((e) => e.degraded === true)).toEqual([false, false, true, true, true]);
    } else {
      expect(out.map((e) => e.degraded === true)).toEqual([false, false, true, true, true]);
    }
    expect(out[0]!.vector).toEqual(vec("t1"));
    expect(reasons.length).toBeGreaterThanOrEqual(1);
    const seen = script.calls.length;
    await embedder.embedMany!(["t1", "t22"], kind);
    expect(script.calls.length).toBe(seen);
  });

  it("an empty or whitespace text is a zero vector with no provider call, not a degradation", async () => {
    const { embedder, reasons, script } = harness(vendor);
    const out = await embedder.embedMany!(["", "   ", "\n"], kind);
    expect(script.calls).toHaveLength(0);
    expect(reasons).toEqual([]);
    expect(out.every((e) => e.degraded !== true && e.vector.every((v) => v === 0) && e.vector.length === DIMS)).toBe(true);
  });

  it("an empty text in a batch does not poison its neighbours", async () => {
    const { embedder, script } = harness(vendor);
    const out = await embedder.embedMany!(["real text", "", "more"], kind);
    expect(out.map((e) => e.degraded === true)).toEqual([false, false, false]);
    expect(script.calls.flatMap((c) => c.texts)).not.toContain("");
  });

  it("deduplicates identical texts inside one batch", async () => {
    const { embedder, script } = harness(vendor);
    const out = await embedder.embedMany!(["same", "same", "other", "same"], kind);
    expect(out.map((e) => e.vector[0])).toEqual([4, 4, 5, 4]);
    expect(script.calls.flatMap((c) => c.texts).filter((t) => t === "same")).toHaveLength(1);
  });

  it("an empty batch makes no call and returns nothing", async () => {
    const { embedder, script } = harness(vendor);
    expect(await embedder.embedMany!([], kind)).toEqual([]);
    expect(await embedder.embedBatch([], kind)).toEqual([]);
    expect(script.calls).toHaveLength(0);
  });

  it("a hung request is aborted by the timeout and degrades instead of hanging", async () => {
    const { embedder, reasons } = harness(vendor, () => "hang", { timeoutMs: 40 });
    const started = Date.now();
    const out = await embedder.embedMany!(["slow"], kind);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out[0]!.degraded).toBe(true);
    expect(reasons).toHaveLength(1);
  });

  it("sends the key only in the request headers and never exposes it on the embedder or in reports", async () => {
    const { embedder, script, reasons } = harness(vendor, () => "http500");
    await embedder.embedMany!(["x"], kind);
    expect(JSON.stringify(Object.entries(embedder).map(([k, v]) => [k, typeof v === "function" ? "fn" : v]))).not.toContain(SECRET);
    expect(reasons.join(" ")).not.toContain(SECRET);
    const auth = script.calls[0]!.headers.get("authorization") ?? script.calls[0]!.headers.get("api-key") ?? script.calls[0]!.headers.get("x-api-key") ?? "";
    expect(auth).toContain(SECRET);
  });

  it("embed() of one text agrees with embedMany() and is fail-soft", async () => {
    const { embedder } = harness(vendor, () => "http500");
    const single = await embedder.embed("one text", kind);
    expect(single).toEqual(lexicalFallbackEmbed("one text", DIMS));
  });

  it("property loop: n texts and any maxBatch make ceil(distinct/maxBatch) calls and keep order", async () => {
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 12; round += 1) {
      const n = rand(40);
      const maxBatch = 1 + rand(9);
      const texts = Array.from({ length: n }, (_, i) => `text-${rand(25)}-${"z".repeat(i % 3)}`);
      const { embedder, script } = harness(vendor, undefined, { maxBatch });
      const out = await embedder.embedMany!(texts, kind);
      expect(out.map((e) => e.vector[0])).toEqual(texts.map((t) => t.length));
      const distinct = new Set(texts).size;
      const effective = Math.min(maxBatch, vendor.maxBatchCap ?? maxBatch);
      expect(script.calls.length, `n=${n} maxBatch=${maxBatch}`).toBe(callsFor(distinct, effective));
      for (const call of script.calls) if (!vendor.perTextRequests) expect(call.texts.length).toBeLessThanOrEqual(effective);
    }
  });

  it("two concurrent embeds of the same text both resolve to the same real vector", async () => {
    const { embedder } = harness(vendor);
    const [a, b] = await Promise.all([embedder.embed("shared text", kind), embedder.embed("shared text", kind)]);
    expect(a).toEqual(b);
    expect(a).toEqual(vec("shared text"));
  });
});

describe.each(VENDORS.filter((v) => v.name === "openai" || v.name === "gemini" || v.name === "azure"))("$name response ordering", (vendor) => {
  it("restores input order from the response `index`", async () => {
    const { embedder } = harness(vendor, () => "reversed");
    const out = await embedder.embedMany!(["a", "bb", "ccc"]);
    expect(out.map((e) => e.vector[0])).toEqual([1, 2, 3]);
    expect(out.every((e) => e.degraded !== true)).toBe(true);
  });
  it("a response that repeats an index (one input unanswered) degrades instead of mis-assigning a vector", async () => {
    const { embedder, reasons } = harness(vendor, () => "dupindex");
    const out = await embedder.embedMany!(["a", "bb", "ccc"]);
    expect(out.every((e) => e.degraded === true)).toBe(true);
    expect(reasons).toHaveLength(1);
  });
});

describe("asymmetric embedders keep document and query vectors apart", () => {
  for (const vendor of VENDORS.filter((v) => v.asymmetric)) {
    it(`${vendor.name}: the same text embedded as document then query is two calls`, async () => {
      const { embedder, script } = harness(vendor);
      await embedder.embedMany!(["same"], "document");
      await embedder.embedMany!(["same"], "query");
      expect(script.calls).toHaveLength(2);
      await embedder.embedMany!(["same"], "document");
      expect(script.calls).toHaveLength(2);
    });
  }
});
