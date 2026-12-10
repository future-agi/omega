import { runAgent } from "@omega/core";
import { describe, expect, it } from "vitest";

import { createOmegaChatModelProvider, runOmegaChatModelProviderConformanceKit } from "./index.js";

/**
 * LIVE evidence for the packaged Chat Completions adapter and its conformance kit against a real
 * model service: Ollama's OpenAI-compatible /v1. The in-package tests use a recording fetch; this one
 * certifies a real server, and an agent runs on the adapter. It skips, and says why, only when Ollama
 * is not reachable or the model is not pulled.
 *
 *   ollama serve & ollama pull qwen2.5:0.5b
 *   pnpm --filter @omega/model-chat-provider exec vitest run src/conformance-ollama.live.test.ts
 *
 * `OMEGA_TEST_OLLAMA_URL` (default http://127.0.0.1:11434) and `OMEGA_TEST_OLLAMA_MODEL` (default
 * qwen2.5:0.5b) point it elsewhere.
 */

const ROOT = process.env.OMEGA_TEST_OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.OMEGA_TEST_OLLAMA_MODEL ?? "qwen2.5:0.5b";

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
const live = models !== undefined && models.some((name) => name === MODEL || name === `${MODEL}:latest`);
if (!live) {
  console.warn(
    `[conformance-ollama.live] SKIPPED: no Ollama with ${MODEL} at ${ROOT}. To run: ollama serve & ollama pull ${MODEL}; ` +
      "pnpm --filter @omega/model-chat-provider exec vitest run src/conformance-ollama.live.test.ts"
  );
}

describe.skipIf(!live)(`the Chat Completions adapter against Ollama's /v1 (${MODEL})`, () => {
  it("passes all five conformance gates against the real server", { timeout: 180_000 }, async () => {
    const result = await runOmegaChatModelProviderConformanceKit({ baseUrl: `${ROOT}/v1`, model: MODEL, live: true });
    expect(result).toMatchObject({ status: "passed", ready: true, summary: { gates: 5, failedGates: 0, noSecretGate: "passed" } });
  });

  it("runs an agent on the adapter", { timeout: 180_000 }, async () => {
    const provider = createOmegaChatModelProvider({ id: "ollama-adapter", baseUrl: `${ROOT}/v1`, model: MODEL });
    expect(provider.descriptor.adapterFamily).toBe("chat-compatible");
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: provider.id, temperature: 0 },
      "What is the capital of Portugal?",
      { providers: [provider] }
    );
    expect(result.content).toMatch(/Lisbon/);
  });
});
