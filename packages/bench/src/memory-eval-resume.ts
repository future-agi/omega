/**
 * `omega-memory-eval-resume` — the SHARDED, RESUMABLE retrieval runner.
 *
 * ## The blocker it exists for
 *
 * The cognee head-to-head reached **343 of 1527** LoCoMo questions and did not reach LongMemEval at
 * scale at all. Its own write-up states the reason: 419 distinct haystacks, ~102k corpus items,
 * **~17 h and ~205k LLM calls** measured. A 17-hour single-process run that must complete or be
 * restarted from zero is not a run anybody finishes, and "the comparison ran on 2 of 10
 * conversations" is a comparison with an asterisk on it.
 *
 * This runner makes the long run survivable in three ways, none of which changes what is measured:
 *
 *  1. **SHARDS.** The dataset list is split deterministically, each shard is run and CHECKPOINTED to
 *     disk, and a restart skips every shard already on disk. A run killed at shard 17 of 20 resumes
 *     at 18.
 *  2. **A FINGERPRINT, checked on every checkpoint.** A checkpoint records the harness version, the
 *     full system-under-test label, the benchmark, split, cutoffs, shard geometry and the exact
 *     dataset ids in that shard. A checkpoint whose fingerprint does not match the run being resumed
 *     is REFUSED with a diff, never reused. Resuming a rebuilt binary onto yesterday's shards is how
 *     a single report silently becomes a blend of two builds, and it would be undetectable in the
 *     output — which is precisely the failure this program has caught before.
 *  3. **ONE report, correctly denominated.** Shard results are merged as RAW per-question results and
 *     assembled by the SAME `metricsFor` the whole-corpus runner uses, then handed to the same
 *     `buildReport` — so the sharded report inherits the structural guard that `byType` denominators
 *     must sum to `n`. Merging ratios instead of raw results would let a subgroup hide, which is the
 *     defect `buildReport` was made to throw on.
 *
 * ## Why shards are ROUND-ROBIN and not contiguous
 *
 * `longmemeval_s` is grouped by question type on disk: the first 30 questions of the oracle split are
 * all `temporal-reasoning` (measured, and the reason `limitDatasets` stratifies). A contiguous split
 * would make each shard a report about one question type, so a partial run — the normal state of a
 * long run — would be unreadable and misleading. Round-robin by dataset index gives every shard the
 * corpus's own type mix, so the merged report of shards 1..k is a fair sample at every k.
 *
 * ## What this does NOT do
 *
 * It makes no model call, and it changes no ranking, ingestion or scoring law. It is the same lane the
 * whole-corpus CLI runs, cut into pieces that can be finished separately. `memory-eval-resume.test.ts`
 * pins that: a 1-shard resumable run reproduces `runRetrievalLane`'s report metric for metric.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  buildReport,
  MEMORY_EVAL_HARNESS_VERSION,
  oracleRanker,
  runRetrieval,
  shuffleRanker,
  type BenchmarkReport,
  type BuildReportInput,
  type MemoryEvalDataset,
  type RetrievalQuestionResult
} from "@omega/core/harness-os-memory-eval";

import {
  metricsFor,
  rankerFor,
  systemUnderTest,
  upstreamCompatibleMetrics,
  type Lanes,
  type RetrievalLaneMeta,
  type RunOptions
} from "./memory-eval-run.js";

/** The seed `runRetrievalLane` uses for its chance arm. Restated so a shard cannot drift from it. */
export const CHANCE_SEED = 20260728;

/** One shard's finished work, exactly as it goes to disk. */
export interface ShardCheckpoint {
  readonly fingerprint: string;
  readonly shard: number;
  readonly shards: number;
  readonly datasetIds: readonly string[];
  readonly available: number;
  readonly lostWrites: number;
  readonly skipReasons: readonly { readonly reason: string; readonly count: number }[];
  readonly sut: readonly RetrievalQuestionResult[];
  readonly chance: readonly RetrievalQuestionResult[];
  readonly ceiling: readonly RetrievalQuestionResult[];
  readonly finishedAt: string;
}

/** A dataset's stable identity within a benchmark. `corpusScopeKey` is what the store scopes on. */
const datasetId = (dataset: MemoryEvalDataset): string => dataset.corpusScopeKey ?? dataset.split;

/**
 * ROUND-ROBIN assignment. See the module docs for why this is not a contiguous slice.
 *
 * Pure and index-based, so the same dataset list always produces the same shards in any process.
 */
export function shardDatasets(
  datasets: readonly MemoryEvalDataset[],
  shards: number,
  shard: number
): readonly MemoryEvalDataset[] {
  if (!Number.isInteger(shards) || shards < 1) {
    throw new Error(`--shards must be a positive integer, got ${String(shards)}`);
  }
  if (!Number.isInteger(shard) || shard < 0 || shard >= shards) {
    throw new Error(`shard index ${String(shard)} is outside 0..${shards - 1}`);
  }
  return datasets.filter((_, index) => index % shards === shard);
}

