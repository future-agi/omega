/**
 * Recall Visual Hydration (`hydrateMultimodalRecall`).
 *
 * Given recalled memory results, a tenant-scoped {@link MediaVault}, and the calling model's
 * multimodal capability flag (`supportsMultimodalInput`), resolves authorized `keyframeRef` /
 * `artifactRef` blobs (strictly enforcing tenant isolation — cross-tenant refs fail closed with 403!),
 * builds grounded human-readable citations, and emits bounded model-ready content parts for
 * OpenAI/OpenRouter (`image_url`) and Gemini (`inline_data`).
 */

import type { MemorySourceModality, MemorySourceUnit } from "../ingest/connector-types.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { isVisualImageFormat } from "./magic-bytes.js";
import { formatMultimodalCitation } from "./pipeline.js";
import { readRecordSourceUnit, readRecordSourceUri } from "./retrieval.js";
import { normalizeMediaVaultTenant, type MediaVault, type MediaVaultTenant } from "./vault.js";

/** OpenAI / OpenRouter compatible multimodal message content part. */
export type OpenAiMultimodalContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

/** Google Gemini compatible multimodal message content part. */
export type GeminiMultimodalContentPart =
  | { readonly text: string }
  | { readonly inline_data: { readonly mime_type: string; readonly data: string } };

/** Options for {@link hydrateMultimodalRecall}. */
export interface HydrateMultimodalRecallOptions {
  readonly vault?: MediaVault;
  readonly tenant: MediaVaultTenant;
  /** Whether the downstream reasoning model accepts visual image inputs. */
  readonly supportsMultimodalInput: boolean;
  /** Maximum number of visual blobs hydrated into inline base64 content parts. Default: `4`. */
  readonly maxHydratedItems?: number;
  /** Maximum total raw bytes hydrated across all visual blobs in one turn. Default: `4 MiB`. */
  readonly maxHydratedBytes?: number;
  /**
   * When `false` (default), missing/evicted artifacts produce a warning and fall back to text
   * while cross-tenant (`MM_TENANT_FORBIDDEN` / 403) violations ALWAYS throw!
   */
  readonly failOnMissingArtifact?: boolean;
}

/** One hydrated recall item with grounded citation + optional resolved visual payload. */
export interface HydratedMultimodalItem {
  readonly recordId: string;
  readonly score: number;
  readonly content: string;
  readonly citation: string;
  readonly modality: MemorySourceModality;
  readonly sourceUnit?: MemorySourceUnit;
  readonly hydratedRef?: string;
  readonly hydratedMediaType?: string;
  readonly hydratedByteLength?: number;
  readonly dataUri?: string;
  readonly base64Data?: string;
}

/** Complete output of {@link hydrateMultimodalRecall}, ready to feed directly into an LLM turn. */
export interface HydratedMultimodalRecall {
  readonly items: readonly HydratedMultimodalItem[];
  readonly citations: readonly string[];
  readonly openAiParts: readonly OpenAiMultimodalContentPart[];
  readonly geminiParts: readonly GeminiMultimodalContentPart[];
  readonly hydratedVisualCount: number;
  readonly hydratedTotalBytes: number;
  readonly truncatedVisualCount: number;
  readonly warnings: readonly string[];
}

const DEFAULT_MAX_HYDRATED_ITEMS = 4;
const DEFAULT_MAX_HYDRATED_BYTES = 4 * 1024 * 1024;

function isRecordOnly(item: MemorySearchResult | MemoryRecord): item is MemoryRecord {
  return !("record" in item);
}

function modalityOf(unit: MemorySourceUnit | undefined): MemorySourceModality {
  if (unit?.modality !== undefined) return unit.modality;
  if (unit?.type === "image") return "image";
  if (unit?.type === "audio_segment") return "audio";
  if (unit?.type === "video_scene") return "video";
  if (unit?.type === "slide" || unit?.type === "page") return "document";
  return "text";
}

/**
 * Hydrate recalled memory records with grounded provenance citations and, when the caller model
 * supports multimodal visual input, bounded tenant-verified base64 image blocks (`image_url` +
 * `inline_data`). Cross-tenant artifact references ALWAYS fail closed with HTTP 403.
 */
