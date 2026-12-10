import { expect, it } from "vitest";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createCloudflareEmbedder } from "./cloudflare-embedder.js";
import { createCohereEmbedder } from "./cohere-embedder.js";
import { createFailSoftEmbedder } from "./fail-soft-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createNomicEmbedder } from "./nomic-embedder.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { createVertexEmbedder, lexicalFallbackEmbed, type BatchMemoryEmbedder } from "./vertex-embedder.js";
import { createVoyageEmbedder } from "./voyage-embedder.js";
import { createWatsonxEmbedder } from "./watsonx-embedder.js";
import { EmbeddingSendRefusal, isEmbeddingSendRefusal, sendEmbeddingRequest, type EmbedCallOptions } from "./embedder-pre-send-gate.js";

// Deterministic in-process fake fetches only. No server, real token, environment lookup or network.
// Requests and runtime-built text needles are never used as assertion values, labels or snapshots.
const check = (value: boolean): void => { expect(value, "EPSG assertion failed").toBe(true); };
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const fixture = (suffix: string): string => ["fixture", "only", suffix].join("-");
const needle = (index: number): string => String.fromCharCode(101, 112, 115, 103) + String(index) + "x".repeat(index + 1);
const vector = (text: string): number[] => [text.length, 1, 0, 0];
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });
const data = (vectors: number[][]): unknown => ({ data: vectors.map((embedding, index) => ({ index, embedding })).reverse() });
const headers = (accept = false): Record<string, string> => ({
  "content-type": "application/json", ...(accept ? { accept: "application/json" } : {}), authorization: `Bearer ${fixture("token")}`
});
const credentials = () => ({ accessKeyId: fixture("access"), secretAccessKey: fixture("signing") });

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function pause() {
  const entered = deferred<void>();
  const released = deferred<void>();
  return { entered: entered.promise, release: () => released.resolve(), wait: async () => { entered.resolve(); await released.promise; } };
}
interface Outcome { readonly rejected: boolean; readonly error: unknown }
async function observe(task: Promise<unknown>): Promise<Outcome> {
  try { await task; return { rejected: false, error: undefined }; }
  catch (error) { return { rejected: true, error }; }
}
// Shared by real-transport checks and the deliberately gate-skipping positive control below.
function refused(outcome: Outcome, calls: number, reports: number, cause: unknown, expectedCalls = 0): boolean {
  return outcome.rejected && isEmbeddingSendRefusal(outcome.error) && outcome.error.cause === cause && calls === expectedCalls && reports === 0;
}

