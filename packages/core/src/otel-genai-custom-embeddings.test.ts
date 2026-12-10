import { describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { traceEmbeddingRequest, type EmbeddingRequestInfo, type EmbeddingRequestResult, type MemoryEmbedder } from "./index.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import { toOtelSpans, type OtlpSpan } from "./otel-export.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { runWithActiveEmbeddingRecorder } from "./trace-context/active-embedding-recorder.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";
import type { TraceEvent } from "./types.js";

const INPUT = "PRIVATE-CUSTOM-EMBEDDING-INPUT copper ledger";
const VECTOR = [0.12591234567, 0.59123456789, 0.89123456789];
const FAILURE = "PRIVATE-CUSTOM-EMBEDDING-FAILURE with input and response details";
const INFO: EmbeddingRequestInfo = {
  provider: "custom.vector", model: "custom-embedding-v1", inputCount: 1,
  endpoint: "https://fixture-user:fixture-password@embedding.invalid:8443/private-route?private-query=fixture#private-fragment"
};
const embeddingSpans = (events: readonly TraceEvent[]) => toOpenTelemetryGenAIExport(events).spans
  .filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings");
const isEmbedding = (span: OtlpSpan) => span.attributes.some(({ key, value }) =>
  key === "gen_ai.operation.name" && "stringValue" in value && value.stringValue === "embeddings");
const wireExports = (events: readonly TraceEvent[]) => [
  toOtelSpans(events),
  toFutureAgiTraceRequest(events, { captureContent: true }).resourceSpans
    .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
];

async function runEmbedding(body: () => Promise<unknown>, trace = new InMemoryTraceSink()) {
  const failures: unknown[] = [];
  const host = scriptedModel({ id: "custom-embedding-fixture", turns: [async () => {
    try { await body(); } catch (error) { failures.push(error); throw error; }
    return "done";
  }] });
  const agent = { id: "embedder", name: "Embedder", model: host.id, instructions: "Run the fixture.", memory: { enabled: false } };
  const app = createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, trace, contextCapture: "off" });
  await app.run("Run the fixture.");
  if (failures.length > 0) throw failures[0];
  return trace;
}

function expectNoContent(events: readonly TraceEvent[]) {
  const text = JSON.stringify({ events, otel: toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }),
    wire: wireExports(events) });
  for (const forbidden of [INPUT, FAILURE, ...VECTOR.map(String), "fixture-user", "fixture-password", "private-route",
    "private-query", "private-fragment"]) expect(text).not.toContain(forbidden);
}

function builtInFixture() {
  const requests: string[][] = [];
  const embedder = createOpenAIEmbedder({ dimensions: 3, maxBatch: 1, timeoutMs: 0,
    fetch: async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      requests.push(input);
      return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: VECTOR })),
        usage: { prompt_tokens: 7, total_tokens: 7 } }), { headers: { "content-type": "application/json" } });
    }
  });
  return { embedder, requests };
}

