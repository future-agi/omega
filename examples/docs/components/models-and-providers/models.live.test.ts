// The models-and-providers page, live: the Vertex AI example itself, run with a real service-account key,
// and a model on a local Ollama server through both of its routes (native /api/chat and the
// OpenAI-compatible /v1 that chatCompletionsModel speaks).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/models-and-providers/models.live.test.ts
//
// The Ollama tests also need a running Ollama with the model pulled (default qwen2.5:0.5b; set
// OMEGA_DOCS_LIVE_OLLAMA_MODEL to change it): ollama pull qwen2.5:0.5b
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chatCompletionsModel, createOllamaChatProvider, resolveVertexCredentialsPath, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { main as vertexExample } from "./vertex.ts";

const live = liveModel();
const OLLAMA = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const OLLAMA_MODEL = process.env.OMEGA_DOCS_LIVE_OLLAMA_MODEL ?? "qwen2.5:0.5b";

async function ollamaSkip(): Promise<string | undefined> {
  if (process.env.OMEGA_DOCS_LIVE !== "1") return "set OMEGA_DOCS_LIVE=1 to run against a real model";
  if (live.skip?.includes("snippet runner")) return live.skip;
  try {
    const tags = (await (await fetch(`${OLLAMA}/api/tags`)).json()) as { models: { name: string }[] };
    return tags.models.some((model) => model.name === OLLAMA_MODEL) ? undefined : `ollama pull ${OLLAMA_MODEL}`;
  } catch {
    return `no Ollama server at ${OLLAMA}`;
  }
}

test("the page's Vertex AI example answers with a real key", { skip: live.skip ?? (process.env.OMEGA_DOCS_LIVE_OLLAMA ? "Vertex test" : undefined) }, async (t) => {
  t.mock.method(console, "log", () => {});
  const keyFile = resolveVertexCredentialsPath()!;
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? (JSON.parse(readFileSync(keyFile, "utf8")) as { project_id: string }).project_id;
  const { id, result } = await vertexExample(project);
  liveLog(`${id}: ${liveText(result.content)}`);
  assert.equal(id, "vertex:gemini-3.5-flash");
  assert.match(liveText(result.content), /Lisbon/);
});

test("a local Ollama model answers through the native provider and the OpenAI-compatible route", async (t) => {
  const skip = await ollamaSkip();
  if (skip) return t.skip(skip);
  const native = createOllamaChatProvider({ model: OLLAMA_MODEL, baseUrl: OLLAMA });
  const compatible = chatCompletionsModel({ id: "local-ollama", baseUrl: `${OLLAMA}/v1`, model: OLLAMA_MODEL, apiKey: "" });
  for (const provider of [native, compatible]) {
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model: provider.id },
      "What is the capital of Portugal?",
      { providers: [provider] }
    );
    liveLog(`${provider.id}: ${liveText(result.content)}`);
    assert.match(liveText(result.content), /Lisbon/i);
  }
});
