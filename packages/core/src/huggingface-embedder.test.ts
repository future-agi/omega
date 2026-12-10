import { beforeEach, describe, expect, it, vi } from "vitest";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The Hugging Face embedders against a recording fake `fetch` that speaks Text Embeddings Inference's `/embed`
 * (https://huggingface.github.io/text-embeddings-inference) and the Hugging Face Inference feature-extraction route:
 * no network, no key.
 */

// Loaded in beforeEach so a missing module fails every test by name instead of failing collection.
let hf: typeof import("./huggingface-embedder.js");
beforeEach(async () => { hf = await import("./huggingface-embedder.js"); });

const KEY = "test-key-value";
const DIMS = 4;

interface Call { url: string; method: string | undefined; headers: Record<string, string>; body: Record<string, unknown>; signal: AbortSignal | undefined }
type Reply = { status?: number; json?: unknown; text?: string };

/** A fake fetch that records every request; `reply` answers it (default: one vector of `DIMS` per input). */
function recorder(reply?: (body: Record<string, unknown>, index: number) => Reply) {
  const calls: Call[] = [];
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), method: init?.method, headers: { ...(init?.headers as Record<string, string>) }, body, signal: init?.signal ?? undefined });
    const answer = reply?.(body, calls.length - 1) ?? {};
    const inputs = body.inputs as string[];
    const json = answer.json ?? inputs.map((text) => vectorOf(text));
    return new Response(answer.text ?? JSON.stringify(json), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { send, calls };
}

/** A deterministic vector per text: its length, then a constant. */
function vectorOf(text: string): number[] {
  return [text.length, 1, 0, 0];
}

const tei = (options: Record<string, unknown> = {}) => ({ baseUrl: "http://127.0.0.1:8080", model: "tei-test-model", dimensions: DIMS, ...options });
const inference = (options: Record<string, unknown> = {}) => ({ apiKey: KEY, model: "acme/test-model", dimensions: DIMS, ...options });