interface Build {
  fetch: typeof fetch;
  onFallback: (reason: string) => void;
  maxBatch: number;
  authWait?: () => Promise<void>;
}
interface Vendor {
  name: string;
  auth: boolean;
  build: (options: Build) => BatchMemoryEmbedder;
  url: string;
  body: (texts: readonly string[]) => unknown;
  texts: (body: Record<string, unknown>) => string[];
  answer: (vectors: number[][]) => unknown;
  accept?: boolean;
}
const common = (h: Build) => ({ fetch: h.fetch, onFallback: h.onFallback, maxBatch: h.maxBatch, timeoutMs: 0, dimensions: 4 });
const token = (h: Build) => async () => { if (h.authWait) await h.authWait(); return fixture("token"); };
const input = (b: Record<string, unknown>) => b.input as string[];
const texts = (b: Record<string, unknown>) => b.texts as string[];
const vendors: readonly Vendor[] = [
  {
    name: "openai", auth: false,
    build: h => createOpenAIEmbedder({ ...common(h), apiKey: fixture("token"), baseUrl: "https://epsg.invalid/v1" }),
    url: "https://epsg.invalid/v1/embeddings", body: t => ({ model: "text-embedding-3-small", input: t, dimensions: 4 }), texts: input, answer: data
  },
  {
    name: "azure", auth: true,
    build: h => createAzureOpenAIEmbedder({ ...common(h), endpoint: "https://epsg.invalid", deployment: "embedding", token: token(h) }),
    url: "https://epsg.invalid/openai/deployments/embedding/embeddings?api-version=2024-10-21",
    body: t => ({ input: t, dimensions: 4 }), texts: input, answer: data
  },
  {
    name: "cloudflare", auth: false,
    build: h => createCloudflareEmbedder({ ...common(h), apiToken: fixture("token"), accountId: "account", baseUrl: "https://epsg.invalid" }),
    url: "https://epsg.invalid/accounts/account/ai/run/@cf/baai/bge-base-en-v1.5", body: t => ({ text: t }),
    texts: b => b.text as string[], answer: v => ({ success: true, result: { data: v } })
  },
  {
    name: "nomic", auth: false,
    build: h => createNomicEmbedder({ ...common(h), apiKey: fixture("token"), baseUrl: "https://epsg.invalid/v1" }),
    url: "https://epsg.invalid/v1/embedding/text", body: t => ({ texts: t, model: "nomic-embed-text-v1.5", task_type: "search_document", dimensionality: 4 }),
    texts, answer: v => ({ embeddings: v })
  },
  {
    name: "vertex", auth: true,
    build: h => createVertexEmbedder({ ...common(h), getToken: token(h), project: "epsg" }),
    url: "https://us-central1-aiplatform.googleapis.com/v1/projects/epsg/locations/us-central1/publishers/google/models/text-embedding-004:predict",
    body: t => ({ instances: t.map(content => ({ content, task_type: "RETRIEVAL_DOCUMENT" })) }),
    texts: b => (b.instances as { content: string }[]).map(i => i.content), answer: v => ({ predictions: v.map(values => ({ embeddings: { values } })) })
  },
  {
    name: "cohere", auth: false,
    build: h => createCohereEmbedder({ ...common(h), apiKey: fixture("token"), baseUrl: "https://epsg.invalid" }),
    url: "https://epsg.invalid/v2/embed", body: t => ({ model: "embed-v4.0", texts: t, input_type: "search_document", embedding_types: ["float"], output_dimension: 4 }),
    texts, answer: v => ({ embeddings: { float: v } }), accept: true
  },
  {
    name: "gemini", auth: false,
    build: h => createGeminiEmbedder({ ...common(h), apiKey: fixture("token"), env: {}, baseUrl: "https://epsg.invalid/v1beta/openai" }),
    url: "https://epsg.invalid/v1beta/openai/embeddings", body: t => ({ model: "gemini-embedding-001", input: t, dimensions: 4 }), texts: input, answer: data
  },
  {
    name: "voyage", auth: false,
    build: h => createVoyageEmbedder({ ...common(h), apiKey: fixture("token"), baseUrl: "https://epsg.invalid/v1" }),
    url: "https://epsg.invalid/v1/embeddings", body: t => ({ model: "voyage-3.5", input: t, input_type: "document", output_dimension: 4 }), texts: input, answer: data
  },
  ...([false, true] as const).map((cohere): Vendor => ({
    name: cohere ? "bedrock-cohere" : "bedrock-titan", auth: true, accept: true,
    build: h => createBedrockEmbedder({ ...common(h), region: "us-east-1", env: {}, readFile: async () => undefined,
      model: cohere ? "cohere.embed-v4:0" : "amazon.titan-embed-text-v2:0", endpoint: "https://epsg.invalid",
      ...(h.authWait ? { credentials: async () => { await h.authWait!(); return credentials(); } } : { apiKey: fixture("token") }) }),
    url: `https://epsg.invalid/model/${encodeURIComponent(cohere ? "cohere.embed-v4:0" : "amazon.titan-embed-text-v2:0")}/invoke`,
    body: t => cohere ? { texts: t, input_type: "search_document", output_dimension: 4 } : { inputText: t[0], dimensions: 4 },
    texts: b => cohere ? b.texts as string[] : [b.inputText as string], answer: v => cohere ? { embeddings: v } : { embedding: v[0] }
  })),
  {
    name: "watsonx", auth: true, accept: true,
    build: h => createWatsonxEmbedder({ ...common(h), apiKey: fixture("key"), projectId: "epsg", baseUrl: "https://epsg.invalid", iamTokenUrl: "https://epsg.invalid/iam" }),
    url: "https://epsg.invalid/ml/v1/text/embeddings?version=2024-05-02",
    body: t => ({ model_id: "ibm/granite-embedding-278m-multilingual", inputs: t, project_id: "epsg" }),
    texts: b => b.inputs as string[], answer: v => ({ results: v.map(embedding => ({ embedding })) })
  }
];

