import { describe, expect, it } from "vitest";

import { createOpenAIEmbedder } from "./openai-embedder.js";

/**
 * LIVE evidence for `createOpenAIEmbedder` against free, local OpenAI-compatible embedding servers:
 * a Hugging Face text-embeddings-inference
 * CPU container (BAAI/bge-small-en-v1.5, 384). Ollama is covered by openai-compatible-local.live.test.ts. It must return real vectors of the known length (not a
 * degraded fallback) that rank a related record above an unrelated one. A server that is not reachable
 * skips its block, by name, with the command that starts it.
 *
 *   docker run -d --name omega-tei --memory 2g -p 127.0.0.1:18091:80 \
 *     ghcr.io/huggingface/text-embeddings-inference:cpu-1.8 --model-id BAAI/bge-small-en-v1.5
 *   pnpm --filter @omega/core exec vitest run src/openai-embedder-local-servers.live.test.ts
 *
 * OMEGA_TEST_TEI_URL (default http://127.0.0.1:18091) points it elsewhere. TEI rejects more than 32 inputs per
 * request by default (HTTP 413), so the embedder is built with maxBatch 32 and 40 distinct texts are embedded.
 */

const TEI = process.env.OMEGA_TEST_TEI_URL ?? "http://127.0.0.1:18091";
const RELATED = "Quarterly revenue was 2.3M USD, up 15%.";
const UNRELATED = "The office moves to a new floor in May.";
const QUERY = "How is the business performing financially?";

async function up(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return dot / Math.sqrt(na * nb);
}

const targets = [
  { name: "TEI BAAI/bge-small-en-v1.5", baseUrl: `${TEI}/v1`, model: "BAAI/bge-small-en-v1.5", dimensions: 384, live: await up(`${TEI}/health`) }
];

for (const target of targets) {
  if (!target.live) console.warn(`[openai-embedder-local-servers.live] ${target.name}: SKIPPED, not reachable (see this file's header).`);
  describe.skipIf(!target.live)(`createOpenAIEmbedder against ${target.name}`, () => {
    it("returns real vectors of the table's length that rank by meaning", { timeout: 120_000 }, async () => {
      const reasons: string[] = [];
      const embedder = createOpenAIEmbedder({ baseUrl: target.baseUrl, model: target.model, maxBatch: 32, onFallback: (r) => reasons.push(r) });
      expect(embedder.dimensions).toBe(target.dimensions);
      const records = await embedder.embedMany!([RELATED, UNRELATED], "document");
      const query = await embedder.embed(QUERY, "query");
      expect(reasons).toEqual([]);
      expect(records.map((r) => r.degraded === true)).toEqual([false, false]);
      expect(records.map((r) => r.vector.length)).toEqual([target.dimensions, target.dimensions]);
      const [related, unrelated] = [cosine(query, records[0]!.vector), cosine(query, records[1]!.vector)];
      console.log(`[live] ${target.name}: id=${embedder.id} dims=${records[0]!.vector.length} cos(related)=${related.toFixed(3)} cos(unrelated)=${unrelated.toFixed(3)}`);
      expect(related).toBeGreaterThan(unrelated);
    });

    it("embeds more than TEI's 32-input limit across batches without degrading any vector", { timeout: 120_000 }, async () => {
      const reasons: string[] = [];
      const embedder = createOpenAIEmbedder({ baseUrl: target.baseUrl, model: target.model, maxBatch: 32, onFallback: (r) => reasons.push(r) });
      const texts = Array.from({ length: 40 }, (_, i) => `Distinct record number ${i}: revenue line ${i * 7} for region ${i % 5}.`);
      const out = await embedder.embedMany!(texts, "document");
      expect(reasons).toEqual([]);
      expect(out).toHaveLength(40);
      expect(out.every((r) => r.degraded !== true && r.vector.length === target.dimensions)).toBe(true);
    });
  });
}
