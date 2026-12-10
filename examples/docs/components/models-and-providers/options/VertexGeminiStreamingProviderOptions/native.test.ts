// A stand-in for Vertex's native streamGenerateContent endpoint answers with Gemini's own event
// stream: a thinking summary, then the answer in two pieces. The provider emits them as reasoning and
// delta events, and sends thinkingLevel LOW.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createVertexGeminiStreamingProvider } from "@omega/core";
import { markTestFetch } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { main } from "./native.ts";

const STREAM_URL =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-3.5-flash:streamGenerateContent?alt=sse";

function geminiStream(): Response {
  const chunks = [
    { candidates: [{ content: { role: "model", parts: [{ text: "Scattering of short wavelengths.", thought: true }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "Air scatters blue light" }] } }] },
    {
      candidates: [{ content: { role: "model", parts: [{ text: " more than red." }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 9, thoughtsTokenCount: 5, totalTokenCount: 26 }
    }
  ];
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

test("reasoning and text stream as separate events; the request asks for thinkingLevel LOW", async (t) => {
  const guarded = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  const urls: string[] = [];
  // Marked as a test's stand-in: a provider built with no `fetch` calls only a marked globalThis.fetch.
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    bodies.push(JSON.parse(String(init?.body)));
    return geminiStream();
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = guarded; });

  const lines: string[] = [];
  const result = await main(async () => "access-token", (line) => lines.push(line));
  assert.equal(result.content, "Air scatters blue light more than red.");
  assert.deepEqual(lines, ["[thinking] Scattering of short wavelengths.", "[text] Air scatters blue light", "[text]  more than red."]);
  assert.deepEqual(urls, [STREAM_URL]);
  assert.deepEqual((bodies[0]!.generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "LOW" });
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 9, reasoningTokens: 5, totalTokens: 26 });
});

test("the id, the declared limits, and the defaults", () => {
  const native = (extra: object) => createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", ...extra });
  assert.equal(native({}).id, MODELS.vertex, "global: vertex:<model>");
  assert.equal(native({ location: "us-central1" }).id, "vertex:gemini-3.5-flash@us-central1");
  assert.equal(native({ id: "gemini-native" }).id, "gemini-native");
  assert.deepEqual(native({}).limits?.outputTokens, { value: 65_536, source: "builtin" }, "from the built-in catalog");
  assert.deepEqual(native({ limits: { outputTokens: { value: 8192, source: "user" } } }).limits?.outputTokens, { value: 8192, source: "user" });
});

test("fetch sends each request, apiVersion is in the path, thoughtSignatureFallback fills an unsigned call, and timeoutMs aborts", async () => {
  const { modelRequest } = await import("../../model-request.ts");
  const urls: string[] = [];
  const signatures: unknown[] = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    const body = JSON.parse(String(init?.body)) as { contents: { parts: { functionCall?: unknown; thoughtSignature?: unknown }[] }[] };
    const call = body.contents.flatMap((content) => content.parts).find((part) => part.functionCall !== undefined);
    signatures.push(call?.thoughtSignature ?? "(none)");
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }));
  }) as typeof fetch;
  const history = [
    { role: "assistant" as const, content: "", toolCalls: [{ id: "c1", name: "get_weather", arguments: { city: "Lisbon" } }] },
    { role: "tool" as const, name: "get_weather", toolCallId: "c1", content: "sunny" }
  ];
  const native = (extra: object) => createVertexGeminiStreamingProvider({
    project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", fetch: recording, ...extra
  });
  await native({}).generate(modelRequest("And tomorrow?", { history }));
  await native({ thoughtSignatureFallback: false, apiVersion: "v1beta1" }).generate(modelRequest("And tomorrow?", { history }));
  assert.deepEqual(urls, [
    "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.5-flash:generateContent",
    "https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/publishers/google/models/gemini-3.5-flash:generateContent"
  ], "the provider's own fetch sent both requests");
  assert.deepEqual(signatures, ["skip_thought_signature_validator", "(none)"]);

  // Like a real request that never answers, the stand-in holds the process open until it is aborted.
  const hang = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const socket = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(socket);
        reject(init.signal!.reason);
      });
    })) as typeof fetch;
  await assert.rejects(native({ fetch: hang, timeoutMs: 50 }).generate(modelRequest()), (error: Error) => {
    assert.equal(error.name, "TimeoutError");
    return true;
  });
});

test('reasoningEffort: "" on the provider or on a request sends thinkingBudget 0', async (t) => {
  const { modelRequest } = await import("../../model-request.ts");
  const guarded = globalThis.fetch;
  const configs: unknown[] = [];
  globalThis.fetch = markTestFetch((async (_input: string | URL | Request, init?: RequestInit) => {
    configs.push((JSON.parse(String(init?.body)) as { generationConfig?: unknown }).generationConfig);
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }));
  }) as typeof fetch);
  t.after(() => { globalThis.fetch = guarded; });
  const off = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", reasoningEffort: "", tokenSource: async () => "t" });
  await off.generate(modelRequest());
  await off.generate(modelRequest("hi", { reasoningEffort: "" }));
  const high = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t" });
  await high.generate(modelRequest());
  assert.deepEqual(configs, [
    { thinkingConfig: { thinkingBudget: 0 } },
    { thinkingConfig: { thinkingBudget: 0 } },
    { thinkingConfig: { thinkingLevel: "HIGH" } }
  ]);
});