describe("GenAI custom embedding requests", () => {
  it("exports one run-parented CLIENT span through OTLP and Future AGI without embedding content", async () => {
    const sends: string[] = [];
    const custom: MemoryEmbedder = { embed: (text) => traceEmbeddingRequest(INFO, async () => {
      sends.push(text);
      return { value: VECTOR, inputTokens: 7 } satisfies EmbeddingRequestResult<number[]>;
    }) };
    let returned: unknown;
    const trace = await runEmbedding(async () => { returned = await custom.embed(INPUT); });
    expect(returned).toBe(VECTOR);
    expect(sends).toEqual([INPUT]);
    const spans = embeddingSpans(trace.events);
    const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: "embeddings custom-embedding-v1", kind: "CLIENT", parentSpanId: root.spanId,
      traceId: root.traceId, status: { code: "OK" }, attributes: {
        "gen_ai.operation.name": "embeddings", "gen_ai.provider.name": "custom.vector",
        "gen_ai.request.model": "custom-embedding-v1", "server.address": "embedding.invalid", "server.port": 8443,
        "gen_ai.usage.input_tokens": 7, "omega.embeddings.input_count": 1
      } });
    expect(Date.parse(spans[0]!.startTime)).toBeGreaterThanOrEqual(Date.parse(root.startTime));
    expect(Date.parse(spans[0]!.endTime)).toBeGreaterThanOrEqual(Date.parse(spans[0]!.startTime));
    expect(Date.parse(spans[0]!.endTime)).toBeLessThanOrEqual(Date.parse(root.endTime));
    for (const exported of wireExports(trace.events)) {
      const wireRoot = exported.find((span) => span.name === root.name)!;
      const embeddings = exported.filter(isEmbedding);
      expect(embeddings).toHaveLength(1);
      expect(embeddings[0]).toMatchObject({ kind: 3, parentSpanId: wireRoot.spanId, traceId: wireRoot.traceId, status: { code: 1 } });
      expect(embeddings[0]!.attributes).toEqual(expect.arrayContaining([
        { key: "gen_ai.operation.name", value: { stringValue: "embeddings" } },
        { key: "gen_ai.provider.name", value: { stringValue: "custom.vector" } },
        { key: "gen_ai.request.model", value: { stringValue: "custom-embedding-v1" } },
        { key: "server.address", value: { stringValue: "embedding.invalid" } },
        { key: "server.port", value: { intValue: "8443" } },
        { key: "gen_ai.usage.input_tokens", value: { intValue: "7" } },
        { key: "omega.embeddings.input_count", value: { intValue: "1" } }
      ]));
    }
    expectNoContent(trace.events);
  });

  it("rethrows the original send error and exports only a bounded ERROR type", async () => {
    const original = new Error(FAILURE);
    let calls = 0;
    const trace = await runEmbedding(async () => {
      await expect(traceEmbeddingRequest(INFO, async () => { calls += 1; throw original; })).rejects.toBe(original);
    });
    expect(calls).toBe(1);
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status).toEqual({ code: "ERROR" });
    expect(spans[0]!.attributes["error.type"]).toBe("embedding_error");
    for (const exported of wireExports(trace.events)) {
      const embeddings = exported.filter(isEmbedding);
      expect(embeddings).toHaveLength(1);
      expect(embeddings[0]!.status).toEqual({ code: 2 });
      expect(embeddings[0]!.attributes).toContainEqual({ key: "error.type", value: { stringValue: "embedding_error" } });
    }
    expectNoContent(trace.events);
  });

  it("CONTROL outside a run sends once, returns the original value and records nothing", async () => {
    const trace = await runEmbedding(async () => undefined);
    const before = [...trace.events];
    let calls = 0;
    const value = await traceEmbeddingRequest(INFO, async () => { calls += 1; return { value: VECTOR }; });
    expect(value).toBe(VECTOR);
    expect(calls).toBe(1);
    expect(trace.events).toEqual(before);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("CONTROL invalid providers and non-safe input counts preserve values without events", async () => {
    let calls = 0;
    const infos = [{ ...INFO, provider: "invalid provider" }, ...[1.5, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
      .map((inputCount) => ({ ...INFO, inputCount }))];
    const returned: unknown[] = [];
    const trace = await runEmbedding(async () => {
      for (const info of infos) returned.push(await traceEmbeddingRequest(info, async () => { calls += 1; return { value: VECTOR }; }));
    });
    expect(calls).toBe(infos.length);
    expect(returned).toHaveLength(infos.length);
    returned.forEach((value) => expect(value).toBe(VECTOR));
    expect(trace.events.filter((event) => event.kind === "model.embedded")).toEqual([]);
  });

  it("CONTROL ignores Object.prototype provider, model, endpoint and inputTokens pollution", async () => {
    const fields = { provider: "polluted-provider", model: "polluted-model", endpoint: "https://polluted.invalid:9443/private", inputTokens: 99117 };
    const descriptors = new Map(Object.keys(fields).map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)]));
    const returned: unknown[] = [];
    const trace = await runEmbedding(async () => {
      try {
        for (const [key, value] of Object.entries(fields)) {
          Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
        }
        returned.push(await traceEmbeddingRequest({ inputCount: 1 } as EmbeddingRequestInfo, async () => ({ value: VECTOR })));
        returned.push(await traceEmbeddingRequest({ provider: "custom.vector", inputCount: 1 }, async () => ({ value: VECTOR })));
      } finally {
        for (const [key, descriptor] of descriptors) {
          if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
          else Reflect.deleteProperty(Object.prototype, key);
        }
      }
    });
    expect(returned).toHaveLength(2);
    returned.forEach((value) => expect(value).toBe(VECTOR));
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    for (const key of ["gen_ai.request.model", "server.address", "server.port", "gen_ai.usage.input_tokens"]) {
      expect(spans[0]!.attributes).not.toHaveProperty(key);
    }
    const exported = JSON.stringify({ events: trace.events, wire: wireExports(trace.events) });
    for (const text of ["polluted-provider", "polluted-model", "polluted.invalid", "99117"]) expect(exported).not.toContain(text);
  });

  it("records exactly one outer span when a custom embedder wraps a built-in fail-soft adapter", async () => {
    const { embedder, requests } = builtInFixture();
    const custom: MemoryEmbedder = { embed: (text) => traceEmbeddingRequest(INFO, async () => ({ value: await embedder.embed(text) })) };
    let returned: unknown;
    const trace = await runEmbedding(async () => { returned = await custom.embed(INPUT); });
    expect(returned).toEqual(VECTOR);
    expect(requests).toEqual([[INPUT]]);
    expect(trace.events.filter((event) => event.kind === "model.embedded")).toHaveLength(1);
    expect(embeddingSpans(trace.events)).toHaveLength(1);
    expect(embeddingSpans(trace.events)[0]!.attributes["gen_ai.provider.name"]).toBe("custom.vector");
    for (const exported of wireExports(trace.events)) expect(exported.filter(isEmbedding)).toHaveLength(1);
    expectNoContent(trace.events);
  });

  it("records one physical request for two identical embed calls with a front cache", async () => {
    const cache = new Map<string, number[]>();
    let calls = 0;
    const custom: MemoryEmbedder = { embed: () => traceEmbeddingRequest(INFO, async () => { calls += 1; return { value: VECTOR }; }) };
    const cached: MemoryEmbedder = { embed: async (text) => {
      const hit = cache.get(text);
      if (hit !== undefined) return hit;
      const value = await custom.embed(text);
      cache.set(text, value);
      return value;
    } };
    const returned: unknown[] = [];
    const trace = await runEmbedding(async () => { returned.push(await cached.embed(INPUT), await cached.embed(INPUT)); });
    expect(calls).toBe(1);
    expect(returned).toHaveLength(2);
    returned.forEach((value) => expect(value).toBe(VECTOR));
    expect(embeddingSpans(trace.events)).toHaveLength(1);
    expectNoContent(trace.events);
  });

  it("omits invalid optional metadata and accepts zero counts and tokens", async () => {
    const trace = await runEmbedding(async () => {
      for (const inputTokens of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        await traceEmbeddingRequest({ provider: "custom.vector", model: "model with spaces", inputCount: 1, endpoint: "file:///private" },
          async () => ({ value: VECTOR, inputTokens }));
      }
      await traceEmbeddingRequest({ provider: "custom.vector", model: "@cf/custom-embedding", inputCount: 0, endpoint: "http://embedding.invalid" },
        async () => ({ value: VECTOR, inputTokens: 0 }));
    });
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(5);
    for (const span of spans.slice(0, 4)) {
      for (const key of ["gen_ai.request.model", "server.address", "server.port", "gen_ai.usage.input_tokens"]) expect(span.attributes).not.toHaveProperty(key);
    }
    expect(spans[4]!.attributes).toMatchObject({ "gen_ai.request.model": "@cf/custom-embedding", "omega.embeddings.input_count": 0,
      "server.address": "embedding.invalid", "server.port": 80, "gen_ai.usage.input_tokens": 0 });
  });

  it("CONTROL suppresses nested built-in recording even when the custom metadata is invalid", async () => {
    const { embedder, requests } = builtInFixture();
    let returned: unknown;
    const trace = await runEmbedding(async () => {
      returned = await traceEmbeddingRequest({ ...INFO, provider: "invalid provider" }, async () => ({ value: await embedder.embed(INPUT) }));
    });
    expect(returned).toEqual(VECTOR);
    expect(requests).toEqual([[INPUT]]);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("restores built-in recording after the wrapped send settles", async () => {
    const { embedder, requests } = builtInFixture();
    const trace = await runEmbedding(async () => {
      await traceEmbeddingRequest(INFO, async () => ({ value: await embedder.embed(INPUT) }));
      await embedder.embed("another input");
    });
    expect(requests).toHaveLength(2);
    expect(embeddingSpans(trace.events).map((span) => span.attributes["gen_ai.provider.name"])).toEqual(["custom.vector", "openai"]);
  });

  it("records a built-in request that work started inside send makes after send has settled", async () => {
    const { embedder, requests } = builtInFixture();
    const trace = await runEmbedding(async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let late: Promise<unknown> | undefined;
      await traceEmbeddingRequest(INFO, async () => {
        late = gate.then(() => embedder.embed("an input requested later"));
        return { value: await embedder.embed(INPUT) };
      });
      release();
      await late;
    });
    expect(requests).toEqual([[INPUT], ["an input requested later"]]);
    expect(embeddingSpans(trace.events).map((span) => span.attributes["gen_ai.provider.name"])).toEqual(["custom.vector", "openai"]);
  });

  it("preserves send values and original errors when the recorder rejects", async () => {
    const original = new Error(FAILURE);
    let attempts = 0;
    const sink = { record: async () => { attempts += 1; throw new Error("recorder unavailable"); } };
    await runWithActiveEmbeddingRecorder(sink, "trace-fixture", "run-fixture", async () => {
      await expect(traceEmbeddingRequest(INFO, async () => ({ value: VECTOR }))).resolves.toBe(VECTOR);
      await expect(traceEmbeddingRequest(INFO, async () => { throw original; })).rejects.toBe(original);
    });
    expect(attempts).toBe(2);
  });

  it("CONTROL work invoked after its run settles records nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let late: Promise<number[]> | undefined;
    let calls = 0;
    const trace = await runEmbedding(async () => {
      late = gate.then(() => traceEmbeddingRequest(INFO, async () => { calls += 1; return { value: VECTOR }; }));
    });
    const before = [...trace.events];
    release();
    expect(await late).toBe(VECTOR);
    expect(calls).toBe(1);
    expect(trace.events).toEqual(before);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("keeps concurrent custom requests attached to their own runs", async () => {
    const traces = await Promise.all([11, 22].map((inputTokens) =>
      runEmbedding(() => traceEmbeddingRequest(INFO, async () => ({ value: VECTOR, inputTokens })))));
    traces.forEach((trace, index) => {
      const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
      const spans = embeddingSpans(trace.events);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({ traceId: root.traceId, parentSpanId: root.spanId, attributes: {
        "omega.run.id": root.attributes["omega.run.id"], "gen_ai.usage.input_tokens": index === 0 ? 11 : 22
      } });
    });
  });

  it("CONTROL throwing metadata accessors cannot change a successful send", async () => {
    const info = Object.defineProperty({ ...INFO }, "model", { get: () => { throw new Error("metadata unavailable"); } });
    const returned: unknown[] = [];
    const trace = await runEmbedding(async () => {
      returned.push(await traceEmbeddingRequest(info, async () => ({ value: VECTOR })));
      returned.push(await traceEmbeddingRequest(INFO, async () => Object.defineProperty({ value: VECTOR }, "inputTokens", {
        get: () => { throw new Error("usage unavailable"); }
      })));
    });
    expect(returned).toHaveLength(2);
    returned.forEach((value) => expect(value).toBe(VECTOR));
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status).toEqual({ code: "OK" });
    expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
  });
});
