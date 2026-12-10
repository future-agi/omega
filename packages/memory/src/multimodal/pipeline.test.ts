import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { buildBarMemPostingIndex } from "../barmem/posting-index.js";
import { DreamingEngine } from "../dreaming/engine.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import {
  createGeminiMultimodalAdapters,
  createGeminiMultimodalEmbedder,
  createOpenRouterMultimodalAdapters
} from "./gateway-adapters.js";
import { hydrateMultimodalRecall } from "./hydration.js";
import { formatMultimodalCitation, ingestMultimodalSource } from "./pipeline.js";
import {
  MultimodalVectorIndex,
  createDeterministicMultimodalEmbedder,
  searchMultimodalMemory
} from "./retrieval.js";
import {
  FfmpegVideoDecomposer,
  type MultimodalAudioTranscriber,
  type MultimodalVideoAnalyzer,
  type MultimodalVisionExtractor
} from "./transcoders.js";
import { InMemoryMediaVault, type MediaVaultTenant } from "./vault.js";

const execFileAsync = promisify(execFile);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function buildTextPdf(pages: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  const fontRef = 3 + pages.length * 2;
  objects.push("<</Type/Catalog/Pages 2 0 R>>");
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}/Resources<</Font<</F1 ${fontRef} 0 R>>>>>>`);
  pages.forEach((text, index) => {
    const contentRef = 4 + index * 2;
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${contentRef} 0 R>>`);
    const stream =
      text.length > 0
        ? `BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/g, "\\$1")}) Tj ET`
        : "q 100 0 0 100 0 0 cm /Im1 Do Q";
    objects.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => {
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return enc(pdf);
}

function buildMiniZip(files: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array; readonly method?: 0 | 8 }>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = enc(file.name);
    const method = file.method ?? 8;
    const compressed = method === 8 ? new Uint8Array(deflateRawSync(file.data)) : file.data;
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfv = new DataView(lfh.buffer);
    lfv.setUint32(0, 0x04034b50, true);
    lfv.setUint16(4, 20, true);
    lfv.setUint16(8, method, true);
    lfv.setUint32(18, compressed.length, true);
    lfv.setUint32(22, file.data.length, true);
    lfv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, file.data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    cdParts.push(cdh);
    offset += lfh.length + compressed.length;
  }
  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

const PNG_HEADER = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
  0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73
]);
const JPEG_HEADER = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WAV_HEADER = new Uint8Array([
  ...enc("RIFF"), 0x24, 0, 0, 0, ...enc("WAVE"), ...enc("fmt "), 16, 0, 0, 0, 1, 0, 1, 0
]);
const MP4_HEADER = new Uint8Array([
  0, 0, 0, 0x18, ...enc("ftypisom"), 0, 0, 2, 0, ...enc("isommp41")
]);