interface Recorded { url: string; method: string | undefined; body: string; headers: [string, string][]; noSignal: boolean }
function record(url: unknown, init?: RequestInit): Recorded {
  return { url: String(url), method: init?.method, body: String(init?.body), headers: [...new Headers(init?.headers).entries()], noSignal: init?.signal === undefined };
}
interface ScriptOptions {
  authWait?: () => Promise<void>;
  afterSend?: (count: number) => Promise<void> | void;
  status?: (count: number) => number;
  fetchError?: unknown;
}
function script(vendor: Vendor, options: ScriptOptions = {}) {
  const calls: Recorded[] = [];
  const authCalls: Recorded[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (String(url) === "https://epsg.invalid/iam") {
      authCalls.push(record(url, init));
      if (options.authWait) await options.authWait();
      return json({ access_token: fixture("token"), expires_in: 3600 });
    }
    calls.push(record(url, init));
    if (options.afterSend) await options.afterSend(calls.length);
    if (options.fetchError !== undefined) throw options.fetchError;
    const status = options.status?.(calls.length) ?? 200;
    if (status !== 200) return json({}, status);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return json(vendor.answer(vendor.texts(body).map(vector)));
  }) as typeof fetch;
  return { calls, authCalls, fetch: fetchImpl };
}
function setup(vendor: Vendor, options: ScriptOptions = {}, maxBatch = 1) {
  const wire = script(vendor, options);
  let reports = 0;
  const embedder = vendor.build({ fetch: wire.fetch, onFallback: () => { reports++; }, maxBatch,
    ...(options.authWait ? { authWait: options.authWait } : {}) });
  const memoryPort: MemoryEmbedder = embedder; // The optional Core extension remains structurally assignable.
  return { ...wire, embedder, memoryPort, reports: () => reports };
}