/**
 * The identity of one shard's work. Everything that could move a number is inside it.
 *
 * If any of these differ, the checkpoint on disk describes a DIFFERENT measurement and reusing it
 * would produce a report that is partly one build and partly another, with nothing in the output able
 * to say so.
 */
export function shardFingerprint(
  options: RunOptions,
  meta: Pick<RetrievalLaneMeta, "benchmarkId" | "split" | "sessionRollup">,
  shards: number,
  shard: number,
  datasets: readonly MemoryEvalDataset[]
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        harness: MEMORY_EVAL_HARNESS_VERSION,
        sut: systemUnderTest(options),
        benchmarkId: meta.benchmarkId,
        split: meta.split,
        sessionRollup: meta.sessionRollup,
        cutoffs: [...options.cutoffs],
        chanceSeed: CHANCE_SEED,
        shards,
        shard,
        datasetIds: datasets.map((dataset) => datasetId(dataset))
      })
    )
    .digest("hex");
}

const checkpointFile = (stateDir: string, meta: RetrievalLaneMeta, shards: number, shard: number): string =>
  path.join(stateDir, `${meta.benchmarkId}-${meta.split}-shard-${shard}-of-${shards}.json`);

/**
 * Run ONE shard and return its checkpoint. The per-dataset loop mirrors `runRetrievalLane`'s, and the
 * equivalence is pinned by a test rather than by comment — see the module docs.
 */
export async function runShard(
  datasets: readonly MemoryEvalDataset[],
  options: RunOptions,
  meta: RetrievalLaneMeta,
  shards: number,
  shard: number
): Promise<ShardCheckpoint> {
  const lanes: Lanes = { sut: [], chance: [], ceiling: [] };
  const skipReasons = new Map<string, number>();
  let available = 0;
  let lostWrites = 0;

  for (const dataset of datasets) {
    available += dataset.questions.length;
    const { ranker, ingest, release } = await rankerFor(dataset, options);
    lostWrites += ingest.lost.length;
    const runOpts = { cutoffs: options.cutoffs, sessionRollup: meta.sessionRollup };
    const sut = await runRetrieval(ranker, dataset, runOpts);
    await release();
    const chance = await runRetrieval(shuffleRanker(CHANCE_SEED), dataset, runOpts);
    const ceiling = await runRetrieval(oracleRanker(), dataset, runOpts);
    lanes.sut.push(...sut.results);
    lanes.chance.push(...chance.results);
    lanes.ceiling.push(...ceiling.results);
    for (const skip of sut.skipped) {
      skipReasons.set(skip.reason, (skipReasons.get(skip.reason) ?? 0) + 1);
    }
  }

  return {
    fingerprint: shardFingerprint(options, meta, shards, shard, datasets),
    shard,
    shards,
    datasetIds: datasets.map((dataset) => datasetId(dataset)),
    available,
    lostWrites,
    skipReasons: [...skipReasons.entries()].map(([reason, count]) => ({ reason, count })),
    sut: lanes.sut,
    chance: lanes.chance,
    ceiling: lanes.ceiling,
    finishedAt: new Date().toISOString()
  };
}

/**
 * Read a shard's checkpoint, REFUSING one that describes a different measurement.
 *
 * Returns `undefined` when there is nothing on disk. Throws when there is something on disk that does
 * not belong to this run — silence there would be the whole defect.
 */
export async function loadCheckpoint(
  file: string,
  expected: string
): Promise<ShardCheckpoint | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const parsed = JSON.parse(raw) as ShardCheckpoint;
  if (parsed.fingerprint !== expected) {
    throw new Error(
      `checkpoint ${file} was produced by a DIFFERENT measurement ` +
        `(fingerprint ${parsed.fingerprint.slice(0, 12)} on disk, ${expected.slice(0, 12)} for this run). ` +
        "Delete the state directory to re-run, or point --state somewhere else. Reusing it would " +
        "merge two builds into one report with nothing in the output able to say so."
    );
  }
  return parsed;
}

