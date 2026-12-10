import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractMemoryCascade, memoryExtractionCompletionFromProvider, modelCascadePassesFromProvider, modelStageFromProvider } from "./index.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelProvider } from "./types.js";

/**
 * LIVE: the memory extraction cascade driven by a real Vertex Gemini model, both shapes (single stage and three
 * passes). Asserted: every entity the model contributes is grounded in the text (the cascade's own guarantee),
 * the model actually contributed (accepted > 0), and no pass fell back.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_VERTEX_CREDS=<key file> pnpm --filter @omega/core exec vitest run src/memory-extraction-provider.live.test.ts
 */
const credsPath = process.env.OMEGA_VERTEX_CREDS?.trim();
const enabled = process.env.OMEGA_LIVE_MATRIX === "1" && credsPath !== undefined && credsPath !== "";
const MODEL = process.env.OMEGA_LIVE_MODEL_VERTEX ?? "gemini-3.5-flash";

function provider(): ModelProvider {
  const sa = JSON.parse(readFileSync(credsPath!, "utf8")) as { client_email: string; private_key: string; project_id: string; token_uri?: string };
  return createVertexGeminiStreamingProvider({
    serviceAccount: { client_email: sa.client_email, private_key: sa.private_key, ...(sa.token_uri ? { token_uri: sa.token_uri } : {}) },
    project: process.env.OMEGA_VERTEX_PROJECT || sa.project_id,
    location: process.env.OMEGA_VERTEX_LOCATION || "global",
    model: MODEL,
    reasoningEffort: ""
  });
}

const TEXT =
  "Priya Raman, the head of procurement at Northwind Logistics, approved the Meridian warehouse contract on 14 March. " +
  "The steering board will review the Meridian rollout again in June.";

describe.skipIf(!enabled)("memory extraction with a real model (Vertex)", () => {
  it("one-call completion returns JSON text the parser accepts", async () => {
    const complete = memoryExtractionCompletionFromProvider(provider(), { maxOutputTokens: 400 });
    const raw = await complete('Reply with exactly this JSON and nothing else: {"entities":[{"name":"Northwind Logistics"}]}');
    expect(raw).toContain("Northwind");
  }, 120_000);

  it("single model stage: contributes grounded entities", async () => {
    const result = await extractMemoryCascade(TEXT, { modelStage: modelStageFromProvider(provider(), { maxOutputTokens: 800 }) });
    for (const e of result.entities) expect(TEXT.toLowerCase()).toContain(e.name.toLowerCase());
    expect(result.stats.modelAcceptedEntities).toBeGreaterThan(0);
    expect(result.entities.some((e) => /northwind|priya|meridian/i.test(e.name))).toBe(true);
  }, 120_000);

  it("three passes: grounded, and none fell back to the deterministic result", async () => {
    const result = await extractMemoryCascade(TEXT, { passes: modelCascadePassesFromProvider(provider(), { maxOutputTokens: 800 }) });
    for (const e of result.entities) expect(TEXT.toLowerCase()).toContain(e.name.toLowerCase());
    expect(result.stats.passFallbacks).toEqual([]);
  }, 180_000);
});
