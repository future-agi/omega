import { describe, expect, it } from "vitest";
import {
  generateViaStream, InMemoryModelResponseCache, withModelFallbacks, withModelResponseCache,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent
} from "./index.js";
import { modelRouter } from "./framework.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP } from "./types.js";

const judge: AgentSpec = { id: "judge", name: "judge", instructions: "Judge.", model: "anthropic" };
const request: ModelRequest = { agent: judge, messages: [{ role: "user", content: "check this" }], tools: [], modalities: ["text"] };

/** A transport that answers both ways and records which one ran. */
function transport(id: string, calls: string[]): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      calls.push(`${id}:generate`);
      return { content: `${id} generated` };
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      calls.push(`${id}:stream`);
      yield { kind: "model.stream.completed", response: { content: `${id} streamed` } };
    }
  };
}

/** A caller's layer that replaces only `generate` (a redaction or metering layer) and inherits `stream`. */
function generateOnlyLayer(inner: ModelProvider, calls: string[]): ModelProvider {
  return Object.create(inner, {
    generate: { value: async (sent: ModelRequest): Promise<ModelResponse> => {
      calls.push("layer:generate");
      const response = await inner.generate(sent);
      return { ...response, content: `[layer] ${String(response.content)}` };
    } }
  }) as ModelProvider;
}

describe("an internal call through a composite does not stream past a leaf that replaces only generate", () => {
  it("a router whose route is a generate-only layer runs that layer's generate", async () => {
    const calls: string[] = [];
    const router = modelRouter({ id: "r", providers: [generateOnlyLayer(transport("t", calls), calls)] });
    const response = await generateViaStream(router, request);
    expect(calls).toEqual(["layer:generate", "t:generate"]);
    expect(response.content).toBe("[layer] t generated");
  });

  it("a fallback composite whose primary is a generate-only layer runs that layer's generate", async () => {
    const calls: string[] = [];
    const composite = withModelFallbacks(generateOnlyLayer(transport("t", calls), calls), [transport("backup", calls)]);
    const response = await generateViaStream(composite, request);
    expect(calls).toEqual(["layer:generate", "t:generate"]);
    expect(response.content).toBe("[layer] t generated");
  });

  it("a generate-only layer as a later fallback leaf, nested under a router, is found too", async () => {
    const calls: string[] = [];
    const inner = withModelFallbacks(transport("a", calls), [generateOnlyLayer(transport("b", calls), calls)]);
    const router = modelRouter({ id: "outer", providers: [inner] });
    await generateViaStream(router, request);
    expect(calls).toEqual(["a:generate"]);
  });

  it("a response cache used as a router leaf answers a repeated internal call from the cache", async () => {
    const calls: string[] = [];
    const cached = withModelResponseCache(transport("t", calls), new InMemoryModelResponseCache());
    const router = modelRouter({ id: "r", providers: [cached] });
    await generateViaStream(router, request);
    await generateViaStream(router, request);
    expect(calls).toEqual(["t:generate"]);
  });

  it("a composite whose physical map throws is called through its generate", async () => {
    const calls: string[] = [];
    const router = modelRouter({ id: "r", providers: [transport("t", calls)] });
    const broken = Object.create(router, {
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: { value: () => { throw new Error("map failed"); } }
    }) as ModelProvider;
    await generateViaStream(broken, request);
    expect(calls).toEqual(["t:generate"]);
  });

  it("control: a router over leaves that can stream still streams the internal call", async () => {
    const calls: string[] = [];
    const router = modelRouter({ id: "r", providers: [transport("t", calls)] });
    const response = await generateViaStream(router, request);
    expect(calls).toEqual(["t:stream"]);
    expect(response.content).toBe("t streamed");
  });

  it("control: a backup leaf that cannot stream at all does not stop the internal call streaming its primary", async () => {
    const calls: string[] = [];
    const plain: ModelProvider = {
      id: "plain",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls.push("plain:generate");
        return { content: "plain generated" };
      }
    };
    await generateViaStream(withModelFallbacks(transport("a", calls), [plain]), request);
    await generateViaStream(modelRouter({ id: "r", providers: [transport("b", calls), plain] }), request);
    expect(calls).toEqual(["a:stream", "b:stream"]);
  });

  it("control: a fallback composite over streaming leaves still streams the internal call", async () => {
    const calls: string[] = [];
    const composite = withModelFallbacks(transport("a", calls), [transport("b", calls)]);
    await generateViaStream(composite, request);
    expect(calls).toEqual(["a:stream"]);
  });
});
