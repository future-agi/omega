import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { MemoryEvalDataset } from "@omega/core/harness-os-memory-eval";

import {
  loadCheckpoint,
  mergeShards,
  runResumableLane,
  runShard,
  shardDatasets,
  shardFingerprint
} from "./memory-eval-resume.js";
import { retrievalGrader, runRetrievalLane, type RetrievalLaneMeta, type RunOptions } from "./memory-eval-run.js";

/**
 * THE SHARDED RUNNER — and the one property that makes it usable: it must be the SAME MEASUREMENT.
 *
 * A resumable runner that is 1% different from the whole-corpus runner is worse than no resumable
 * runner, because its numbers will be published next to the other's and nothing in either report can
 * say they were produced differently. So the load-bearing test here is the EQUIVALENCE test: a
 * 1-shard resumable run reproduces `runRetrievalLane`'s report metric for metric, denominator for
 * denominator, and a 3-shard run reproduces it too.
 */

const OPTIONS: RunOptions = {
  datasetRoot: "",
  cutoffs: [1, 5, 10],
  graph: true,
  retrievalMode: "hybrid",
  lexical: false,
  judgeRuns: 1,
  contextK: 10,
  concurrency: 2,
  runId: "resume-test"
};

const META: RetrievalLaneMeta = {
  benchmarkId: "test",
  split: "v1",
  source: "test",
  notes: [],
  officialGrader: false,
  sessionRollup: false
};

function dataset(id: string, questionCount: number, questionType = "t"): MemoryEvalDataset {
  return {
    benchmarkId: "test",
    split: id,
    source: "test",
    granularity: "turn",
    corpus: Array.from({ length: 6 }, (_, index) => ({
      id: `${id}-c${index}`,
      text: `record ${index} about topic ${id} widget${index}`,
      sessionId: `${id}-s1`
    })),
    questions: Array.from({ length: questionCount }, (_, index) => ({
      id: `${id}-q${index}`,
      text: `widget${index % 6} topic ${id}`,
      goldAnswer: "x",
      questionType,
      evidenceIds: [`${id}-c${index % 6}`]
    })),
    corpusScopeKey: id
  };
}

const comparable = (metrics: readonly { name: string; value: number; n: number }[]): string[] =>
  metrics.map((metric) => `${metric.name}=${metric.value.toFixed(6)}/n=${metric.n}`).sort();

const scratch = async (): Promise<string> => mkdtemp(path.join(tmpdir(), "omega-resume-"));

describe("shardDatasets — round-robin, not contiguous", () => {
  it("gives every shard the corpus's own dataset mix", () => {
    const datasets = [dataset("a", 2), dataset("b", 2), dataset("c", 2), dataset("d", 2), dataset("e", 2)];
    expect(shardDatasets(datasets, 2, 0).map((entry) => entry.split)).toEqual(["a", "c", "e"]);
    expect(shardDatasets(datasets, 2, 1).map((entry) => entry.split)).toEqual(["b", "d"]);
    // A contiguous split would make shard 0 = [a,b,c]. `longmemeval_s` is grouped by question type on
    // disk, so contiguous shards would each be a report about one question type.
  });

  it("every dataset lands in exactly one shard, and none is lost or doubled", () => {
    const datasets = Array.from({ length: 17 }, (_, index) => dataset(`d${index}`, 1));
    const seen = new Set<string>();
    let total = 0;
    for (let shard = 0; shard < 5; shard += 1) {
      for (const entry of shardDatasets(datasets, 5, shard)) {
        expect(seen.has(entry.split)).toBe(false);
        seen.add(entry.split);
        total += 1;
      }
    }
    expect(total).toBe(17);
  });

  it("refuses a shard index outside the geometry rather than returning an empty slice", () => {
    expect(() => shardDatasets([dataset("a", 1)], 2, 2)).toThrow(/outside 0\.\.1/);
    expect(() => shardDatasets([dataset("a", 1)], 0, 0)).toThrow(/positive integer/);
  });
});

describe("the fingerprint — what makes a checkpoint refusable", () => {
  it("changes when the ARM changes, so yesterday's shards cannot be merged into today's report", () => {
    const datasets = [dataset("a", 2)];
    const base = shardFingerprint(OPTIONS, META, 1, 0, datasets);
    expect(shardFingerprint({ ...OPTIONS, graph: false }, META, 1, 0, datasets)).not.toBe(base);
    expect(shardFingerprint({ ...OPTIONS, lexical: true }, META, 1, 0, datasets)).not.toBe(base);
    expect(shardFingerprint({ ...OPTIONS, cutoffs: [1, 5] }, META, 1, 0, datasets)).not.toBe(base);
    expect(shardFingerprint(OPTIONS, META, 2, 0, datasets)).not.toBe(base);
    expect(shardFingerprint(OPTIONS, META, 1, 0, [dataset("b", 2)])).not.toBe(base);
    // Same everything: the same fingerprint, which is what lets a resumed run reuse the work.
    expect(shardFingerprint(OPTIONS, META, 1, 0, [dataset("a", 2)])).toBe(base);
  });

  it("REFUSES a checkpoint from a different measurement instead of silently blending two builds", async () => {
    const dir = await scratch();
    const file = path.join(dir, "cp.json");
    const checkpoint = await runShard([dataset("a", 3)], OPTIONS, META, 1, 0);
    await writeFile(file, JSON.stringify(checkpoint), "utf8");
    await expect(loadCheckpoint(file, "not-the-same-fingerprint")).rejects.toThrow(
      /produced by a DIFFERENT measurement/
    );
    // The matching fingerprint is accepted, so the refusal is a discrimination and not a blanket no.
    const ok = await loadCheckpoint(file, checkpoint.fingerprint);
    expect(ok?.sut).toHaveLength(3);
  });

  it("returns undefined when nothing is on disk, which is a first run and not an error", async () => {
    const dir = await scratch();
    expect(await loadCheckpoint(path.join(dir, "absent.json"), "x")).toBeUndefined();
  });
});

