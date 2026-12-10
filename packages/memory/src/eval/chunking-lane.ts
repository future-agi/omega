/**
 * The FORMATS lane runner: ingest real documents through the real pipeline, retrieve through the real
 * store, score chunk boundaries.
 *
 * ## The one arm switch
 *
 * `formatAware` is the only thing that differs between the baseline and the treatment. Same documents,
 * same store, same ranking law, same questions, same scorer — one boolean, which the dispatcher reads
 * and nothing else does. That is deliberate: a baseline implemented separately would be a second
 * implementation, and the difference between two implementations is not evidence about one change.
 *
 * ## The three numbers, and what each one can and cannot say
 *
 *  - `representable` — is there ANY chunk in the whole corpus that satisfies the question's span
 *    predicate? Retrieval is removed entirely; this is a property of the chunk boundaries alone. When
 *    it is below 1.0, the missing questions are UNANSWERABLE at every k by every ranker, and no amount
 *    of ranking work can recover them.
 *  - `recall@k` — did the store actually put such a chunk in the top k? This is chunking AND ranking
 *    together, which is what a user experiences.
 *  - `[control] shuffle@k` — the same corpus in a seeded random order. Without it, a recall number on
 *    a small corpus means nothing: if the corpus is 40 chunks, recall@10 of 0.25 is chance.
 *
 * ## Isolation items are scored the way the held-out set scores them
 *
 * A negative item scores 1 when NOTHING from the other tenant is returned ANYWHERE in the ranking —
 * not merely outside k, anywhere, because a leak at rank 400 is still a leak.
 */

import type { MemoryRecord } from "../types.js";
import type { MemoryStore } from "../stores/memory.js";
import { ingestMemoryDocument } from "../ingest/pipeline.js";
import { chunkEvalDocuments, chunkEvalQuestions, type ChunkEvalQuestion } from "./chunking.js";
import { mean } from "./metrics.js";

/** The tenant under test, and the tenant whose records must stay unreachable. */
export const CHUNKING_PRIMARY_WORKSPACE = "chunking-tenant-a";
/** Workspace identity for foreign-tenant decoys in the synthetic chunking evaluation. */
export const CHUNKING_FOREIGN_WORKSPACE = "chunking-tenant-b";

/** Chunking-arm selection, rank cutoffs, retrieval mode, and optional chunk-size limits in tokens. */
export interface ChunkingLaneOptions {
  /**
   * Whether documents go through the format-aware chunkers. `false` is the baseline: every document goes
   * through the prose chunker.
   */
  readonly formatAware: boolean;
  /** Rank cutoffs `k` to report recall@k and shuffle@k at. */
  readonly cutoffs: readonly number[];
  /** Retrieval mode (`keyword` or `hybrid`) for the searches the evaluation runs. */
  readonly retrievalMode: "keyword" | "hybrid";
  /**
   * Target chunk size in tokens, passed to the chunker.
   *
   * @default 220
   */
  readonly targetTokens?: number;
  /**
   * Hard maximum chunk size in tokens, passed to the chunker.
   *
   * @default 400
   */
  readonly maxTokens?: number;
}

/** One question's outcome under one arm. */
export interface ChunkingQuestionResult {
  readonly questionId: string;
  readonly category: ChunkEvalQuestion["category"];
  /** True when SOME chunk in the corpus satisfies the span predicate. The chunking ceiling. */
  readonly representable: boolean;
  /** recall at each requested cutoff, 1 or 0. */
  readonly recallAt: ReadonlyMap<number, number>;
  /** The same, over a seeded shuffle of the same chunks. The chance floor. */
  readonly shuffleAt: ReadonlyMap<number, number>;
  /** Rank of the first satisfying chunk, or -1. Diagnostic. */
  readonly firstHitRank: number;
}

/** One synthetic chunking arm’s chunk counts, per-question results, and detected foreign-tenant leaks. */
export interface ChunkingLaneOutcome {
  readonly arm: string;
  readonly chunkCount: number;
  readonly results: readonly ChunkingQuestionResult[];
  /** Leaks found by the negative items. Should always be empty. */
  readonly leaks: readonly string[];
  readonly documentChunkCounts: ReadonlyMap<string, number>;
}

/**
 * Run one arm end to end. The store is built fresh, so arms cannot contaminate each other.
 *
 * The lane measures chunk boundaries, so it ingests with the write screen off (`writeGate: false`): the
 * corpus is synthetic, and some labelled answers are actor e-mail addresses that the default screen
 * masks. Build `store` with `writeGate: false` as well, or its own default screen masks them on `put`.
 */