// Five cases per member, in the table's explicit order: EPSG-01 through EPSG-55.
// Static-auth transports have no await before their first send. Their first case uses a caller
// preparation barrier, then exercises immediate refusal. Every transport's second case pauses an
// actual earlier physical response, testing the real in-adapter between-chunk await boundary.
vendors.forEach((vendor, index) => {
  const id = (offset: number) => `EPSG-${String(index * 5 + offset).padStart(2, "0")}`;
  it(id(1), async () => {
    const held = pause();
    const h = setup(vendor, vendor.auth ? { authWait: held.wait } : {});
    const cause = Object.freeze({ refused: true });
    let blocked = false;
    let gates = 0;
    const call = { beforeSend: () => { gates++; if (blocked) throw cause; } };
    const task = observe((async () => {
      if (!vendor.auth) await held.wait();
      return h.embedder.embedBatch([needle(1)], "document", call);
    })());
    await held.entered;
    blocked = true;
    held.release();
    check(refused(await task, h.calls.length, h.reports(), cause));
    check(gates === 1);
    // IAM transports must fetch a text-free token first; ZERO means text-bearing sends, not IAM.
    check(h.authCalls.length === (vendor.name === "watsonx" ? 1 : 0));
    const retried = await h.embedder.embedBatch([needle(1)], "document");
    check(equal(retried, [vector(needle(1))]) && h.calls.length === 1 && h.reports() === 0);
  });

  it(id(2), async () => {
    const held = pause();
    const h = setup(vendor, { afterSend: count => count === 1 ? held.wait() : undefined });
    const cause = new Error("EPSG refusal");
    let blocked = false;
    let gates = 0;
    const task = observe(h.embedder.embedBatch([needle(2), needle(3)], "document", {
      beforeSend: () => { gates++; if (blocked) throw cause; }
    }));
    await held.entered;
    blocked = true;
    held.release();
    check(refused(await task, h.calls.length, h.reports(), cause, 1));
    check(gates === 2 && !h.calls.some(c => c.body.includes(needle(3))));
    // Successful chunk one remains cached, while refused chunk two was not cached as degraded.
    const cached = await h.embedder.embedBatch([needle(2)], "document", { beforeSend: () => { throw cause; } });
    check(equal(cached, [vector(needle(2))]) && h.calls.length === 1);
  });

  it(id(3), async () => {
    const h = setup(vendor);
    const a = needle(4), b = needle(5);
    const out = await h.embedder.embedBatch([a, " ", b, a], "document");
    check(equal(out, [vector(a), [0, 0, 0, 0], vector(b), vector(a)]));
    // BASE source-derived wire goldens: exact URL, body bytes, method and headers; timeout disabled.
    const expected = [a, b].map(text => record(vendor.url, { method: "POST", headers: headers(vendor.accept), body: JSON.stringify(vendor.body([text])) }));
    check(equal(h.calls, expected) && h.reports() === 0);
    if (vendor.name === "watsonx") {
      check(equal(h.authCalls, [record("https://epsg.invalid/iam", { method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "urn:ibm:params:oauth:grant-type:apikey", apikey: fixture("key") }).toString() })]));
    } else check(h.authCalls.length === 0);
    const annotated = await h.embedder.embedMany!([b, a], "document");
    check(annotated.every(e => e.degraded !== true) && equal(annotated.map(e => e.vector), [vector(b), vector(a)]) && h.calls.length === 2);
    // An allowed gate changes neither wire bytes nor vectors and runs once per physical request.
    const allowed = setup(vendor);
    let gates = 0;
    const withGate = await allowed.embedder.embedBatch([a, " ", b, a], "document", { beforeSend: () => { gates++; } });
    check(equal(withGate, out) && equal(allowed.calls, h.calls) && gates === 2 && allowed.reports() === 0);
  });

  it(id(4), async () => {
    const h = setup(vendor);
    let reports = 0;
    const wrapped = createFailSoftEmbedder({ id: "epsg-wrapper", dimensions: 4, maxBatch: 1, asymmetric: true, label: "epsg",
      request: (t, k, call) => h.embedder.embedBatch(t, k, call), onFallback: () => { reports++; } });
    const cause = Symbol("EPSG refusal");
    const outcome = await observe(wrapped.embedBatch([needle(6)], "document", { beforeSend: () => { throw cause; } }));
    check(refused(outcome, h.calls.length, reports + h.reports(), cause));
  });

  it(id(5), async () => {
    // A transport error with the SAME message is not an admission refusal and must still degrade.
    const h = setup(vendor, { fetchError: new Error("Embedding send refused") });
    const out = await h.embedder.embedMany!([needle(7)], "document");
    check(out[0]?.degraded === true && equal(out[0]?.vector, lexicalFallbackEmbed(needle(7), 4)) && h.reports() === 1 && h.calls.length === 1);
  });
});

it("EPSG-56", async () => {
  // Positive control: the same refusal-observation helper rejects a transport that skips admission.
  const vendor = vendors[0]!;
  const wire = script(vendor);
  const cause = new Error("EPSG refusal");
  const skipping = { embedBatch: async (t: readonly string[], _kind?: unknown, _call?: EmbedCallOptions) => {
    await wire.fetch(vendor.url, { method: "POST", body: JSON.stringify(vendor.body(t)) });
    return t.map(vector);
  } };
  const outcome = await observe(skipping.embedBatch([needle(8)], "document", { beforeSend: () => { throw cause; } }));
  check(!refused(outcome, wire.calls.length, 0, cause) && wire.calls.length === 1 && !outcome.rejected);
});

it("EPSG-57", async () => {
  // Refresh after 401 is a second physical request even though it belongs to the SAME chunk.
  const vendor = vendors[10]!;
  const refresh = pause();
  let auth = 0;
  const h = setup(vendor, { status: count => count === 1 ? 401 : 200,
    authWait: async () => { auth++; if (auth === 2) await refresh.wait(); } });
  const cause = new Error("EPSG refusal");
  let blocked = false;
  let gates = 0;
  const task = observe(h.embedder.embedBatch([needle(9)], "document", { beforeSend: () => { gates++; if (blocked) throw cause; } }));
  await refresh.entered;
  blocked = true;
  refresh.release();
  check(refused(await task, h.calls.length, h.reports(), cause, 1) && h.authCalls.length === 2 && gates === 2);
});

