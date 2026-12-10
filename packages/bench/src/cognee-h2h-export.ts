/**
 * HEAD-TO-HEAD lane, step 1: export the EXACT corpora and questions our harness scores, so a
 * competitor is measured on identical inputs.
 *
 * Why an export step exists at all: the only way a cross-system comparison can be honest is if the
 * competitor never sees a corpus we did not also see. Re-deriving LongMemEval's corpus in Python
 * would re-derive `process_item_flat_index` a second time, and any drift between the two derivations
 * would show up as a capability difference. So the corpus is built ONCE, by our adapters, and both
 * systems read the same file.
 *
 * The selection rule is a MIRROR of `runRetrieval`'s skip rules (abstention, empty evidence,
 * `retrievalExcludedReason`). Anything skipped here is skipped there, so the denominator this file
 * prints is the denominator the report prints.
 *
 * Output: one JSON file per question under `<out>/questions/`, plus `<out>/manifest.json`.
 */

import { hardenOmegaEntryPoint } from "@omega/core";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  buildLocomoDatasets,
  buildLongMemEvalDatasets,
  type MemoryEvalDataset,
  type MemoryEvalQuestion
} from "@omega/core/harness-os-memory-eval";

/**
 * A corpus item as the competitor receives it.
 *
 * `timestamp` was MISSING until 2026-07-30, and its absence was an unfairness in our favour that
 * this file caused. Our answerer renders every memory as `(<timestamp>) <text>` and sorts them
 * oldest-first (`memory-eval/answering.ts:68,78`); cognee's arms were driven from this export, so
 * they could not have been given the dates even by a script that wanted to. Temporal is 320 of the
 * 1527 LoCoMo questions and cognee scored 0.0077 on them. The field is optional because it is
 * optional upstream — LoCoMo carries `<session>_date_time`, LongMemEval carries per-session dates,
 * and a corpus with neither must still export.
 */
export interface ExportedCorpusItem {
  readonly id: string;
  readonly text: string;
  readonly sessionId: string;
  /** The benchmark's own raw timestamp string, verbatim. Absent when the source has none. */
  readonly timestamp?: string;
}

export interface ExportedQuestion {
  readonly benchmarkId: string;
  readonly questionId: string;
  readonly questionText: string;
  readonly questionType: string;
  readonly goldAnswer: string;
  readonly evidenceIds: readonly string[];
  /**
   * The question-level "today is" date, when the benchmark has one. LongMemEval's `question_date`
   * reaches our answerer as a `Today's date for this question is ...` line
   * (`memory-eval/answering.ts:71`); LoCoMo has none, so on LoCoMo NEITHER side gets that line and
   * the only temporal channel is `ExportedCorpusItem.timestamp`. Exported so that a competitor
   * driver can see whether the channel exists at all rather than having to assume it does not.
   */
  readonly referenceDate?: string;
  readonly corpus: readonly ExportedCorpusItem[];
}

/** Mirror of `runRetrieval`'s skip rules. Kept as one predicate so the two cannot drift silently. */
export function retrievalScorable(question: MemoryEvalQuestion): { ok: boolean; reason?: string } {
  if (question.abstention === true) {
    return { ok: false, reason: "abstention question has no retrievable evidence (upstream drops it too)" };
  }
  if (question.evidenceIds.length === 0) {
    return { ok: false, reason: "no usable evidence labels in source data" };
  }
  if (question.retrievalExcludedReason !== undefined) {
    return { ok: false, reason: question.retrievalExcludedReason };
  }
  return { ok: true };
}

export function exportableQuestions(
  datasets: readonly MemoryEvalDataset[]
): { readonly exported: readonly ExportedQuestion[]; readonly skipped: readonly { questionId: string; reason: string }[] } {
  const exported: ExportedQuestion[] = [];
  const skipped: { questionId: string; reason: string }[] = [];
  for (const dataset of datasets) {
    const corpus: readonly ExportedCorpusItem[] = dataset.corpus.map((item) => ({
      id: item.id,
      text: item.text,
      sessionId: item.sessionId,
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {})
    }));
    for (const question of dataset.questions) {
      const verdict = retrievalScorable(question);
      if (!verdict.ok) {
        skipped.push({ questionId: question.id, reason: verdict.reason as string });
        continue;
      }
      exported.push({
        benchmarkId: dataset.benchmarkId,
        questionId: question.id,
        questionText: question.text,
        questionType: question.questionType,
        goldAnswer: question.goldAnswer,
        evidenceIds: question.evidenceIds,
        ...(question.referenceDate !== undefined ? { referenceDate: question.referenceDate } : {}),
        corpus
      });
    }
  }
  return { exported, skipped };
}