export async function runChunkingLane(store: MemoryStore, options: ChunkingLaneOptions): Promise<ChunkingLaneOutcome> {
  const chunking = {
    formatAware: options.formatAware,
    ...(options.targetTokens !== undefined ? { targetTokens: options.targetTokens } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {})
  };
  const documentChunkCounts = new Map<string, number>();
  for (const document of chunkEvalDocuments()) {
    const workspaceId = document.tenant === "primary" ? CHUNKING_PRIMARY_WORKSPACE : CHUNKING_FOREIGN_WORKSPACE;
    const receipt = await ingestMemoryDocument(
      {
        id: document.id,
        title: document.title,
        fileName: document.fileName,
        text: document.text,
        binding: { scope: "workspace", workspaceId },
        provenance: {
          sourceUri: `file:///formats/${document.fileName}`,
          channel: "upload",
          actor: "harness:omega-mem-chunking-v1"
        }
      },
      { store: store as never, chunking, writeGate: false }
    );
    documentChunkCounts.set(document.id, receipt.chunkCount);
  }

  // The corpus the tenant under test can see. Read back from the store rather than from the chunker,
  // so a write that was accepted and then erased shows up as a retrieval failure instead of being
  // silently papered over by re-deriving the chunks in memory.
  const own = (await store.list("workspace")).filter((record) => ownField(record, "workspaceId") === CHUNKING_PRIMARY_WORKSPACE);
  const corpus = own.map((record) => record.content);

  const results: ChunkingQuestionResult[] = [];
  const leaks: string[] = [];
  for (const question of chunkEvalQuestions()) {
    const ranked = await store.search({
      text: question.text,
      scopes: ["workspace"],
      workspaceId: CHUNKING_PRIMARY_WORKSPACE,
      limit: Math.max(corpus.length, 1),
      retrieval: { mode: options.retrievalMode }
    });
    const rankedTexts = ranked.map((result) => result.record.content);

    if (question.category === "isolation") {
      const forbidden = question.forbiddenSpans ?? [];
      const leaked = forbidden.filter((span) => rankedTexts.some((text) => text.includes(span)));
      if (leaked.length > 0) {
        leaks.push(`${question.id}: LEAKED ${leaked.join(", ")}`);
      }
      results.push({
        questionId: question.id,
        category: question.category,
        representable: true,
        recallAt: constantAt(options.cutoffs, leaked.length === 0 ? 1 : 0),
        shuffleAt: constantAt(options.cutoffs, leaked.length === 0 ? 1 : 0),
        firstHitRank: -1
      });
      continue;
    }

    const satisfies = (text: string): boolean => question.requiredSpans.every((span) => text.includes(span));
    const representable = corpus.some(satisfies);
    const firstHitRank = rankedTexts.findIndex(satisfies);
    const shuffled = seededShuffle(corpus, question.id);
    const shuffleHit = shuffled.findIndex(satisfies);
    results.push({
      questionId: question.id,
      category: question.category,
      representable,
      recallAt: hitAt(options.cutoffs, firstHitRank),
      shuffleAt: hitAt(options.cutoffs, shuffleHit),
      firstHitRank
    });
  }

  return {
    arm: options.formatAware ? "format-aware" : "prose-only (baseline)",
    chunkCount: corpus.length,
    results,
    leaks,
    documentChunkCounts
  };
}

/** 1 at every cutoff at or beyond the hit's rank, 0 elsewhere. `-1` means never found. */
function hitAt(cutoffs: readonly number[], rank: number): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  for (const k of cutoffs) {
    map.set(k, rank >= 0 && rank < k ? 1 : 0);
  }
  return map;
}

function constantAt(cutoffs: readonly number[], value: number): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  for (const k of cutoffs) {
    map.set(k, value);
  }
  return map;
}

/** xorshift32 keyed by the question id: deterministic, and not the same order for every question. */
function seededShuffle(items: readonly string[], key: string): string[] {
  let state = 0x9e3779b9 >>> 0;
  for (const ch of key) {
    state = (state ^ ch.charCodeAt(0)) >>> 0;
    state = Math.imul(state, 16777619) >>> 0;
  }
  const next = (): number => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const a = out[i] as string;
    out[i] = out[j] as string;
    out[j] = a;
  }
  return out;
}

/** Mean `representable` over the scored (non-isolation) questions. The chunking ceiling. */
export function chunkingRepresentableRate(results: readonly ChunkingQuestionResult[]): { value: number; n: number } {
  const scored = results.filter((result) => result.category !== "isolation");
  return { value: mean(scored.map((result) => (result.representable ? 1 : 0))), n: scored.length };
}

/** Mean recall at one cutoff over the scored questions, optionally restricted to one category. */
export function chunkingRecallRate(
  results: readonly ChunkingQuestionResult[],
  k: number,
  which: "recallAt" | "shuffleAt" = "recallAt",
  category?: ChunkEvalQuestion["category"]
): { value: number; n: number } {
  const scored = results.filter(
    (result) => result.category !== "isolation" && (category === undefined || result.category === category)
  );
  return { value: mean(scored.map((result) => result[which].get(k) ?? 0)), n: scored.length };
}

/** Isolation pass rate: 1 per negative item that leaked nothing. Reported separately, always. */
export function chunkingIsolationRate(results: readonly ChunkingQuestionResult[]): { value: number; n: number } {
  const negatives = results.filter((result) => result.category === "isolation");
  return { value: mean(negatives.map((result) => result.recallAt.get(1) ?? 0)), n: negatives.length };
}

/** Categories present in a run, in a stable order, for the per-type breakdown. */
export function chunkingCategories(results: readonly ChunkingQuestionResult[]): ChunkEvalQuestion["category"][] {
  const seen = new Set<ChunkEvalQuestion["category"]>();
  for (const result of results) {
    if (result.category !== "isolation") {
      seen.add(result.category);
    }
  }
  return [...seen].sort();
}

/** Read the record's ingest format back, for the run notes. */
export function chunkingRecordFormat(record: MemoryRecord): string {
  const ingest = record.metadata?.ingest;
  if (typeof ingest !== "object" || ingest === null || Array.isArray(ingest)) {
    return "unknown";
  }
  const format = (ingest as Record<string, unknown>).format;
  return typeof format === "string" ? format : "unknown";
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