describe("createTeiEmbedder", () => {
  it("tei posts inputs to /embed with normalize, truncate and truncation_direction", async () => {
    const { send, calls } = recorder();
    const embedder = hf.createTeiEmbedder(tei({ fetch: send }) as never);
    const vectors = await embedder.embedBatch(["dog", "puppies"], "document");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("http://127.0.0.1:8080/embed");
    expect(calls[0]!.body).toEqual({ inputs: ["dog", "puppies"], normalize: true, truncate: true, truncation_direction: "Right" });
    expect(vectors).toEqual([vectorOf("dog"), vectorOf("puppies")]);
    expect(embedder.id).toBe(`tei-embedder:tei-test-model@${DIMS}`);
  });

  it("tei sends no Authorization header without an apiKey and a Bearer header with one", async () => {
    const without = recorder();
    await hf.createTeiEmbedder(tei({ fetch: without.send }) as never).embed("a");
    expect(Object.keys(without.calls[0]!.headers).map((name) => name.toLowerCase())).not.toContain("authorization");
    const withKey = recorder();
    await hf.createTeiEmbedder(tei({ fetch: withKey.send, apiKey: KEY }) as never).embed("a");
    expect(withKey.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(withKey.calls[0]!.url).not.toContain(KEY);
    expect(JSON.stringify(withKey.calls[0]!.body)).not.toContain(KEY);
  });

  it("sends truncation_direction Left and an explicit false normalize or truncate", async () => {
    const { send, calls } = recorder();
    await hf.createTeiEmbedder(tei({ fetch: send, normalize: false, truncate: false, truncationDirection: "left" }) as never).embed("a");
    expect(calls[0]!.body).toMatchObject({ normalize: false, truncate: false, truncation_direction: "Left" });
  });

  it("sends dimensions only when they differ from the model's known length", async () => {
    const known = recorder((body) => ({ json: (body.inputs as string[]).map(() => new Array<number>(384).fill(0.5)) }));
    await hf.createTeiEmbedder({ baseUrl: "http://localhost:8080", model: "BAAI/bge-small-en-v1.5", fetch: known.send } as never).embed("a");
    expect(known.calls[0]!.body).not.toHaveProperty("dimensions");
    const custom = recorder((body) => ({ json: (body.inputs as string[]).map(() => new Array<number>(128).fill(0.5)) }));
    await hf.createTeiEmbedder({ baseUrl: "http://localhost:8080", model: "BAAI/bge-small-en-v1.5", dimensions: 128, fetch: custom.send } as never).embed("a");
    expect(custom.calls[0]!.body.dimensions).toBe(128);
  });

  it("requires a baseUrl", () => {
    expect(() => hf.createTeiEmbedder({ model: "m", dimensions: DIMS } as never)).toThrow(hf.HuggingFaceEmbeddingError);
  });
});

describe("createHuggingFaceInferenceEmbedder", () => {
  it("hf inference posts to the model's feature-extraction path with the key only in the Authorization header", async () => {
    const { send, calls } = recorder();
    const embedder = hf.createHuggingFaceInferenceEmbedder(inference({ fetch: send }) as never);
    await embedder.embed("hello", "document");
    expect(calls[0]!.url).toBe(`${hf.HUGGINGFACE_INFERENCE_DEFAULT_BASE_URL}/acme/test-model/pipeline/feature-extraction`);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.url).not.toContain(KEY);
    expect(JSON.stringify(calls[0]!.body)).not.toContain(KEY);
    expect(calls[0]!.body).toEqual({ inputs: ["hello"], normalize: true, truncate: true });
    expect(embedder.id).toBe(`hf-inference-embedder:acme/test-model@${DIMS}`);
  });

  it("requires an apiKey", () => {
    expect(() => hf.createHuggingFaceInferenceEmbedder({ model: "acme/m", dimensions: DIMS } as never)).toThrow(hf.HuggingFaceEmbeddingError);
    expect(() => hf.createHuggingFaceInferenceEmbedder({ apiKey: "  ", model: "acme/m", dimensions: DIMS } as never)).toThrow(hf.HuggingFaceEmbeddingError);
  });

  it("encodes the model id path and refuses dot-dot, empty or extra segments", async () => {
    const { send, calls } = recorder();
    await hf.createHuggingFaceInferenceEmbedder(inference({ fetch: send, model: "acme/model name+1" }) as never).embed("a");
    expect(calls[0]!.url).toBe(`${hf.HUGGINGFACE_INFERENCE_DEFAULT_BASE_URL}/acme/model%20name%2B1/pipeline/feature-extraction`);
    for (const model of ["..", "../x", "acme/..", "acme//m", "/m", "m/", "a/b/c", "", "  ", "acme/%2e%2e", "acme/."]) {
      expect(() => hf.createHuggingFaceInferenceEmbedder(inference({ model }) as never), model).toThrow(hf.HuggingFaceEmbeddingError);
    }
  });
});

