import { describe, expect, it } from "vitest";

import { agent, chatCompletionsModel, createOmega, jsonObjectOutput, runAgent, tool } from "./framework.js";
import { createOpenAIEmbedder } from "./openai-embedder.js";

/**
 * LIVE evidence for `chatCompletionsModel` and `createOpenAIEmbedder` through a real LiteLLM proxy
 * (ghcr.io/berriai/litellm:v1.103.3) that fronts a local Ollama: a gateway with a key, model aliases
 * and its own streaming, not Ollama's /v1. It skips only when the proxy is not reachable, and then
 * prints every command below on one line. Start Ollama with the two models, then the proxy, from
 * the repository root:
 *
 *   ollama serve & ollama pull qwen2.5:0.5b && ollama pull nomic-embed-text
 *   docker run -d --name omega-litellm -p 54000:4000 -m 1g -e LITELLM_MASTER_KEY=sk-local-test \
 *     -v "$PWD/examples/docs/integrations/models/local/litellm.yaml:/app/config.yaml:ro" \
 *     ghcr.io/berriai/litellm:v1.103.3 --config /app/config.yaml --port 4000
 *   until curl -sf -o /dev/null -H 'authorization: Bearer sk-local-test' http://127.0.0.1:54000/v1/models; do sleep 2; done
 *   pnpm --filter @omega/core exec vitest run src/openai-compatible-litellm.live.test.ts
 *   docker rm -f omega-litellm
 *
 * `OMEGA_TEST_LITELLM_URL` (default http://127.0.0.1:54000/v1) and `OMEGA_TEST_LITELLM_KEY` (default
 * sk-local-test, the proxy's master key above) point it elsewhere.
 */

const BASE_URL = process.env.OMEGA_TEST_LITELLM_URL ?? "http://127.0.0.1:54000/v1";
const KEY = process.env.OMEGA_TEST_LITELLM_KEY ?? "sk-local-test";
const COMMAND = [
  "ollama serve & ollama pull qwen2.5:0.5b && ollama pull nomic-embed-text",
  'docker run -d --name omega-litellm -p 54000:4000 -m 1g -e LITELLM_MASTER_KEY=sk-local-test -v "$PWD/examples/docs/integrations/models/local/litellm.yaml:/app/config.yaml:ro" ghcr.io/berriai/litellm:v1.103.3 --config /app/config.yaml --port 4000',
  "until curl -sf -o /dev/null -H 'authorization: Bearer sk-local-test' http://127.0.0.1:54000/v1/models; do sleep 2; done",
  "pnpm --filter @omega/core exec vitest run src/openai-compatible-litellm.live.test.ts",
  "docker rm -f omega-litellm"
].join("; ");

async function servedModels(): Promise<string[] | undefined> {
  try {
    const response = await fetch(`${BASE_URL}/models`, { headers: { authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(3000) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { data?: { id: string }[] };
    return (body.data ?? []).map((model) => model.id);
  } catch {
    return undefined;
  }
}

const models = await servedModels();
const live = models !== undefined && models.includes("local-chat") && models.includes("local-embed");
if (!live) console.warn(`[openai-compatible-litellm.live] SKIPPED: no LiteLLM proxy serving local-chat and local-embed at ${BASE_URL}. To run: ${COMMAND}`);

const TIMEOUT = 180_000;

function proxy() {
  const bodies: Record<string, unknown>[] = [];
  const headers: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    headers.push(new Headers(init?.headers).get("authorization") ?? "");
    return fetch(input, init);
  };
  const provider = chatCompletionsModel({ id: "litellm", baseUrl: BASE_URL, model: "local-chat", apiKey: KEY, nativeStructuredOutput: true, fetch: recording });
  return { provider, bodies, headers };
}

describe.skipIf(!live)("chatCompletionsModel through a LiteLLM proxy in front of Ollama", () => {
  it("answers with the key as a bearer token, streaming, with usage", { timeout: TIMEOUT }, async () => {
    const { provider, bodies, headers } = proxy();
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: provider.id, temperature: 0 },
      "What is the capital of Portugal?",
      { providers: [provider] }
    );
    expect(result.content).toMatch(/Lisbon/);
    expect(headers[0]).toBe(`Bearer ${KEY}`);
    expect(bodies[0]).toMatchObject({ model: "local-chat", stream: true });
    expect(result.usage?.inputTokens).toBeGreaterThan(0);
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
  });

  it("calls a function tool through the proxy and answers from its result", { timeout: TIMEOUT }, async () => {
    const { provider } = proxy();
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
    const { provider } = proxy();
    const deltas: string[] = [];
    await runAgent(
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
  });

  it("passes response_format through and gets a value that matches the schema", { timeout: TIMEOUT }, async () => {
    const { provider, bodies } = proxy();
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
  });

  // A key other than the master key is looked up as a virtual key. With no database configured,
  // LiteLLM v1.103.3 refuses it with 400 "No connected db." rather than 401: either way, refused.
  it("a key other than the proxy's is refused before any model call", { timeout: TIMEOUT }, async () => {
    const wrong = chatCompletionsModel({ id: "litellm-wrong", baseUrl: BASE_URL, model: "local-chat", apiKey: "sk-wrong" });
    await expect(
      runAgent({ name: "Helper", instructions: "Hi.", model: wrong.id }, "hi", { providers: [wrong] })
    ).rejects.toThrow(/Model provider litellm-wrong failed: 4\d\d /);
  });

  it("embeds through the proxy's /v1/embeddings under its alias", { timeout: TIMEOUT }, async () => {
    const reasons: string[] = [];
    const embedder = createOpenAIEmbedder({ baseUrl: BASE_URL, apiKey: KEY, model: "local-embed", dimensions: 768, onFallback: (reason) => reasons.push(reason) });
    expect(embedder.id).toBe("openai-embedder:local-embed@768");
    const results = await embedder.embedMany!(["Quarterly revenue was 2.3M USD, up 15%."], "document");
    expect(reasons).toEqual([]);
    expect(results[0]!.degraded === true).toBe(false);
    expect(results[0]!.vector).toHaveLength(768);
  });
});