export async function hydrateMultimodalRecall(
  results: readonly (MemorySearchResult | MemoryRecord)[],
  options: HydrateMultimodalRecallOptions
): Promise<HydratedMultimodalRecall> {
  // Validate caller tenant immediately.
  normalizeMediaVaultTenant(options.tenant);

  const maxItems = Math.max(0, Math.floor(options.maxHydratedItems ?? DEFAULT_MAX_HYDRATED_ITEMS));
  const maxBytes = Math.max(0, Math.floor(options.maxHydratedBytes ?? DEFAULT_MAX_HYDRATED_BYTES));

  const items: HydratedMultimodalItem[] = [];
  const citations: string[] = [];
  const openAiParts: OpenAiMultimodalContentPart[] = [];
  const geminiParts: GeminiMultimodalContentPart[] = [];
  const warnings: string[] = [];

  let hydratedVisualCount = 0;
  let hydratedTotalBytes = 0;
  let truncatedVisualCount = 0;
  const seenRefs = new Set<string>();

  for (const entry of results) {
    const record = isRecordOnly(entry) ? entry : entry.record;
    const score = isRecordOnly(entry) ? 1 : entry.score;
    const unit = readRecordSourceUnit(record);
    const sourceUri = readRecordSourceUri(record) ?? record.id;
    const citation = formatMultimodalCitation(sourceUri, unit);
    const modality = modalityOf(unit);
    citations.push(citation);

    const textBlock = `[Source: ${citation}]\n${record.content}`;
    openAiParts.push({ type: "text", text: textBlock });
    geminiParts.push({ text: textBlock });

    // Prefer scene keyframeRef for video scenes, otherwise artifactRef for images/media.
    const candidateRef = unit?.keyframeRef ?? unit?.artifactRef;

    let hydratedRef: string | undefined;
    let hydratedMediaType: string | undefined;
    let hydratedByteLength: number | undefined;
    let dataUri: string | undefined;
    let base64Data: string | undefined;

    if (options.supportsMultimodalInput && candidateRef !== undefined && options.vault !== undefined) {
      // ALWAYS verify tenant authorization even when over budget or duplicate so cross-tenant tampering never silently slips by!
      let readResult;
      try {
        readResult = await options.vault.get(candidateRef, options.tenant);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === "MM_TENANT_FORBIDDEN" || code === "MM_INVALID_TENANT" || code === "MM_INVALID_REFERENCE") {
          throw error;
        }
        if (options.failOnMissingArtifact === true) {
          throw error;
        }
        warnings.push(`Artifact "${candidateRef}" for ${citation} is unavailable (${(error as Error).message}); fell back to text.`);
      }

      if (readResult !== undefined) {
        const artifact = readResult.meta;
        if (isVisualImageFormat(artifact.format) && !seenRefs.has(candidateRef)) {
          if (hydratedVisualCount >= maxItems || hydratedTotalBytes + readResult.bytes.byteLength > maxBytes) {
            truncatedVisualCount += 1;
            warnings.push(
              `Skipped hydrating visual artifact "${candidateRef}" (${readResult.bytes.byteLength} bytes) due to hydration budget (${maxItems} items / ${maxBytes} bytes).`
            );
          } else {
            seenRefs.add(candidateRef);
            base64Data = Buffer.from(
              readResult.bytes.buffer,
              readResult.bytes.byteOffset,
              readResult.bytes.byteLength
            ).toString("base64");
            hydratedRef = candidateRef;
            hydratedMediaType = artifact.mediaType;
            hydratedByteLength = readResult.bytes.byteLength;
            dataUri = `data:${hydratedMediaType};base64,${base64Data}`;
            hydratedVisualCount += 1;
            hydratedTotalBytes += hydratedByteLength;

            openAiParts.push({
              type: "image_url",
              image_url: { url: dataUri }
            });
            geminiParts.push({
              inline_data: {
                mime_type: hydratedMediaType,
                data: base64Data
              }
            });
          }
        }
      }
    }

    items.push({
      recordId: record.id,
      score,
      content: record.content,
      citation,
      modality,
      ...(unit !== undefined ? { sourceUnit: unit } : {}),
      ...(hydratedRef !== undefined ? { hydratedRef } : {}),
      ...(hydratedMediaType !== undefined ? { hydratedMediaType } : {}),
      ...(hydratedByteLength !== undefined ? { hydratedByteLength } : {}),
      ...(dataUri !== undefined ? { dataUri } : {}),
      ...(base64Data !== undefined ? { base64Data } : {})
    });
  }

  return {
    items,
    citations,
    openAiParts,
    geminiParts,
    hydratedVisualCount,
    hydratedTotalBytes,
    truncatedVisualCount,
    warnings
  };
}