it("EPSG-58", async () => {
  const vendor = vendors[10]!;
  const h = setup(vendor, { status: count => count === 1 ? 401 : 200 });
  const out = await h.embedder.embedBatch([needle(10)], "document");
  check(equal(out, [vector(needle(10))]) && h.calls.length === 2 && equal(h.calls[0], h.calls[1]) && h.authCalls.length === 2 && h.reports() === 0);
});

it("EPSG-59", async () => {
  // Titan launches per-text sends inside one Promise.all chunk: every sibling needs its own gate.
  const vendor = vendors[8]!;
  let blocked = false;
  const h = setup(vendor, { afterSend: () => { blocked = true; } }, 8);
  const cause = new Error("EPSG refusal");
  let gates = 0;
  const outcome = await observe(h.embedder.embedBatch([needle(11), needle(12), needle(13)], "document", {
    beforeSend: () => { gates++; if (blocked) throw cause; }
  }));
  check(refused(outcome, h.calls.length, h.reports(), cause, 1) && gates === 3);
});

it("EPSG-60", async () => {
  // Concurrent calls on one adapter must retain their OWN gates across the same auth wait.
  const held = pause();
  let tokenReads = 0;
  const h = setup(vendors[4]!, { authWait: async () => { tokenReads++; if (tokenReads === 1) await held.wait(); } });
  const cause = new Error("EPSG refusal");
  let blocked = false;
  const first = observe(h.embedder.embedBatch([needle(14)], "document", { beforeSend: () => { if (blocked) throw cause; } }));
  await held.entered;
  const allowed = await h.embedder.embedBatch([needle(15)], "document", { beforeSend: () => {} });
  blocked = true;
  held.release();
  check(refused(await first, h.calls.length, h.reports(), cause, 1) && equal(allowed, [vector(needle(15))]) && !h.calls[0]!.body.includes(needle(14)));
});

it("EPSG-61", async () => {
  const causes: unknown[] = [undefined, null, false, 0, fixture("reason"), Object.freeze(new Error("EPSG refusal"))];
  for (const cause of causes) {
    let sent = 0;
    const fetchImpl = (() => { sent++; return Promise.resolve(json({})); }) as typeof fetch;
    const outcome = await observe((async () => sendEmbeddingRequest(fetchImpl, { beforeSend: () => { throw cause; } }, "https://epsg.invalid", {}))());
    check(refused(outcome, sent, 0, cause));
  }
  check(!isEmbeddingSendRefusal(new Error("Embedding send refused")) && !isEmbeddingSendRefusal({ name: "EmbeddingSendRefusal" }));
});

it("EPSG-62", async () => {
  // No extra await/microtask may separate the admission decision and the physical send.
  let revoked = false;
  let sent = 0;
  let sentWhileAdmitted = false;
  const fetchImpl = (() => { sent++; sentWhileAdmitted = !revoked; return Promise.resolve(json({})); }) as typeof fetch;
  const pending = sendEmbeddingRequest(fetchImpl, { beforeSend: () => { queueMicrotask(() => { revoked = true; }); } }, "https://epsg.invalid", {});
  check(sent === 1 && sentWhileAdmitted && !revoked);
  await pending;
  check(revoked);
});

it("EPSG-64", async () => {
  // A faster ordinary failure cannot turn a slower same-chunk Titan refusal into lexical fallback.
  const held = pause();
  const firstSend = deferred<void>();
  let authReads = 0;
  const h = setup(vendors[8]!, {
    authWait: async () => { authReads++; if (authReads === 2) await held.wait(); },
    afterSend: () => { firstSend.resolve(); }, fetchError: new Error("EPSG provider failure")
  }, 8);
  const cause = new Error("EPSG refusal");
  let blocked = false;
  const task = observe(h.embedder.embedBatch([needle(18), needle(19)], "document", { beforeSend: () => { if (blocked) throw cause; } }));
  await held.entered;
  await firstSend.promise;
  // Let the first provider rejection traverse its promise chain before releasing the other signer.
  await new Promise<void>(resolve => setImmediate(resolve));
  blocked = true;
  held.release();
  check(refused(await task, h.calls.length, h.reports(), cause, 1));
});

