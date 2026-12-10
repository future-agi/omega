// Retrieval's embedding leg with a real embedding model: nomic-embed-text in a local Ollama, through
// createOpenAIEmbedder and Ollama's OpenAI-compatible /v1/embeddings route. A question that shares no
// word with the note finds it only when the store has an embedder.
//
//   OMEGA_DOCS_LIVE_OLLAMA_EMBED=nomic-embed-text node --import tsx --test examples/docs/memory/retrieval/embedding-leg.live.test.ts
//
// OLLAMA_HOST overrides the server address (default http://127.0.0.1:11434). No key, no cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAIEmbedder } from "@omega/core";
import { InMemoryMemoryStore, type MemoryEmbedder } from "@omega/memory";

const model = process.env.OMEGA_DOCS_LIVE_OLLAMA_EMBED ?? "";
const host = (process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/+$/, "");
const up = model !== "" && (await fetch(`${host}/api/tags`).then((r) => r.ok, () => false));
const skip = model === "" ? "set OMEGA_DOCS_LIVE_OLLAMA_EMBED=<embedding model> to use a local Ollama" : !up ? `no Ollama server at ${host}` : undefined;

const NOTES = [
  "Refund approval needs a manager.",
  "The cafeteria opens at noon on weekdays.",
  "Laptops are replaced every three years."
];
const QUESTION = "Who has to authorize reimbursements?";

async function rank(embedder: MemoryEmbedder | null): Promise<string[]> {
  const store = new InMemoryMemoryStore({ embedder, embeddingWeight: 6 });
  for (const content of NOTES) await store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.8 });
  const results = await store.search({ text: QUESTION, scopes: ["workspace"], workspaceId: "acme", retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true } });
  return results.map((result) => `${result.score.toFixed(4)}  cosine=${result.signals?.embeddingCosine ?? "-"}  ${result.record.content}`);
}

test("a real embedding model finds the paraphrase that shares no word with the question", { skip }, async () => {
  const embedder = createOpenAIEmbedder({ baseUrl: `${host}/v1`, model, apiKey: "ollama" });
  const lexical = await rank(null);
  const hybrid = await rank(embedder);
  process.stdout.write(`question: ${QUESTION}\nembedder: null\n  ${lexical.join("\n  ") || "(no results)"}\nembedder: ${model} (Ollama)\n  ${hybrid.join("\n  ")}\n`);
  assert.deepEqual(lexical, [], "with no embedder, no note shares a word with the question");
  assert.ok(hybrid[0]!.endsWith("Refund approval needs a manager."), "the note about refunds ranks first");
});