describe("EQUIVALENCE — the sharded lane is the same measurement as the whole-corpus lane", () => {
  const datasets = [dataset("a", 6), dataset("b", 6), dataset("c", 6), dataset("d", 6), dataset("e", 6)];

  it("1 shard reproduces runRetrievalLane metric for metric and denominator for denominator", async () => {
    const whole = await runRetrievalLane(datasets, OPTIONS, META);
    const sharded = await runResumableLane({
      datasets,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 1,
      stateDir: await scratch(),
      log: () => undefined
    });
    expect(sharded.report).toBeDefined();
    expect(comparable(sharded.report?.metrics ?? [])).toEqual(comparable(whole.report.metrics));
    expect(sharded.report?.denominator.scored).toBe(whole.report.denominator.scored);
    expect(sharded.report?.denominator.available).toBe(whole.report.denominator.available);
    expect(sharded.report?.systemUnderTest).toBe(whole.report.systemUnderTest);
    expect(sharded.report?.grader.name).toBe(whole.report.grader.name);
  });

  it("3 shards reproduce it too, so the geometry cannot move a number", async () => {
    const whole = await runRetrievalLane(datasets, OPTIONS, META);
    const sharded = await runResumableLane({
      datasets,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 3,
      stateDir: await scratch(),
      log: () => undefined
    });
    expect(comparable(sharded.report?.metrics ?? [])).toEqual(comparable(whole.report.metrics));
    expect(sharded.report?.denominator.scored).toBe(whole.report.denominator.scored);
  });

  it("carries the byType breakdown, so a sharded report cannot hide a subgroup", async () => {
    const mixed = [dataset("a", 4, "alpha"), dataset("b", 4, "beta"), dataset("c", 4, "alpha")];
    const sharded = await runResumableLane({
      datasets: mixed,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 2,
      stateDir: await scratch(),
      log: () => undefined
    });
    const recall = sharded.report?.metrics.find((metric) => metric.name === "recall_all@10");
    expect(recall?.byType).toBeDefined();
    // `buildReport` THROWS when a breakdown does not sum to its headline. Reaching this line at all is
    // the proof that merging raw per-question results keeps the denominators intact.
    const sum = (recall?.byType ?? []).reduce((total, entry) => total + entry.n, 0);
    expect(sum).toBe(recall?.n);
  });
});

describe("RESUMPTION — a run killed at shard k restarts at k, not at zero", () => {
  const datasets = [dataset("a", 4), dataset("b", 4), dataset("c", 4), dataset("d", 4)];

  it("re-runs nothing that is already checkpointed, and merges to the same report", async () => {
    const stateDir = await scratch();
    // First sitting: shard 0 only, exactly as one machine or one interrupted session would leave it.
    const partial = await runResumableLane({
      datasets,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 2,
      stateDir,
      onlyShard: 0,
      log: () => undefined
    });
    expect(partial.report).toBeUndefined();
    expect(partial.completed).toBe(1);

    const lines: string[] = [];
    const finished = await runResumableLane({
      datasets,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 2,
      stateDir,
      log: (line) => lines.push(line)
    });
    expect(lines.filter((line) => line.includes("RESUMED"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("ran "))).toHaveLength(1);

    const whole = await runRetrievalLane(datasets, OPTIONS, META);
    expect(comparable(finished.report?.metrics ?? [])).toEqual(comparable(whole.report.metrics));
  });

  it("labels a PARTIAL merge as partial, so an unfinished run cannot read as a full one", async () => {
    const stateDir = await scratch();
    await runResumableLane({
      datasets,
      options: OPTIONS,
      meta: META,
      grader: retrievalGrader(META.officialGrader),
      shards: 4,
      stateDir,
      onlyShard: 0,
      log: () => undefined
    });
    const checkpoint = await readFile(
      path.join(stateDir, "test-v1-shard-0-of-4.json"),
      "utf8"
    );
    const parsed = JSON.parse(checkpoint) as { readonly sut: readonly unknown[] };
    const merged = mergeShards(
      [JSON.parse(checkpoint)],
      OPTIONS,
      META,
      retrievalGrader(META.officialGrader),
      new Date().toISOString()
    );
    expect(parsed.sut.length).toBeGreaterThan(0);
    expect(merged.notes.some((note) => note.startsWith("PARTIAL:"))).toBe(true);
    expect(merged.denominator.scored).toBe(parsed.sut.length);
  });
});