it("EPSG-63", async () => {
  // Core's annotated and scalar methods must forward the same call options, not silently drop them.
  for (const vendor of vendors) {
    const h = setup(vendor);
    const cause = new EmbeddingSendRefusal(new Error("EPSG refusal"));
    const call = { beforeSend: () => { throw cause; } };
    const many = await observe(h.embedder.embedMany!([needle(16)], "document", call));
    const one = await observe(Promise.resolve(h.embedder.embed(needle(17), "document", call)));
    check(many.rejected && many.error === cause && one.rejected && one.error === cause && h.calls.length === 0 && h.reports() === 0);
  }
});

it("EPSG-65", async () => {
  // Hostile thrown values (lenses EMBED-GATE-LA-01 / LB-01): classification never inspects them, so each becomes a
  // genuine refusal (cause preserved), nothing is sent, and a prototype-forged refusal is wrapped, not rethrown.
  const revocable = Proxy.revocable({}, {}); revocable.revoke();
  const trapping = new Proxy({}, { getPrototypeOf() { throw new Error("EPSG trap"); } });
  const forged = Object.create(EmbeddingSendRefusal.prototype) as object;
  for (const cause of [revocable.proxy, trapping, forged]) {
    let sent = 0;
    const fetchImpl = (() => { sent++; return Promise.resolve(json({})); }) as typeof fetch;
    const outcome = await observe((async () => sendEmbeddingRequest(fetchImpl, { beforeSend: () => { throw cause; } }, "https://epsg.invalid", {}))());
    check(refused(outcome, sent, 0, cause) && outcome.error !== cause);
  }
  check(!isEmbeddingSendRefusal(forged) && !isEmbeddingSendRefusal(revocable.proxy) && !isEmbeddingSendRefusal(trapping));
  check(isEmbeddingSendRefusal(new EmbeddingSendRefusal(undefined)));
});

it("EPSG-66", async () => {
  // Every transport, directly and through the shared fail-soft wrapper: a revoked-Proxy refusal is never degraded.
  for (const vendor of vendors) {
    const revocable = Proxy.revocable({}, {}); revocable.revoke();
    const cause = revocable.proxy;
    const h = setup(vendor);
    const direct = await observe(h.embedder.embedBatch([needle(20)], "document", { beforeSend: () => { throw cause; } }));
    check(refused(direct, h.calls.length, h.reports(), cause));
    let reports = 0;
    const wrapped = createFailSoftEmbedder({ id: "epsg-wrapper", dimensions: 4, maxBatch: 1, asymmetric: true, label: "epsg",
      request: (t, k, call) => h.embedder.embedBatch(t, k, call), onFallback: () => { reports++; } });
    const viaWrapper = await observe(wrapped.embedBatch([needle(21)], "document", { beforeSend: () => { throw cause; } }));
    check(refused(viaWrapper, h.calls.length, reports + h.reports(), cause));
  }
});

it("EPSG-67", async () => {
  // Lens EMBED-GATE-R1B-LA-01: a throwing inherited Error.prototype.name setter, or a non-writable inherited name,
  // installed AFTER module load, cannot turn a gate refusal into an unbranded error that fail-soft degrades.
  const original = Object.getOwnPropertyDescriptor(Error.prototype, "name")!;
  const cases: PropertyDescriptor[] = [
    { configurable: true, get() { return "Error"; }, set() { throw new Error("EPSG setter"); } },
    { configurable: true, writable: false, value: "Error" }
  ];
  try {
    for (const descriptor of cases) {
      Object.defineProperty(Error.prototype, "name", descriptor);
      let sent = 0;
      const fetchImpl = (() => { sent++; return Promise.resolve(json({})); }) as typeof fetch;
      const cause = Symbol("EPSG refusal");
      const outcome = await observe((async () => sendEmbeddingRequest(fetchImpl, { beforeSend: () => { throw cause; } }, "https://epsg.invalid", {}))());
      Object.defineProperty(Error.prototype, "name", original);
      check(refused(outcome, sent, 0, cause));
    }
  } finally { Object.defineProperty(Error.prototype, "name", original); }
});