describe("both embedders", () => {
  const builders = [
    ["tei", (o: Record<string, unknown>) => hf.createTeiEmbedder(tei(o) as never)],
    ["hf-inference", (o: Record<string, unknown>) => hf.createHuggingFaceInferenceEmbedder(inference(o) as never)]
  ] as const;

  it("sends queryPromptName for a query and documentPromptName for a document as prompt_name", async () => {
    for (const [, build] of builders) {
      const { send, calls } = recorder();
      const embedder = build({ fetch: send, queryPromptName: "query", documentPromptName: "passage" });
      await embedder.embed("same text", "query");
      await embedder.embed("same text", "document");
      expect(calls.map((call) => call.body.prompt_name)).toEqual(["query", "passage"]);
      expect(embedder.embedMany).toBeTypeOf("function");
    }
  });

  it("is symmetric and sends no prompt_name when no prompt names are set", async () => {
    for (const [, build] of builders) {
      const { send, calls } = recorder();
      const embedder = build({ fetch: send });
      await embedder.embed("same text", "query");
      await embedder.embed("same text", "document");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).not.toHaveProperty("prompt_name");
    }
  });

  it("keeps the cache apart by kind once a prompt name is set", async () => {
    for (const [, build] of builders) {
      const { send, calls } = recorder();
      const embedder = build({ fetch: send, queryPromptName: "query" });
      await embedder.embed("same text", "query");
      await embedder.embed("same text", "document");
      expect(calls).toHaveLength(2);
      expect(calls[1]!.body).not.toHaveProperty("prompt_name");
    }
  });

  it("returns vectors in input order and batches by maxBatch", async () => {
    for (const [, build] of builders) {
      const { send, calls } = recorder();
      const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
      const vectors = await build({ fetch: send, maxBatch: 2 }).embedBatch(texts, "document");
      expect(calls.map((call) => (call.body.inputs as string[]).length)).toEqual([2, 2, 1]);
      expect(vectors).toEqual(texts.map(vectorOf));
    }
  });

  it("falls back on a wrong count, wrong length, non-finite value or token-level reply", async () => {
    const bad: Array<[string, unknown]> = [
      ["wrong count", [[1, 1, 0, 0]]],
      ["wrong length", [[1, 1, 0], [2, 1, 0]]],
      ["non-finite value", [[1, 1, 0, null], [2, 1, 0, 0]]],
      ["token-level reply", [[[1, 1, 0, 0], [1, 1, 0, 0]], [[2, 1, 0, 0]]]],
      ["not an array", { error: "nope" }]
    ];
    for (const [, build] of builders) {
      for (const [label, json] of bad) {
        const { send } = recorder(() => ({ json }));
        const reasons: string[] = [];
        const result = await build({ fetch: send, onFallback: (reason: string) => reasons.push(reason) }).embedMany(["one", "two"], "document");
        expect(result.map((entry) => entry.degraded), label).toEqual([true, true]);
        expect(result[0]!.vector, label).toEqual(lexicalFallbackEmbed("one", DIMS));
        expect(reasons, label).toHaveLength(1);
      }
    }
  });

  it("errors carry provider, status and code only, never the body, inputs or key", async () => {
    const secretText = "private customer sentence";
    for (const [provider, build] of builders) {
      const { send } = recorder(() => ({ status: 401, text: `bad key ${KEY} for ${secretText} model output [[9,9,9,9]]` }));
      const reasons: string[] = [];
      const embedder = build({ fetch: send, apiKey: KEY, onFallback: (reason: string) => reasons.push(reason) });
      await embedder.embed(secretText, "document");
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain("401");
      for (const leak of [KEY, secretText, "model output", "bad key"]) expect(reasons[0]).not.toContain(leak);
      expect(reasons[0]).toContain(provider);
    }
    const failing = vi.fn(async () => { throw new Error(`connect failed to http://internal.example/?token=${KEY} with ${secretText}`); }) as unknown as typeof fetch;
    for (const [, build] of builders) {
      const reasons: string[] = [];
      await build({ fetch: failing, apiKey: KEY, onFallback: (reason: string) => reasons.push(reason) }).embed(secretText, "document");
      expect(reasons).toHaveLength(1);
      for (const leak of [KEY, secretText, "internal.example"]) expect(reasons[0]).not.toContain(leak);
    }
    const error = new hf.HuggingFaceEmbeddingError("tei", "http_error", 500);
    expect(error).toMatchObject({ provider: "tei", code: "http_error", status: 500, name: "HuggingFaceEmbeddingError" });
    expect(Object.keys(error)).not.toContain("cause");
  });

  it("throws a TypeError naming the factory and option for a non-boolean normalize or truncate", () => {
    for (const [provider, build] of builders) {
      const factory = provider === "tei" ? "createTeiEmbedder" : "createHuggingFaceInferenceEmbedder";
      for (const name of ["normalize", "truncate"]) {
        for (const value of ["true", 1, 0, null, {}]) {
          let thrown: unknown;
          try { build({ [name]: value }); } catch (error) { thrown = error; }
          expect(thrown, `${provider} ${name}=${String(value)}`).toBeInstanceOf(TypeError);
          expect((thrown as Error).message, `${provider} ${name}`).toBe(`${factory}: ${name} must be true or false.`);
        }
        expect(() => build({ [name]: false })).not.toThrow();
        expect(() => build({ [name]: undefined })).not.toThrow();
      }
    }
  });

  it("hf inference refuses a dimensions that differs from a known model's length", () => {
    const model = hf.HUGGINGFACE_EMBEDDING_DEFAULT_MODEL;
    let thrown: unknown;
    try { hf.createHuggingFaceInferenceEmbedder({ apiKey: KEY, model, dimensions: 128 }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(hf.HuggingFaceEmbeddingError);
    expect(thrown).toMatchObject({ provider: "hf-inference", code: "invalid_options" });
    expect((thrown as Error).message).toContain("option dimensions");
    expect(hf.createHuggingFaceInferenceEmbedder({ apiKey: KEY, model, dimensions: 384 }).id).toBe(`hf-inference-embedder:${model}@384`);
    expect(hf.createHuggingFaceInferenceEmbedder({ apiKey: KEY, model: "unlisted/model", dimensions: 128 }).id).toBe("hf-inference-embedder:unlisted/model@128");
    expect(hf.createTeiEmbedder({ baseUrl: "http://127.0.0.1:8080", model, dimensions: 128 }).id).toBe(`tei-embedder:${model}@128`);
  });

  it("refuses an apiKey with a control character at build time without echoing it", () => {
    for (const [provider, build] of builders) {
      for (const apiKey of [`${KEY}\nx`, `${KEY}\u0000`, `${KEY}\u007f`, "k".repeat(4097)]) {
        let thrown: unknown;
        try { build({ apiKey }); } catch (error) { thrown = error; }
        expect(thrown, `${provider} key length ${apiKey.length}`).toBeInstanceOf(hf.HuggingFaceEmbeddingError);
        expect((thrown as Error).message).toContain("option apiKey");
        expect((thrown as Error).message).not.toContain(KEY);
      }
      expect(() => build({ apiKey: `${KEY}\n` }), provider).not.toThrow();
    }
  });

  it("refuses a bad prompt name, maxBatch, timeoutMs, dimensions or fetch and an unknown model without dimensions", () => {
    for (const [, build] of builders) {
      for (const value of ["", "x".repeat(129), 5]) {
        expect(() => build({ queryPromptName: value })).toThrow(hf.HuggingFaceEmbeddingError);
        expect(() => build({ documentPromptName: value })).toThrow(hf.HuggingFaceEmbeddingError);
      }
      expect(() => build({ maxBatch: 513 })).toThrow(hf.HuggingFaceEmbeddingError);
      expect(() => build({ maxBatch: 0 })).toThrow(hf.HuggingFaceEmbeddingError);
      expect(() => build({ timeoutMs: 600_001 })).toThrow(hf.HuggingFaceEmbeddingError);
      expect(() => build({ dimensions: 0 })).toThrow(hf.HuggingFaceEmbeddingError);
      expect(() => build({ fetch: "nope" })).toThrow(hf.HuggingFaceEmbeddingError);
    }
    expect(() => hf.createTeiEmbedder(tei({ truncationDirection: "middle" }) as never)).toThrow(hf.HuggingFaceEmbeddingError);
    expect(() => hf.createTeiEmbedder({ baseUrl: "http://127.0.0.1:8080", model: "unlisted/model" } as never)).toThrow(hf.HuggingFaceEmbeddingError);
    expect(() => hf.createHuggingFaceInferenceEmbedder({ apiKey: KEY, model: "unlisted/model" } as never)).toThrow(hf.HuggingFaceEmbeddingError);
    expect(hf.huggingFaceEmbeddingDimensions(hf.HUGGINGFACE_EMBEDDING_DEFAULT_MODEL)).toBe(384);
    expect(hf.huggingFaceEmbeddingDimensions("unlisted/model")).toBeUndefined();
  });

  it("never puts the apiKey in a build-time error", () => {
    for (const [, build] of builders) {
      try { build({ apiKey: KEY, normalize: "no" }); } catch (error) { expect(String((error as Error).message)).not.toContain(KEY); }
    }
  });

  it("refuses a baseUrl with a query, fragment or credentials, and a non-https URL except loopback", async () => {
    const refused = ["https://host.example/?a=1", "https://host.example/#x", "https://user:pw@host.example", "http://host.example", "ftp://host.example", "not a url", "https://" + "h".repeat(2100) + ".example"];
    for (const [, build] of builders) {
      for (const baseUrl of refused) expect(() => build({ baseUrl }), baseUrl.slice(0, 40)).toThrow(hf.HuggingFaceEmbeddingError);
      expect(() => build({ baseUrl: 7 })).toThrow(hf.HuggingFaceEmbeddingError);
      for (const baseUrl of ["https://host.example", "http://localhost:8080", "http://127.0.0.1:1", "http://[::1]:8080"]) {
        expect(() => build({ baseUrl }), baseUrl).not.toThrow();
      }
    }
    const { send, calls } = recorder();
    await hf.createTeiEmbedder(tei({ fetch: send, baseUrl: "https://tei.example/v1/" }) as never).embed("a");
    expect(calls[0]!.url).toBe("https://tei.example/v1/embed");
  });

  it("an aborted signal stops before the request and a timeout aborts the request", async () => {
    for (const [, build] of builders) {
      const aborted = recorder();
      const controller = new AbortController();
      controller.abort();
      const reasons: string[] = [];
      await build({ fetch: aborted.send, signal: controller.signal, onFallback: (reason: string) => reasons.push(reason) }).embed("a");
      expect(aborted.calls).toHaveLength(0);
      expect(reasons).toHaveLength(1);

      let seen: AbortSignal | undefined;
      const hang = (async (_url: string, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
      }) as unknown as typeof fetch;
      const timeouts: string[] = [];
      const embedder = build({ fetch: hang, timeoutMs: 20, onFallback: (reason: string) => timeouts.push(reason) });
      const [entry] = await embedder.embedMany(["slow"], "document");
      expect(seen).toBeDefined();
      expect(seen!.aborted).toBe(true);
      expect(entry!.degraded).toBe(true);
      expect(timeouts).toHaveLength(1);
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    const base = { model: "inherited/model", baseUrl: "https://inherited.invalid", normalize: false, truncate: false, queryPromptName: "inherited", maxBatch: 1, timeoutMs: 1, truncationDirection: "left" };
    const own = { dimensions: DIMS };
    const cases = [
      ["tei", (send: typeof fetch) => hf.createTeiEmbedder(Object.assign(Object.create({ ...base, apiKey: KEY, fetch: vi.fn() }) as object, own, { baseUrl: "http://127.0.0.1:8080", model: "own-model", fetch: send }) as never)],
      ["hf-inference", (send: typeof fetch) => hf.createHuggingFaceInferenceEmbedder(Object.assign(Object.create({ ...base, fetch: vi.fn() }) as object, own, { apiKey: KEY, model: "acme/own-model", fetch: send }) as never)]
    ] as const;
    for (const [provider, create] of cases) {
      const { send, calls } = recorder();
      const embedder = create(send);
      expect(embedder.id).not.toContain("inherited");
      await embedder.embedBatch(["a", "bb"], "query");
      expect(calls, provider).toHaveLength(1);
      expect(calls[0]!.url).not.toContain("inherited");
      expect(calls[0]!.body.normalize).toBe(true);
      expect(calls[0]!.body.truncate).toBe(true);
      expect(calls[0]!.body).not.toHaveProperty("prompt_name");
      if (provider === "tei") expect(Object.keys(calls[0]!.headers).map((name) => name.toLowerCase())).not.toContain("authorization");
    }
    expect(() => hf.createHuggingFaceInferenceEmbedder(Object.create({ apiKey: KEY, model: "acme/m", dimensions: DIMS }) as never)).toThrow(hf.HuggingFaceEmbeddingError);
    expect(() => hf.createTeiEmbedder(Object.create({ baseUrl: "http://127.0.0.1:1", model: "m", dimensions: DIMS }) as never)).toThrow(hf.HuggingFaceEmbeddingError);
  });

  it("rejects a vector with the wrong values count even when the count of vectors is right", async () => {
    const { send } = recorder(() => ({ json: [[1, 2]] }));
    const reasons: string[] = [];
    await hf.createTeiEmbedder(tei({ fetch: send, onFallback: (reason: string) => reasons.push(reason) }) as never).embed("a");
    expect(reasons).toHaveLength(1);
  });
});