/** Merge finished shards into ONE report, through the same assembly the whole-corpus runner uses. */
export function mergeShards(
  checkpoints: readonly ShardCheckpoint[],
  options: RunOptions,
  meta: RetrievalLaneMeta,
  grader: BuildReportInput["grader"],
  startedAt: string
): BenchmarkReport {
  const ordered = [...checkpoints].sort((left, right) => left.shard - right.shard);
  const lanes: Lanes = { sut: [], chance: [], ceiling: [] };
  const skipReasons = new Map<string, number>();
  let available = 0;
  let lostWrites = 0;
  for (const checkpoint of ordered) {
    lanes.sut.push(...checkpoint.sut);
    lanes.chance.push(...checkpoint.chance);
    lanes.ceiling.push(...checkpoint.ceiling);
    available += checkpoint.available;
    lostWrites += checkpoint.lostWrites;
    for (const entry of checkpoint.skipReasons) {
      skipReasons.set(entry.reason, (skipReasons.get(entry.reason) ?? 0) + entry.count);
    }
  }
  const scored = lanes.sut.filter((entry) => entry.granularity === "turn").length;
  const primaryMetrics = metricsFor(lanes, options.cutoffs, "turn");
  const vacuous = skipReasons.get("no usable evidence labels in source data") ?? 0;
  const upstreamVariant = meta.officialGrader ? upstreamCompatibleMetrics(primaryMetrics, vacuous) : [];
  const notes = [
    ...meta.notes,
    `Run in ${ordered.length} of ${ordered[0]?.shards ?? ordered.length} shards through ` +
      "`memory-eval-resume.ts`. Shards are round-robin over the dataset list, checkpointed to disk, " +
      "and merged as RAW per-question results through the same `metricsFor` and `buildReport` the " +
      "whole-corpus runner uses — so this report carries the same denominators and the same " +
      "byType-sums-to-n guard, not a blend of ratios."
  ];
  if (ordered.length !== (ordered[0]?.shards ?? ordered.length)) {
    notes.push(
      `PARTIAL: ${ordered.length} of ${ordered[0]?.shards ?? "?"} shards are present. The denominator ` +
        "below is what was actually run and is not the full corpus."
    );
  }
  if (lostWrites > 0) {
    notes.push(`WARNING: ${lostWrites} corpus items were accepted by put() but were not readable back.`);
  }
  if (upstreamVariant.length > 0) {
    notes.push(
      `${vacuous} non-abstention questions produce ZERO evidence corpus ids under upstream's own ` +
        "construction. Upstream keeps them in the denominator and scores each recall_all = " +
        "float(all([])) = 1.0, vacuously true. Our primary number excludes them; the " +
        "[upstream-compatible] rows add them back at 1.0 so the figure can sit beside a published one."
    );
  }
  return buildReport({
    benchmarkId: meta.benchmarkId,
    split: meta.split,
    source: meta.source,
    granularity: "turn",
    systemUnderTest: systemUnderTest(options),
    grader,
    denominator: {
      scored,
      available,
      exclusions: [...skipReasons.entries()].map(([reason, count]) => ({ reason, count }))
    },
    metrics: [...primaryMetrics, ...upstreamVariant],
    startedAt,
    finishedAt: new Date().toISOString(),
    notes
  });
}

/**
 * Run every shard that is not already on disk, then merge. This is the whole loop.
 *
 * `onlyShard` runs exactly one shard and stops without merging, which is how the work is spread over
 * several machines or several sittings: each writes its own checkpoint into a shared state directory,
 * and any later invocation with no `onlyShard` merges whatever is complete.
 */
export async function runResumableLane(input: {
  readonly datasets: readonly MemoryEvalDataset[];
  readonly options: RunOptions;
  readonly meta: RetrievalLaneMeta;
  readonly grader: Parameters<typeof buildReport>[0]["grader"];
  readonly shards: number;
  readonly stateDir: string;
  readonly onlyShard?: number;
  readonly log?: (line: string) => void;
}): Promise<{ readonly report?: BenchmarkReport; readonly completed: number; readonly total: number }> {
  const { datasets, options, meta, shards, stateDir } = input;
  const startedAt = new Date().toISOString();
  const log = input.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  await mkdir(stateDir, { recursive: true });

  const wanted = input.onlyShard === undefined ? [...Array(shards).keys()] : [input.onlyShard];
  const done: ShardCheckpoint[] = [];
  for (const shard of wanted) {
    const slice = shardDatasets(datasets, shards, shard);
    const file = checkpointFile(stateDir, meta, shards, shard);
    const expected = shardFingerprint(options, meta, shards, shard, slice);
    const existing = await loadCheckpoint(file, expected);
    if (existing !== undefined) {
      log(`[resume] shard ${shard}/${shards}: RESUMED from ${path.basename(file)} (${existing.sut.length} questions)`);
      done.push(existing);
      continue;
    }
    const started = Date.now();
    const checkpoint = await runShard(slice, options, meta, shards, shard);
    await writeFile(file, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
    log(
      `[resume] shard ${shard}/${shards}: ran ${slice.length} datasets, ${checkpoint.sut.length} questions ` +
        `in ${((Date.now() - started) / 1000).toFixed(1)}s -> ${path.basename(file)}`
    );
    done.push(checkpoint);
  }

  if (input.onlyShard !== undefined) {
    return { completed: done.length, total: shards };
  }

  // Pick up shards finished by another invocation, so several machines can share a state directory.
  const present = new Map(done.map((checkpoint) => [checkpoint.shard, checkpoint]));
  for (let shard = 0; shard < shards; shard += 1) {
    if (present.has(shard)) {
      continue;
    }
    const slice = shardDatasets(datasets, shards, shard);
    const found = await loadCheckpoint(
      checkpointFile(stateDir, meta, shards, shard),
      shardFingerprint(options, meta, shards, shard, slice)
    );
    if (found !== undefined) {
      present.set(shard, found);
    }
  }
  const checkpoints = [...present.values()];
  return {
    report: mergeShards(checkpoints, options, meta, input.grader, startedAt),
    completed: checkpoints.length,
    total: shards
  };
}