/**
 * Deterministic sample WITHOUT replacement, keyed by question id.
 *
 * A competitor run that cannot afford the full set must still be scored on a set nobody chose after
 * seeing results. FNV-1a over the question id gives a fixed, publishable ordering that is
 * independent of the file order, the benchmark's own ordering, and of any arm's score.
 */
export function deterministicSample<T extends { readonly questionId: string }>(
  items: readonly T[],
  limit: number,
  salt: string
): readonly T[] {
  if (limit <= 0 || limit >= items.length) {
    return items;
  }
  const keyed = items.map((item) => {
    let hash = 2166136261 >>> 0;
    for (const ch of `${salt}:${item.questionId}`) {
      hash = (hash ^ ch.charCodeAt(0)) >>> 0;
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return { item, hash };
  });
  keyed.sort((a, b) => (a.hash === b.hash ? a.item.questionId.localeCompare(b.item.questionId) : a.hash - b.hash));
  return keyed.slice(0, limit).map((entry) => entry.item);
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const datasetRoot = flag(argv, "dataset-root") ?? path.join(process.env.HOME ?? "", "mem-datasets");
  const outDir = flag(argv, "out") ?? "./h2h-export";
  const benchmark = flag(argv, "benchmark") ?? "longmemeval";
  const limit = Number(flag(argv, "limit") ?? "0");
  const salt = flag(argv, "salt") ?? "cognee-h2h-v1";
  const split = flag(argv, "lme-split") ?? "s";

  let datasets: readonly MemoryEvalDataset[];
  if (benchmark === "longmemeval") {
    const file = path.join(datasetRoot, "longmemeval", "data", `longmemeval_${split}.json`);
    const raw = JSON.parse(await readFile(file, "utf8"));
    datasets = buildLongMemEvalDatasets(raw, { source: file, split, granularity: "turn" });
  } else if (benchmark === "locomo") {
    const file = path.join(datasetRoot, "locomo", "data", "locomo10.json");
    const raw = JSON.parse(await readFile(file, "utf8"));
    datasets = buildLocomoDatasets(raw, { source: file });
  } else {
    throw new Error(`unknown benchmark ${benchmark}`);
  }

  const { exported, skipped } = exportableQuestions(datasets);
  const selected = deterministicSample(exported, limit, salt);

  await mkdir(path.join(outDir, "questions"), { recursive: true });
  for (const question of selected) {
    const safe = question.questionId.replace(/[^A-Za-z0-9_.:-]/g, "_");
    await writeFile(path.join(outDir, "questions", `${safe}.json`), JSON.stringify(question), "utf8");
  }
  // The temporal channel, COUNTED in the artifact rather than described in prose. A driver that
  // reads this manifest can tell whether it is looking at a pre-2026-07-30 dateless export (both
  // counts 0) or a dated one, which is the difference between a fair completion arm and the
  // unfairness this program shipped for two days.
  const datedItems = selected.reduce(
    (acc, question) => acc + question.corpus.filter((item) => item.timestamp !== undefined).length,
    0
  );
  const totalItems = selected.reduce((acc, question) => acc + question.corpus.length, 0);
  const manifest = {
    benchmark,
    split: benchmark === "longmemeval" ? split : "all",
    temporalChannel: {
      itemsWithTimestamp: datedItems,
      itemsTotal: totalItems,
      questionsWithReferenceDate: selected.filter((question) => question.referenceDate !== undefined).length
    },
    scorableTotal: exported.length,
    skippedTotal: skipped.length,
    selected: selected.length,
    salt,
    selectionRule: limit > 0 && limit < exported.length ? `deterministic FNV-1a sample, salt=${salt}` : "full scorable set",
    questionIds: selected.map((q) => q.questionId),
    skipReasons: Object.entries(
      skipped.reduce<Record<string, number>>((acc, entry) => {
        acc[entry.reason] = (acc[entry.reason] ?? 0) + 1;
        return acc;
      }, {})
    ).map(([reason, count]) => ({ reason, count }))
  };
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  process.stdout.write(
    `${benchmark}: scorable=${exported.length} skipped=${skipped.length} selected=${selected.length}\n`
  );
  for (const entry of manifest.skipReasons) {
    process.stdout.write(`  skipped ${entry.count}: ${entry.reason}\n`);
  }
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "cognee-h2h-export" });
  void main();
}
