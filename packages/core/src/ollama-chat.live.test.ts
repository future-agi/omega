import { describe, expect, it } from "vitest";

import { createOllamaChatProvider } from "./ollama-chat.js";
import { runAgent, tool } from "./framework.js";

/**
 * LIVE evidence for `createOllamaChatProvider` against a real `ollama serve`, not the stand-in the
 * docs tests use: a plain answer, a tool call, a streamed answer, a JSON-schema answer (`format`)
 * and the token counts. It skips, and says why, only when Ollama is not reachable or the model is
 * not pulled, so a skipped run is an honest "not measured", never a fake pass.
 *
 *   ollama serve &
 *   ollama pull qwen2.5:0.5b
 *   pnpm --filter @omega/core exec vitest run src/ollama-chat.live.test.ts
 *
 * `OMEGA_TEST_OLLAMA_URL` (default http://127.0.0.1:11434) and `OMEGA_TEST_OLLAMA_MODEL` (default
 * qwen2.5:0.5b) point it elsewhere. Greedy sampling (`temperature: 0`, a fixed seed) keeps the small
 * model's answers repeatable; the assertions check structure, not prose.
 */

const BASE_URL = process.env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.OMEGA_TEST_OLLAMA_MODEL ?? "qwen2.5:0.5b";
const COMMAND = "ollama serve & ollama pull " + MODEL + "; pnpm --filter @omega/core exec vitest run src/ollama-chat.live.test.ts";

async function pulledModels(): Promise<string[] | undefined> {
  try {
    const response = await fetch(`${BASE_URL}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { models?: { name: string }[] };
    return (body.models ?? []).map((model) => model.name);
  } catch {
    return undefined;
  }
}

const models = await pulledModels();
const live = models !== undefined && models.some((name) => name === MODEL || name === `${MODEL}:latest`);
if (!live) {
  console.warn(
    models === undefined
      ? `[ollama-chat.live] SKIPPED: no Ollama at ${BASE_URL}. To run: ${COMMAND}`
      : `[ollama-chat.live] SKIPPED: ${MODEL} is not pulled at ${BASE_URL}. To run: ${COMMAND}`
  );
}

const SAMPLING = { temperature: 0, seed: 7 };
const TIMEOUT = 180_000; // the first call loads the model

function provider(extra: Partial<Parameters<typeof createOllamaChatProvider>[0]> = {}) {
  return createOllamaChatProvider({ baseUrl: BASE_URL, model: MODEL, numCtx: 4096, options: SAMPLING, ...extra });
}

describe.skipIf(!live)(`createOllamaChatProvider against a real Ollama (${MODEL})`, () => {
  it("answers a plain question and reports Ollama's token counts", { timeout: TIMEOUT }, async () => {
    const chat = provider();
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: chat.id },
      "What is the capital of Portugal?",
      { providers: [chat] }
    );
    expect(result.content).toMatch(/Lisbon/);
    expect(result.usage?.inputTokens).toBeGreaterThan(0);
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
    expect(chat.billing).toBe("free");
  });

  it("calls a tool with object arguments and answers from its result", { timeout: TIMEOUT }, async () => {
    const chat = provider();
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
      { name: "Orders", instructions: "Use get_order_status to look orders up.", model: chat.id, tools: [getOrderStatus] },
      "What is the status of order A-1001?",
      { providers: [chat] }
    );
    expect(calls).toEqual([{ orderId: "A-1001" }]);
    expect(String(result.content).toLowerCase()).toContain("shipped");
  });

  it("streams the answer as several text deltas", { timeout: TIMEOUT }, async () => {
    const chat = provider();
    const deltas: string[] = [];
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: chat.id },
      "Name one primary colour.",
      {
        providers: [chat],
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

  it("returns JSON that matches the schema sent as format", { timeout: TIMEOUT }, async () => {
    const json = provider({
      id: `ollama-json/${MODEL}`,
      format: {
        type: "object",
        properties: { city: { type: "string" }, country: { type: "string" } },
        required: ["city", "country"]
      }
    });
    const result = await runAgent(
      { name: "Extractor", instructions: "Return the city and its country as JSON.", model: json.id },
      "Lisbon is lovely in May.",
      { providers: [json] }
    );
    const value = JSON.parse(String(result.content)) as Record<string, unknown>;
    expect(typeof value.city).toBe("string");
    expect(typeof value.country).toBe("string");
    expect(String(value.city)).toMatch(/Lisbon/);
  });

  it("fails a model the server has not pulled with Ollama's 404", { timeout: TIMEOUT }, async () => {
    const missing = createOllamaChatProvider({ baseUrl: BASE_URL, model: "omega-no-such-model:0b" });
    await expect(
      runAgent({ name: "Helper", instructions: "Hi.", model: missing.id }, "hi", { providers: [missing] })
    ).rejects.toThrow(/Model provider ollama\/omega-no-such-model:0b failed: 404/);
  });
});