const tenant: MediaVaultTenant = { scope: "workspace", orgId: "org-f500", workspaceId: "ws-mm" };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("multimodal pipeline: images, scanned/hybrid PDFs, audio, video, Office + embedded media", () => {
  it("ingests images through the single governed write path with vault storage, secret screening, and visual hydration", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, graph: true });
    const vault = new InMemoryMediaVault();
    const visionExtractor: MultimodalVisionExtractor = {
      id: "test-vision",
      async extractImage() {
        return {
          extractedText: "Enterprise Plan: 499 USD/month. Zero-data-retention enabled.",
          tablesMarkdown: ["| Tier | Price |\n| --- | --- |\n| Enterprise | $499 |"],
          entities: ["Enterprise Plan", "Zero-data-retention"],
          visualDescription: "Pricing card showing Enterprise tier highlighted in emerald green.",
          layoutCaption: "Enterprise Pricing Card",
          ocrConfidence: 0.98
        };
      }
    };

    const receipt = await ingestMultimodalSource(
      { uri: "file:///pricing-card.png", filename: "pricing-card.png", bytes: PNG_HEADER },
      { id: "pricing-card", binding: tenant, actor: "user:priya" },
      { store, vault, visionExtractor }
    );

    expect(receipt.modality).toBe("image");
    expect(receipt.sourceFormat).toBe("png");
    expect(receipt.artifactRef).toMatch(/^mmv1:/);
    expect(receipt.recordIds.length).toBeGreaterThan(0);

    const hits = await searchMultimodalMemory(store, { text: "Enterprise Plan 499 USD" }, { tenant });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.citation).toBe("pricing-card.png [Enterprise Pricing Card]");

    // Visual hydration when model supports multimodal input
    const hydratedMm = await hydrateMultimodalRecall(hits, {
      vault,
      tenant,
      supportsMultimodalInput: true
    });
    expect(hydratedMm.hydratedVisualCount).toBe(1);
    expect(hydratedMm.openAiParts.some((p) => p.type === "image_url" && p.image_url.url.startsWith("data:image/png;base64,"))).toBe(true);
    expect(hydratedMm.geminiParts.some((p) => "inline_data" in p && p.inline_data.mime_type === "image/png")).toBe(true);

    // Graceful text-only fallback when model does NOT support multimodal input
    const hydratedTextOnly = await hydrateMultimodalRecall(hits, {
      vault,
      tenant,
      supportsMultimodalInput: false
    });
    expect(hydratedTextOnly.hydratedVisualCount).toBe(0);
    expect(hydratedTextOnly.openAiParts.every((p) => p.type === "text")).toBe(true);
    expect(hydratedTextOnly.citations).toEqual(["pricing-card.png [Enterprise Pricing Card]"]);

    // Cross-tenant hydration MUST fail closed with 403!
    await expect(
      hydrateMultimodalRecall(hits, {
        vault,
        tenant: { scope: "workspace", orgId: "org-evil", workspaceId: "ws-mm" },
        supportsMultimodalInput: true
      })
    ).rejects.toMatchObject({ code: "MM_TENANT_FORBIDDEN", httpStatus: 403 });

    // Secret screening STILL blocks secrets extracted from an image!
    const leakyVision: MultimodalVisionExtractor = {
      id: "leaky-vision",
      async extractImage() {
        return {
          extractedText: "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
          visualDescription: "Screenshot of credentials"
        };
      }
    };
    await expect(
      ingestMultimodalSource(
        { uri: "file:///creds.png", filename: "creds.png", bytes: PNG_HEADER },
        { id: "creds-shot", binding: tenant, actor: "user:priya" },
        { store, vault, visionExtractor: leakyVision }
      )
    ).rejects.toThrow();
  });

  it("keeps text PDFs fast & zero-LLM while automatically OCR-falling back on scanned and hybrid PDFs", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const vault = new InMemoryMediaVault();
    let ocrCalls = 0;

    const visionExtractor: MultimodalVisionExtractor = {
      id: "test-pdf-ocr",
      async extractImage() {
        ocrCalls += 1;
        return { extractedText: "fallback", visualDescription: "fallback" };
      },
      async extractPdfPages(input) {
        ocrCalls += 1;
        const targets = input.missingPages && input.missingPages.length > 0 ? input.missingPages : [1, 2];
        return targets.map((pageNumber) => ({
          pageNumber,
          extractedText: `Scanned page ${pageNumber} invoice total 94200 USD payable to Helix Corp.`,
          visualDescription: `Scanned invoice table on page ${pageNumber}`,
          entities: ["Helix Corp"]
        }));
      }
    };

    // 1. Pure text PDF -> zero LLM calls!
    const textPdf = buildTextPdf(["Master Services Agreement section one for Atlas Robotics annual fee 55000 USD."]);
    const textReceipt = await ingestMultimodalSource(
      { uri: "file:///msa.pdf", filename: "msa.pdf", bytes: textPdf },
      { id: "msa-text", binding: tenant, actor: "user:legal" },
      { store, vault, visionExtractor }
    );
    expect(textReceipt.ocrFallbackUsed).toBe(false);
    expect(ocrCalls).toBe(0);

    // 2. Pure scanned (image-only) PDF -> automatic OCR fallback!
    const scannedPdf = buildTextPdf(["", ""]);
    const scannedReceipt = await ingestMultimodalSource(
      { uri: "file:///scanned-invoice.pdf", filename: "scanned-invoice.pdf", bytes: scannedPdf },
      { id: "scanned-inv", binding: tenant, actor: "user:finance" },
      { store, vault, visionExtractor }
    );
    expect(scannedReceipt.ocrFallbackUsed).toBe(true);
    expect(ocrCalls).toBe(1);
    expect(scannedReceipt.segmentCount).toBe(2);

    // 3. Hybrid PDF (page 1 native text, page 2 image-only scan) -> merges native page 1 + OCR page 2!
    const hybridPdf = buildTextPdf(["Executive summary native text for Helios Battery Q4 review.", ""]);
    const hybridReceipt = await ingestMultimodalSource(
      { uri: "file:///hybrid.pdf", filename: "hybrid.pdf", bytes: hybridPdf },
      { id: "hybrid-doc", binding: tenant, actor: "user:finance" },
      { store, vault, visionExtractor }
    );
    expect(hybridReceipt.ocrFallbackUsed).toBe(true);
    expect(ocrCalls).toBe(2);
    expect(hybridReceipt.segmentCount).toBe(2);
    const hybridHits = await searchMultimodalMemory(store, { text: "Helix Corp 94200" }, { tenant });
    expect(hybridHits.length).toBeGreaterThan(0);
  });

  it("ingests timestamped, speaker-diarized audio and dual-track video with keyframe hydration", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const vault = new InMemoryMediaVault();

    const audioTranscriber: MultimodalAudioTranscriber = {
      id: "test-asr",
      async transcribeAudio() {
        return {
          language: "en",
          durationMs: 120_000,
          segments: [
            {
              startMs: 72_000,
              endMs: 108_000,
              speaker: "Priya",
              text: "We approved moving the European cluster to Frankfurt before October 15."
            }
          ]
        };
      }
    };

    const audioReceipt = await ingestMultimodalSource(
      { uri: "file:///q4-call.wav", filename: "q4-call.wav", bytes: WAV_HEADER },
      { id: "q4-call", binding: tenant, actor: "user:ops" },
      { store, vault, audioTranscriber }
    );
    expect(audioReceipt.modality).toBe("audio");
    const audioHits = await searchMultimodalMemory(store, { text: "Frankfurt cluster Priya" }, { tenant, modalities: ["audio"] });
    expect(audioHits).toHaveLength(1);
    expect(audioHits[0]?.citation).toBe("q4-call.wav [01:12-01:48, Speaker: Priya]");
    expect(audioHits[0]?.sourceUnit).toMatchObject({
      type: "audio_segment",
      startMs: 72_000,
      endMs: 108_000,
      speaker: "Priya"
    });

    const videoAnalyzer: MultimodalVideoAnalyzer = {
      id: "test-video",
      async analyzeVideo() {
        return {
          durationMs: 180_000,
          scenes: [
            {
              startMs: 135_000,
              endMs: 150_000,
              speaker: "Arjun",
              transcript: "Notice the p99 latency drops from 140ms to 19ms after caching.",
              visualSummary: "Grafana latency dashboard showing green drop to 19ms.",
              keyframeBytes: JPEG_HEADER,
              keyframeMediaType: "image/jpeg"
            }
          ]
        };
      }
    };

    const videoReceipt = await ingestMultimodalSource(
      { uri: "file:///demo.mp4", filename: "demo.mp4", bytes: MP4_HEADER },
      { id: "demo-video", binding: tenant, actor: "user:ops" },
      { store, vault, videoAnalyzer }
    );
    expect(videoReceipt.modality).toBe("video");
    expect(videoReceipt.keyframeRefs).toHaveLength(1);

    const videoHits = await searchMultimodalMemory(store, { text: "p99 latency 19ms Grafana" }, { tenant, modalities: ["video"] });
    expect(videoHits).toHaveLength(1);
    expect(videoHits[0]?.citation).toBe("demo.mp4 [02:15-02:30, Speaker: Arjun keyframe]");

    // Hydrating video recall automatically resolves the scene's JPEG keyframe!
    const hydrated = await hydrateMultimodalRecall(videoHits, { vault, tenant, supportsMultimodalInput: true });
    expect(hydrated.hydratedVisualCount).toBe(1);
    expect(hydrated.items[0]?.hydratedMediaType).toBe("image/jpeg");
    expect(hydrated.items[0]?.hydratedRef).toBe(videoReceipt.keyframeRefs[0]);
  });

  it("extracts real keyframes + audio track from a synthetic MP4 via FfmpegVideoDecomposer when ffmpeg is installed", async () => {
    const decomposer = new FfmpegVideoDecomposer();
    if (!(await decomposer.isAvailable())) {
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), "omega-ffmpeg-smoke-"));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, "sample.mp4");
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=5",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "mpeg4", "-c:a", "aac", "-shortest", mp4Path
    ]);
    const mp4Bytes = new Uint8Array(readFileSync(mp4Path));
    const decomposed = await decomposer.decompose({
      bytes: mp4Bytes,
      mediaType: "video/mp4",
      keyframeIntervalMs: 1000,
      maxKeyframes: 4
    });
    expect(decomposed.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(decomposed.keyframes[0]?.bytes[0]).toBe(0xff);
    expect(decomposed.keyframes[0]?.bytes[1]).toBe(0xd8);
    expect(decomposed.audioWavBytes).toBeDefined();
    expect(Buffer.from(decomposed.audioWavBytes!.subarray(0, 4)).toString("ascii")).toBe("RIFF");
  });

  it("delivers cross-modal dual-index retrieval lift when lexical overlap is zero", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const vault = new InMemoryMediaVault();
    const vectorIndex = new MultimodalVectorIndex();
    const embedder = createDeterministicMultimodalEmbedder({
      conceptClusters: [
        ["crimson", "red", "hazard", "warning", "alert", "triangle"],
        ["billing", "invoice", "revenue", "spreadsheet"]
      ]
    });

    const visionExtractor: MultimodalVisionExtractor = {
      id: "concept-vision",
      async extractImage(input) {
        if (input.filename === "panel.png") {
          return {
            extractedText: "Panel Status 04",
            visualDescription: "Crimson hazard geometric indicator on breaker board."
          };
        }
        return {
          extractedText: "Billing Revenue Q3",
          visualDescription: "Quarterly spreadsheet overview."
        };
      }
    };

    await ingestMultimodalSource(
      { uri: "file:///panel.png", filename: "panel.png", bytes: PNG_HEADER },
      { id: "panel", binding: tenant, actor: "user:eng" },
      { store, vault, visionExtractor, multimodalEmbedder: embedder, vectorIndex }
    );
    await ingestMultimodalSource(
      { uri: "file:///finance.jpg", filename: "finance.jpg", bytes: JPEG_HEADER },
      { id: "finance", binding: tenant, actor: "user:eng" },
      { store, vault, visionExtractor, multimodalEmbedder: embedder, vectorIndex }
    );

    // Query uses "red warning alert triangle" -> ZERO literal token overlap with "Panel Status 04 / Crimson hazard"!
    const lexicalOnly = await store.search({ text: "red warning alert triangle", scopes: ["workspace"], orgId: tenant.orgId, workspaceId: tenant.workspaceId });
    expect(lexicalOnly).toHaveLength(0);

    // Dual-index multimodal search surfaces panel.png at rank #1 via cross-modal concept cosine!
    const dualHits = await searchMultimodalMemory(
      store,
      { text: "red warning alert triangle" },
      { tenant, embedder, vectorIndex }
    );
    expect(dualHits.length).toBeGreaterThan(0);
    expect(dualHits[0]?.citation).toContain("panel.png");
    expect(dualHits[0]?.multimodalCosine).toBeGreaterThan(0.5);
  });

  it("handles conflict/supersession (v2 image & v2 pptx supersede v1), Dreaming consolidation, and BAR-Mem indexing", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, graph: true });
    const vault = new InMemoryMediaVault();

    // Upload architecture-v1.png then architecture-v2.png superseding v1
    const v1Vision: MultimodalVisionExtractor = {
      id: "v1-vision",
      async extractImage() {
        return { extractedText: "Primary database engine is MySQL 8.0.", visualDescription: "Architecture v1 diagram" };
      }
    };
    const v2Vision: MultimodalVisionExtractor = {
      id: "v2-vision",
      async extractImage() {
        return { extractedText: "Primary database engine is PostgreSQL 16.", visualDescription: "Architecture v2 diagram" };
      }
    };

    const r1 = await ingestMultimodalSource(
      { uri: "file:///architecture-v1.png", filename: "architecture-v1.png", bytes: PNG_HEADER },
      { id: "arch-v1", binding: tenant, actor: "user:arch", kind: "episodic" },
      { store, vault, visionExtractor: v1Vision }
    );
    const r2 = await ingestMultimodalSource(
      { uri: "file:///architecture-v2.jpg", filename: "architecture-v2.jpg", bytes: JPEG_HEADER },
      { id: "arch-v2", binding: tenant, actor: "user:arch", kind: "episodic", supersedesDocumentId: "arch-v1" },
      { store, vault, visionExtractor: v2Vision }
    );
    expect(r2.supersededRecordIds).toEqual(r1.recordIds);

    // Recall MUST return only v2 (PostgreSQL 16) and suppress stale v1 (MySQL 8.0)!
    const archHits = await searchMultimodalMemory(store, { text: "Primary database engine" }, { tenant });
    expect(archHits.map((h) => h.record.content).join(" ")).toContain("PostgreSQL 16");
    expect(archHits.map((h) => h.record.content).join(" ")).not.toContain("MySQL 8.0");

    // Upload pricing-v1.pptx then pricing-v2.pptx superseding v1
    const makeDeck = (price: string) =>
      buildMiniZip([
        {
          name: "ppt/slides/slide1.xml",
          data: enc(`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Enterprise license price is ${price} USD per seat.</a:t></a:r></a:p></p:sld>`)
        }
      ]);
    await ingestMultimodalSource(
      { uri: "file:///pricing-v1.pptx", filename: "pricing-v1.pptx", bytes: makeDeck("350") },
      { id: "pricing-v1", binding: tenant, actor: "user:sales", kind: "episodic" },
      { store, vault }
    );
    await ingestMultimodalSource(
      { uri: "file:///pricing-v2.pptx", filename: "pricing-v2.pptx", bytes: makeDeck("520") },
      { id: "pricing-v2", binding: tenant, actor: "user:sales", kind: "episodic", supersedesDocumentId: "pricing-v1" },
      { store, vault }
    );
    const priceHits = await searchMultimodalMemory(store, { text: "Enterprise license price per seat" }, { tenant });
    expect(priceHits.map((h) => h.record.content).join(" ")).toContain("520 USD");
    expect(priceHits.map((h) => h.record.content).join(" ")).not.toContain("350 USD");

    // BAR-Mem posting index indexes all admitted multimodal records cleanly
    const allRecords = await store.list("workspace");
    const postingIndex = buildBarMemPostingIndex(allRecords);
    expect(postingIndex.recordsById.size).toBe(allRecords.length);

    // Dreaming 4-phase sleep consolidation runs cleanly over multimodal memories with reversible receipt!
    const engine = new DreamingEngine({ store });
    const dreamReceipt = await engine.runDreamCycle({
      scope: "workspace",
      trigger: "manual",
      now: () => "2026-12-04T00:00:00.000Z"
    });
    expect(dreamReceipt.status).toBe("applied");
    expect(dreamReceipt.reversible).toBe(true);
  });

  it("indexes embedded PNG charts inside .docx/.pptx archives when indexEmbeddedOfficeMedia is enabled", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const vault = new InMemoryMediaVault();
    const pptxWithChart = buildMiniZip([
      {
        name: "ppt/slides/slide1.xml",
        data: enc('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Q4 Revenue Slide</a:t></a:r></a:p></p:sld>')
      },
      { name: "ppt/media/revenue-chart.png", data: PNG_HEADER, method: 0 }
    ]);

    const receipt = await ingestMultimodalSource(
      { uri: "file:///q4-board.pptx", filename: "q4-board.pptx", bytes: pptxWithChart },
      { id: "q4-board", binding: tenant, actor: "user:cfo" },
      {
        store,
        vault,
        indexEmbeddedOfficeMedia: true,
        visionExtractor: {
          id: "chart-vision",
          async extractImage() {
            return {
              extractedText: "ARR reached 42.5M USD in Q4",
              visualDescription: "Bar chart showing ARR climbing from 28M to 42.5M USD."
            };
          }
        }
      }
    );

    expect(receipt.embeddedArtifactRefs).toHaveLength(1);
    const hits = await searchMultimodalMemory(store, { text: "ARR 42.5M USD" }, { tenant });
    expect(hits).toHaveLength(1);
    const hydrated = await hydrateMultimodalRecall(hits, { vault, tenant, supportsMultimodalInput: true });
    expect(hydrated.hydratedVisualCount).toBe(1);
    expect(hydrated.items[0]?.hydratedRef).toBe(receipt.embeddedArtifactRefs[0]);
  });

  it("wires Gemini, OpenRouter, Whisper, and Gemini Multimodal Embedding HTTP adapters cleanly", async () => {
    const seenUrls: string[] = [];
    const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      seenUrls.push(url);
      if (url.includes(":embedContent")) {
        return new Response(JSON.stringify({ embedding: { values: [0.6, 0.8, 0.0] } }), { status: 200 });
      }
      if (url.includes(":generateContent")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        extractedText: "Gemini OCR text",
                        visualDescription: "Gemini visual desc",
                        segments: [{ startMs: 0, endMs: 4000, speaker: "S1", text: "Hello from Gemini" }],
                        scenes: [{ startMs: 0, endMs: 5000, visualSummary: "Slide 1", transcript: "Welcome" }]
                      })
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.includes("/audio/transcriptions")) {
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(
          JSON.stringify({ language: "en", duration: 6, segments: [{ start: 1, end: 5, text: "Whisper transcript" }] }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ extractedText: "OpenRouter OCR", visualDescription: "Card UI" }) } }]
        }),
        { status: 200 }
      );
    };

    const gemini = createGeminiMultimodalAdapters({ apiKey: "test-key-not-secret", fetch: mockFetch });
    const imgRes = await gemini.visionExtractor.extractImage({ bytes: PNG_HEADER, mediaType: "image/png" });
    expect(imgRes.extractedText).toBe("Gemini OCR text");
    const audRes = await gemini.audioTranscriber.transcribeAudio({ bytes: WAV_HEADER, mediaType: "audio/wav" });
    expect(audRes.segments[0]?.text).toBe("Hello from Gemini");
    const vidRes = await gemini.videoAnalyzer.analyzeVideo({ bytes: MP4_HEADER, mediaType: "video/mp4" });
    expect(vidRes.scenes[0]?.visualSummary).toBe("Slide 1");

    const openrouter = createOpenRouterMultimodalAdapters({
      apiKey: "test-key-not-secret",
      whisperEndpoint: "https://api.example.com/v1/audio/transcriptions",
      fetch: mockFetch
    });
    const orImg = await openrouter.visionExtractor.extractImage({ bytes: PNG_HEADER, mediaType: "image/png" });
    expect(orImg.extractedText).toBe("OpenRouter OCR");
    const whisperRes = await openrouter.audioTranscriber.transcribeAudio({ bytes: WAV_HEADER, mediaType: "audio/wav" });
    expect(whisperRes.segments[0]?.text).toBe("Whisper transcript");

    const mmEmbedder = createGeminiMultimodalEmbedder({ apiKey: "test-key-not-secret", fetch: mockFetch });
    const vec = await mmEmbedder.embedMultimodal({ text: "pricing card", bytes: PNG_HEADER, mediaType: "image/png", kind: "document" });
    expect(vec).toEqual([0.6, 0.8, 0]);
    expect(seenUrls.length).toBe(6);

    // Citation formatter sanity
    expect(formatMultimodalCitation("file:///deck.pptx", { type: "slide", ordinal: 4, label: "Slide 4: Pricing" })).toBe(
      "deck.pptx [Slide 4: Pricing]"
    );
  });
});
