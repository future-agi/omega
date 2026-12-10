import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  ColVisionStage1Adapter,
  LateInteractionVisualIndex,
  computeMaxSim,
  createColVisionStage1Adapter,
  createDeterministicLateInteractionEncoder,
  createHttpLateInteractionEncoder,
  packMultiVectorMatrix
} from "./late-interaction.js";
import { ingestMultimodalSource } from "./pipeline.js";
import {
  MultimodalVectorIndex,
  createDeterministicMultimodalEmbedder,
  searchMultimodalMemory
} from "./retrieval.js";
import { InMemoryMediaVault, type MediaVaultTenant } from "./vault.js";
import { type VisualListwiseScorer } from "./visual-reranker.js";

const MINIMAL_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  )
);

const TENANT_A: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-alpha",
  workspaceId: "ws-mode-b"
};

const TENANT_B: MediaVaultTenant = {
  scope: "workspace",
  orgId: "org-beta",
  workspaceId: "ws-other"
};

describe("Mode B Late-Interaction Visual Patch Retriever", () => {
  it("computes exact ColPali/EVIE MaxSim and supports Prefix-MRL elastic truncation", () => {
    const q = packMultiVectorMatrix([
      [1, 0, 0, 0],
      [0, 1, 0, 0]
    ]);
    const docExact = packMultiVectorMatrix([
      [1, 0, 0, 0],
      [0, 0, 1, 0],
      [0, 1, 0, 0]
    ]);
    const docPartial = packMultiVectorMatrix([
      [1, 0, 0, 0],
      [0, 0, 0, 1]
    ]);

    expect(computeMaxSim(q, docExact)).toBeCloseTo(2.0, 5);
    expect(computeMaxSim(q, docExact, { normalizeByQueryLength: true })).toBeCloseTo(1.0, 5);
    expect(computeMaxSim(q, docPartial)).toBeCloseTo(1.0, 5);
    expect(computeMaxSim(q, docExact, { prefixDim: 2 })).toBeCloseTo(2.0, 5);

    const mismatched = packMultiVectorMatrix([[1, 0, 0]]);
    expect(computeMaxSim(q, mismatched)).toBe(0);
  });

  it("enforces strict tenant isolation, encoder versioning, allowedRecordIds, and cascading remove", () => {
    const index = new LateInteractionVisualIndex();
    const vecA = packMultiVectorMatrix([
      [1, 0, 0, 0],
      [0, 1, 0, 0]
    ]);
    const vecB = packMultiVectorMatrix([
      [1, 0, 0, 0],
      [0, 1, 0, 0]
    ]);

    index.upsert({ recordId: "rec-a1", tenant: TENANT_A, encoderId: "evie-4.5b", vectors: vecA, modality: "image" });
    index.upsert({ recordId: "rec-a2", tenant: TENANT_A, encoderId: "other-enc", vectors: vecA, modality: "image" });
    index.upsert({ recordId: "rec-b1", tenant: TENANT_B, encoderId: "evie-4.5b", vectors: vecB, modality: "image" });

    expect(index.size()).toBe(3);
    expect(index.size(TENANT_A)).toBe(2);
    expect(index.size(TENANT_B)).toBe(1);

    // Tenant A only sees tenant A + matching encoderId
    const hitsA = index.search(vecA, { tenant: TENANT_A, encoderId: "evie-4.5b" });
    expect(hitsA.map((h) => h.recordId)).toEqual(["rec-a1"]);

    // Allowed record set blocks deleted / superseded records
    const blocked = index.search(vecA, {
      tenant: TENANT_A,
      encoderId: "evie-4.5b",
      allowedRecordIds: new Set(["rec-other"])
    });
    expect(blocked).toHaveLength(0);

    // Cross-tenant remove does not delete Tenant B
    expect(index.remove(["rec-b1"], TENANT_A)).toBe(0);
    expect(index.size(TENANT_B)).toBe(1);
    expect(index.remove(["rec-a1"], TENANT_A)).toBe(1);
    expect(index.size(TENANT_A)).toBe(1);
  });

  it("preserves Mode A serverless behavior when lateInteraction is omitted and upgrades to Mode B + Stage-2 rerank when configured", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, readLog: false, writeGate: false });
    const vault = new InMemoryMediaVault();
    const vectorIndex = new MultimodalVectorIndex();
    const denseEmbedder = createDeterministicMultimodalEmbedder({ dimensions: 64 });
    const colEncoder = createDeterministicLateInteractionEncoder({ dimensions: 64, activeDim: 32 });
    const colAdapter: ColVisionStage1Adapter = createColVisionStage1Adapter({ encoder: colEncoder });

    // Ingest 3 visual pages: target has visual-only content (minimal OCR text) so Stage-1 Mode B must rescue it.
    const docs = [
      {
        id: "page-distractor-1",
        ocr: "Quarterly summary highlights generic corporate overview revenue growth",
        visualPayload: "generic corporate overview"
      },
      {
        id: "page-visual-chart",
        ocr: "Figure 4",
        visualPayload: "scope3 emissions intensity 2026 renewable turbine gigawatt chart"
      },
      {
        id: "page-distractor-2",
        ocr: "Quarterly appendix legal disclaimer footnote table",
        visualPayload: "legal disclaimer footnote"
      }
    ];

    const recordIdByDoc = new Map<string, string>();
    for (const d of docs) {
      const bytes = Uint8Array.from(Buffer.concat([Buffer.from(MINIMAL_PNG), Buffer.from(d.visualPayload, "utf8")]));
      const receipt = await ingestMultimodalSource(
        {
          uri: `report://${d.id}.png`,
          bytes: MINIMAL_PNG,
          filename: `${d.id}.png`,
          mediaType: "image/png"
        },
        { id: d.id, binding: TENANT_A, actor: "test", title: d.id },
        {
          store,
          vault,
          multimodalEmbedder: denseEmbedder,
          vectorIndex,
          writeGate: false,
          visionExtractor: {
            id: "mock-ocr",
            async extractImage() {
              return { extractedText: d.ocr, visualDescription: d.ocr };
            }
          }
        }
      );
      const rid = receipt.recordIds[0]!;
      recordIdByDoc.set(d.id, rid);
      await colAdapter.indexDocument({
        recordId: rid,
        tenant: TENANT_A,
        bytes,
        mediaType: "image/png",
        textFallback: d.visualPayload,
        modality: "image"
      });
    }

    const targetId = recordIdByDoc.get("page-visual-chart")!;

    // Mode A (no lateInteraction): remains backward-compatible
    const modeAResults = await searchMultimodalMemory(
      store,
      { text: "Quarterly summary corporate overview", limit: 3 },
      { tenant: TENANT_A, embedder: denseEmbedder, vectorIndex, limit: 3 }
    );
    expect(modeAResults.length).toBeGreaterThan(0);
    expect(modeAResults[0]!.retrievalMode).toBe("mode-a-serverless");
    expect(modeAResults[0]!.lateInteractionScore).toBeUndefined();

    // Mode B (lateInteraction + Stage-2 calibrated listwise visual reranker)
    let rerankerSawTargetImage = false;
    const scorer: VisualListwiseScorer = {
      id: "test-mode-b-vlm-reranker",
      async scoreBatch(input) {
        return input.candidates.map((c) => {
          if (c.recordId === targetId && c.imageBytes && c.imageBytes.byteLength > 0) {
            rerankerSawTargetImage = true;
          }
          return {
            recordId: c.recordId,
            visualScore: c.recordId === targetId ? 0.99 : 0.15,
            rationale: c.recordId === targetId ? "Exact chart for 2026 Scope 3 turbine emissions." : "Unrelated."
          };
        });
      }
    };

    const modeBResults = await searchMultimodalMemory(
      store,
      { text: "scope3 emissions intensity 2026 renewable turbine gigawatt chart", limit: 3 },
      {
        tenant: TENANT_A,
        embedder: denseEmbedder,
        vectorIndex,
        lateInteraction: { adapter: colAdapter, weight: 2.5 },
        visualReranker: { scorer, vault, maxCandidates: 3, visualWeight: 0.9 },
        limit: 3
      }
    );

    expect(modeBResults).toHaveLength(3);
    expect(modeBResults[0]!.record.id).toBe(targetId);
    expect(modeBResults[0]!.retrievalMode).toBe("mode-b-late-interaction");
    expect(modeBResults[0]!.lateInteractionRank).toBe(1);
    expect(modeBResults[0]!.signals?.visualRerankerId).toBe("test-mode-b-vlm-reranker");
    expect(rerankerSawTargetImage).toBe(true);
  });

  it("encodes queries and documents via createHttpLateInteractionEncoder with injectable fetch", async () => {
    const calls: string[] = [];
    const enc = createHttpLateInteractionEncoder({
      baseUrl: "https://colvision.internal.example",
      modelId: "evie-4.5b",
      embeddingDim: 8,
      activeDim: 4,
      apiKey: "test-token",
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(
          JSON.stringify({
            vectors: [
              [3, 4, 0, 0, 9, 9, 9, 9],
              [0, 0, 5, 12, 8, 8, 8, 8]
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const qMat = await enc.encodeQuery({ query: "operating margin" });
    const dMat = await enc.encodeDocument({ bytes: MINIMAL_PNG, mediaType: "image/png" });

    expect(calls).toEqual([
      "https://colvision.internal.example/v1/encode/query",
      "https://colvision.internal.example/v1/encode/document"
    ]);
    // Truncated to Prefix-MRL activeDim=4 and L2-normalized per row
    expect(qMat.rows).toBe(2);
    expect(qMat.dims).toBe(4);
    expect(qMat.data[0]).toBeCloseTo(0.6, 5);
    expect(qMat.data[1]).toBeCloseTo(0.8, 5);
    expect(dMat.dims).toBe(4);
    expect(computeMaxSim(qMat, dMat)).toBeCloseTo(2.0, 5);
  });
});
