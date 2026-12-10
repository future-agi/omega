import { describe, expect, it } from "vitest";

import { agent, chatCompletionsModel, createOmega, jsonObjectOutput, runAgent, tool } from "./framework.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";

/**
 * LIVE evidence for the OpenAI-compatible route (`chatCompletionsModel`) and the OpenAI-compatible
 * embedder (`createOpenAIEmbedder`) against a real server's `/v1`: by default Ollama's. Chat, a tool
 * call, streaming with usage, a `response_format` JSON-schema answer, and embeddings from two local
 * models. It skips, and says why, only when the server is not reachable or a model is not pulled.
 *
 *   ollama serve &
 *   ollama pull qwen2.5:0.5b && ollama pull all-minilm && ollama pull nomic-embed-text
 *   pnpm --filter @omega/core exec vitest run src/openai-compatible-local.live.test.ts
 *
 * `OMEGA_TEST_OLLAMA_URL` (default http://127.0.0.1:11434) and `OMEGA_TEST_OLLAMA_MODEL` (default
 * qwen2.5:0.5b) point it elsewhere. The same checks run through a LiteLLM proxy in
 * `openai-compatible-litellm.live.test.ts`.
 */

const ROOT = process.env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434";
const BASE_URL = `${ROOT}/v1`;
const MODEL = process.env.OMEGA_TEST_OLLAMA_MODEL ?? "qwen2.5:0.5b";
const EMBEDDERS = [
  { model: "all-minilm", dimensions: 384 },
  { model: "nomic-embed-text", dimensions: 768 }
] as const;
const COMMAND =
  `ollama serve & ollama pull ${MODEL} && ollama pull all-minilm && ollama pull nomic-embed-text; ` +
  "pnpm --filter @omega/core exec vitest run src/openai-compatible-local.live.test.ts";

async function pulledModels(): Promise<string[] | undefined> {
  try {
    const response = await fetch(`${ROOT}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { models?: { name: string }[] };
    return (body.models ?? []).map((model) => model.name);
  } catch {
    return undefined;
  }
}

const models = await pulledModels();
const has = (name: string) => models !== undefined && models.some((pulled) => pulled === name || pulled === `${name}:latest`);
const chatLive = has(MODEL);
const embedLive = EMBEDDERS.every(({ model }) => has(model));
if (!chatLive || !embedLive) {
  console.warn(
    models === undefined
      ? `[openai-compatible-local.live] SKIPPED: no Ollama at ${ROOT}. To run: ${COMMAND}`
      : `[openai-compatible-local.live] SKIPPED some tests: a model is not pulled at ${ROOT}. To run: ${COMMAND}`
  );
}

const TIMEOUT = 180_000;

/** The provider, with a fetch that records each request body before sending it to the real server. */
function local() {
  const bodies: Record<string, unknown>[] = [];
  const recording: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return fetch(input, init);
  };
  const provider = chatCompletionsModel({ id: "local", baseUrl: BASE_URL, model: MODEL, nativeStructuredOutput: true, fetch: recording });
  return { provider, bodies };
}

describe.skipIf(!chatLive)(`chatCompletionsModel against Ollama's /v1 (${MODEL})`, () => {
  it("answers, streams by default and reads usage from the last chunk", { timeout: TIMEOUT }, async () => {
    const { provider, bodies } = local();
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: provider.id, temperature: 0 },
      "What is the capital of Portugal?",
      { providers: [provider] }
    );
    expect(result.content).toMatch(/Lisbon/);
    expect(bodies[0]).toMatchObject({ model: MODEL, stream: true, stream_options: { include_usage: true }, temperature: 0 });
    expect(result.usage?.inputTokens).toBeGreaterThan(0);
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
  });

  it("calls a function tool and answers from its result", { timeout: TIMEOUT }, async () => {
    const { provider } = local();
    const calls: unknown[] = [];
    const getOrderStatus = tool({
      name: "get_order_status",
      description: "Status of one order, by its id such as A-1001.",
      inputSchema: { orderId: "string" },
      execute: ({ orderId }: { orderId: string }) => {
        calls.push({ orderId });
        return { orderId, status: "shipped" };
      }
    });
    const result = await runAgent(
      { name: "Orders", instructions: "Use get_order_status to look orders up.", model: provider.id, temperature: 0, tools: [getOrderStatus] },
      "What is the status of order A-1001?",
      { providers: [provider] }
    );
    expect(calls).toEqual([{ orderId: "A-1001" }]);
    expect(String(result.content).toLowerCase()).toContain("shipped");
  });

  it("streams the answer as several text deltas", { timeout: TIMEOUT }, async () => {
    const { provider } = local();
    const deltas: string[] = [];
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: provider.id, temperature: 0 },
      "Name one primary colour.",
      {
        providers: [provider],
        run: {
          onModelStreamEvent: (event) => {
            if (event.kind === "model.stream.delta" && typeof event.content === "string") deltas.push(event.content);
          }
        }
      }
    );
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("").trim()).toBe(String(result.content).trim());
  });

  it("sends the output schema as response_format and gets a valid value back", { timeout: TIMEOUT }, async () => {
    const { provider, bodies } = local();
    const app = createOmega({
      providers: [provider],
      agents: [
        agent({
          name: "Extractor",
          instructions: "Return the city and its country.",
          model: provider.id,
          temperature: 0,
          output: jsonObjectOutput({ city: { type: "string" }, country: { type: "string" } })
        })
      ]
    });
    const result = await app.runJson("Lisbon is lovely in May.");
    expect((bodies[0]?.response_format as { type?: string } | undefined)?.type).toBe("json_schema");
    expect(String((result.value as { city: string }).city)).toMatch(/Lisbon/);
    expect(typeof (result.value as { country: unknown }).country).toBe("string");
  });
});

describe.skipIf(!embedLive)("createOpenAIEmbedder against Ollama's /v1/embeddings", () => {
  for (const { model, dimensions } of EMBEDDERS) {
    it(`${model}: real ${dimensions}-number vectors that rank by meaning`, { timeout: TIMEOUT }, async () => {
      const reasons: string[] = [];
      const embedder = createOpenAIEmbedder({ baseUrl: BASE_URL, model, onFallback: (reason) => reasons.push(reason) });
      expect(embedder.id).toBe(`openai-embedder:${model}@${dimensions}`);
      const texts = ["Quarterly revenue was 2.3M USD, up 15%.", "The office moves to a new floor in May."];
      const results = await embedder.embedMany!(texts, "document");
      expect(results.map((result) => result.degraded === true)).toEqual([false, false]);
      expect(results.map((result) => result.vector.length)).toEqual([dimensions, dimensions]);
      expect(reasons).toEqual([]);

      const query = await embedder.embed("How is the business performing financially?", "query");
      const cosine = (a: number[], b: number[]) => {
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length; i += 1) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
        return dot / Math.sqrt(na * nb);
      };
      expect(cosine(query, results[0]!.vector)).toBeGreaterThan(cosine(query, results[1]!.vector));
    });
  }

  it("an unknown embedding model fails soft: degraded lexical vectors and an onFallback reason", { timeout: TIMEOUT }, async () => {
    const reasons: string[] = [];
    const embedder = createOpenAIEmbedder({ baseUrl: BASE_URL, model: "omega-no-such-embedder", dimensions: 64, onFallback: (reason) => reasons.push(reason) });
    const [result] = await embedder.embedMany!(["hello"], "document");
    expect(result!.degraded).toBe(true);
    expect(result!.vector).toHaveLength(64);
    expect(reasons.length).toBe(1);
  });
});
