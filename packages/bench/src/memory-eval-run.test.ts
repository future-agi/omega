import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_MEMORY_RETRIEVAL_STRATEGY, InMemoryMemoryStore } from "@omega/core";
import { LOCOMO_OFFICIAL_GRADER, type MemoryEvalDataset } from "@omega/core/harness-os-memory-eval";

import {
  limitDatasets,
  rankerFor,
  runRetrievalLane,
  systemUnderTest,
  upstreamCompatibleMetrics,
  type RunOptions
} from "./memory-eval-run.js";
import { readCodexCredential } from "./memory-eval-codex-model.js";
import { JUDGE_DISCRIMINATION_CASES } from "./memory-eval-probe-cases.js";
import { snapshotActualResults } from "./memory-dev-loop.js";

describe("DEV actual-context regression", () => {
  it("does not promote an unreturned corpus tail into answer evidence", async () => {
    const ds = dataset("short", 1);
    const { store, release } = await rankerFor(ds, { ...OPTIONS, embedder: "off" });
    try {
      const records = await store.list("workspace");
      const actual = records.slice(0, 3).map((record) => ({ record, score: 1 }));
      const snapshot = snapshotActualResults(actual, records);
      expect(snapshot.records).toHaveLength(3);
      expect(snapshot.sourceIds).toEqual(ds.corpus.slice(0, 3).map((item) => item.id));
      expect(snapshot.sourceIds).not.toContain(ds.corpus[3]?.id);
    } finally {
      await release();
    }
  });
});

const OPTIONS: RunOptions = {
  datasetRoot: "",
  cutoffs: [1, 5, 10],
  graph: true,
  retrievalMode: "hybrid",
  judgeRuns: 1,
  contextK: 10,
  concurrency: 2,
  runId: "test"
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

describe("limitDatasets strides instead of truncating", () => {
  it("spreads the sample across every dataset rather than taking a prefix of the first", () => {
    const datasets = [dataset("a", 10), dataset("b", 10), dataset("c", 10)];
    const limited = limitDatasets(datasets, 6);
    expect(limited).toHaveLength(3);
    expect(limited.map((entry) => entry.questions.length)).toEqual([2, 2, 2]);
    // A prefix implementation would have returned 6 questions from "a" and nothing else — which is
    // a report about conversation "a", not about the benchmark.
    // Datasets keep their identity; each contributes the same depth of questions.
    expect(limited.flatMap((entry) => entry.questions.map((q) => q.id))).toEqual([
      "a-q0",
      "a-q1",
      "b-q0",
      "b-q1",
      "c-q0",
      "c-q1"
    ]);
  });

  it("drains short datasets without stalling and returns everything when the limit is large", () => {
    const limited = limitDatasets([dataset("a", 1), dataset("b", 4)], 100);
    expect(limited.map((entry) => entry.questions.length)).toEqual([1, 4]);
  });

  it("is the identity when no limit is given", () => {
    const datasets = [dataset("a", 3)];
    expect(limitDatasets(datasets, undefined)).toBe(datasets);
  });

  it("stratifies by question type, which a plain dataset round-robin does not", () => {
    /**
     * LongMemEval gives every question its own dataset AND the source file is grouped by question
     * type, so a dataset round-robin degenerates to file order and the entire sample lands in one
     * type. MEASURED: the first 30 questions of longmemeval_oracle.json are all
     * `temporal-reasoning`. This shape reproduces that: 20 single-question datasets, the first 10
     * of one type and the next 10 of another.
     */
    const datasets = [
      ...Array.from({ length: 10 }, (_, i) => dataset(`temporal${i}`, 1, "temporal-reasoning")),
      ...Array.from({ length: 10 }, (_, i) => dataset(`multi${i}`, 1, "multi-session"))
    ];
    const limited = limitDatasets(datasets, 6);
    const types = limited.flatMap((entry) => entry.questions.map((q) => q.questionType));
    expect(types.filter((t) => t === "temporal-reasoning")).toHaveLength(3);
    expect(types.filter((t) => t === "multi-session")).toHaveLength(3);
  });

  it("spreads across BOTH axes at once — neither type nor dataset balance collapses the other", () => {
    /**
     * The LoCoMo shape: several multi-question datasets, each holding a mix of types. A
     * type-stratified walk that forgets datasets drains conversation one; a dataset round-robin that
     * forgets types lands the whole sample in the commonest category. This asserts both.
     */
    const mixed = ["a", "b", "c"].map((id) => ({
      ...dataset(id, 4, "single-hop"),
      questions: [
        ...dataset(id, 2, "single-hop").questions.map((q) => ({ ...q, id: `${q.id}-sh` })),
        ...dataset(id, 2, "multi-hop").questions.map((q) => ({ ...q, id: `${q.id}-mh` }))
      ]
    }));
    const limited = limitDatasets(mixed, 6);
    // Every dataset contributes, and both types are present in equal measure.
    expect(limited).toHaveLength(3);
    expect(limited.map((entry) => entry.questions.length)).toEqual([2, 2, 2]);
    const types = limited.flatMap((entry) => entry.questions.map((q) => q.questionType));
    expect(types.filter((t) => t === "single-hop")).toHaveLength(3);
    expect(types.filter((t) => t === "multi-hop")).toHaveLength(3);
  });
});

describe("the retrieval lane produces a reconciled, provenance-carrying report", () => {
  it("forwards only the no-pad head to answering without changing OFF arm labels or metrics", async () => {
    const ds = dataset("sparse", 1);
    const select = vi.fn(async () => ({ text: "[m2]" }));
    const search = InMemoryMemoryStore.prototype.search;
    const spy = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(function (this: InMemoryMemoryStore, query) {
      return search.call(this, query, { selector: { select } });
    });
    const opts = { ...OPTIONS, embedder: "off", answerTimeSelection: true, contextK: 4 };
    const run = (options: RunOptions) => runRetrievalLane([ds], options, {
      benchmarkId: "test", split: "unit", source: "unit", notes: [], officialGrader: false, sessionRollup: false
    });
    try {
      const control = await run(opts);
      const baseline = control.rankings.get(ds.questions[0]!.id)!;
      expect(baseline).toHaveLength(6);
      const getter = vi.fn(() => true);
      const accessor = Object.defineProperty({ ...opts }, "selectionNoPad", { enumerable: true, get: getter });
      expect((await run(accessor)).rankings).toEqual(control.rankings);
      expect(systemUnderTest(accessor)).toBe(systemUnderTest(opts));
      expect(getter).not.toHaveBeenCalled();
      const own = Object.defineProperty({ ...opts }, "selectionNoPad", { value: true });
      const on = await run(own);
      expect(select).toHaveBeenCalledTimes(3);
      expect(on.rankings.get(ds.questions[0]!.id)).toEqual(baseline.slice(0, 2));
      expect(on.report.metrics).toEqual(control.report.metrics);
      expect(systemUnderTest(own)).toContain("selectionNoPad=on");
    } finally { spy.mockRestore(); }
  });

  it("reports the control and ceiling arms alongside the system under test", async () => {
    const outcome = await runRetrievalLane([dataset("a", 6)], OPTIONS, {
      benchmarkId: "test",
      split: "unit",
      source: "unit",
      notes: [],
      officialGrader: false,
      sessionRollup: false
    });
    const names = outcome.report.metrics.map((metric) => metric.name);
    expect(names).toContain("recall_all@10");
    expect(names).toContain("[control] seeded-shuffle recall_all@10");
    expect(names).toContain("[ceiling] oracle recall_all@10");
    expect(outcome.report.denominator.scored).toBe(6);
    expect(outcome.report.denominator.available).toBe(6);
    expect(outcome.report.grader.kind).toBe("labelled-substitute");
    // A ranking must be captured for each scored question so the answering lane can reuse it.
    expect(outcome.rankings.size).toBe(6);
  });

  it("does NOT claim official-port for the LongMemEval retrieval metrics, and says why on the row", async () => {
    // Hand-computed expectations do not establish parity with the upstream scorer.
    const outcome = await runRetrievalLane([dataset("a", 3)], OPTIONS, {
      benchmarkId: "longmemeval",
      split: "unit",
      source: "unit",
      notes: [],
      officialGrader: true,
      sessionRollup: false
    });
    expect(outcome.report.grader.kind).toBe("labelled-substitute");
    expect(outcome.report.grader.source).toContain("eval_utils.py");
    // The reason a reader needs travels ON the report, not only in a doc.
    expect(outcome.report.grader.deviations?.join(" ")).toMatch(/not pinned to its output/);
  });

  it("labels the LoCoMo token-F1 scorer as a substitute and reports its evidence", () => {
    expect(LOCOMO_OFFICIAL_GRADER.kind).toBe("labelled-substitute");
    expect(LOCOMO_OFFICIAL_GRADER.deviations?.join(" ")).toContain("not upstream scorer outputs");
    expect(LOCOMO_OFFICIAL_GRADER.sourceVersion).toBeDefined();
  });

  it("ingests through the real store and finds every record readable back", async () => {
    const { ingest } = await rankerFor(dataset("a", 1), OPTIONS);
    expect(ingest.lost).toEqual([]);
    expect(ingest.written).toBe(6);
  });

  it("names the system under test including the retrieval mode and graph state", () => {
    expect(systemUnderTest(OPTIONS)).toContain("mode=hybrid");
    expect(systemUnderTest({ ...OPTIONS, graph: false })).toContain("graph=off");
  });

  it("says which LAW ran, including when the caller named none", () => {
    /**
     * T2 (2026-07-28). An omitted `--strategy` used to mean "no law ran", so a label that said nothing
     * about strategy was accurate. It now means "the store's own default ran" — a SELECTED law — and a
     * report that printed nothing would put an unlabelled auto-selected arm beside arms that name
     * theirs. Every arm in a comparison has to be identifiable from its own label or the comparison is
     * an invitation to misread it, which is how the pre-program numbers became hard to line up.
     *
     * The default is READ FROM THE CONSTANT, so this asserts the label tracks the code rather than a
     * spelling of it: if the shipped default changed, the label changes with it and this test still
     * holds. What it pins is that the label is never SILENT.
     */
    const label = systemUnderTest(OPTIONS);
    expect(label).toContain(`strategy=default(${DEFAULT_MEMORY_RETRIEVAL_STRATEGY})`);
    expect(systemUnderTest({ ...OPTIONS, strategy: "auto" })).toContain("strategy=auto");
    // The pre-strategy arm must be nameable, or every number recorded before the flip becomes
    // unreproducible at HEAD and a before/after stops being possible.
    expect(systemUnderTest({ ...OPTIONS, strategy: "off" })).toContain("strategy=off");
  });

  it("runs the DEFAULT arm as a shipping caller would — no `strategy` on the query at all", async () => {
    /**
     * The defect T2 exists to close, one level up from the store: a harness that sent
     * `strategy: "auto"` whenever the flag was omitted would report the product's headline numbers
     * while measuring a query NO shipping caller builds. The two would then be free to drift apart
     * without either one changing, and the harness would be the last place anyone looked.
     *
     * So this asserts the QUERY, not the score. The default arm must send `retrieval` with no
     * `strategy` KEY — not `strategy: undefined`, which is a different object and a different claim —
     * and let the store apply its own default. `--strategy off` must send the field, because that is
     * the arm whose whole purpose is to pin the pre-strategy law explicitly.
     */
    const observe = async (options: RunOptions): Promise<Record<string, unknown> | undefined> => {
      const ds = dataset("a", 1);
      const { store, ranker } = await rankerFor(ds, options);
      let seen: { readonly retrieval?: Record<string, unknown> } | undefined;
      const original = store.search.bind(store);
      (store as unknown as { search: unknown }).search = async (query: { readonly retrieval?: Record<string, unknown> }) => {
        seen = query;
        return original(query as never);
      };
      await ranker.rank(ds.questions[0] as never, ds);
      return seen?.retrieval;
    };

    const byDefault = await observe(OPTIONS);
    expect(byDefault).toEqual({ mode: "hybrid" });
    expect(Object.keys(byDefault ?? {})).not.toContain("strategy");

    expect(await observe({ ...OPTIONS, strategy: "off" })).toEqual({ mode: "hybrid", strategy: "off" });
    expect(await observe({ ...OPTIONS, strategy: "relational" })).toEqual({ mode: "hybrid", strategy: "relational" });
  });
});

describe("the upstream-compatible variant reproduces upstream's vacuous-true accounting", () => {
  /**
   * Upstream's `recall_all = float(all([]))` is 1.0 when a question has no evidence documents, and
   * `print_retrieval_metrics.py` keeps those questions in the denominator. MEASURED on
   * longmemeval_s: 51 of the 470 non-abstention questions are in that state. This test pins the
   * arithmetic that lets our (stricter) number be placed beside a published one.
   */
  it("adds the vacuous questions back at 1.0 and widens the denominator", () => {
    const out = upstreamCompatibleMetrics(
      [
        { name: "recall_all@10", value: 0.5012, n: 419 },
        { name: "recall_any@10", value: 0.7303, n: 419 },
        { name: "[control] seeded-shuffle recall_all@10", value: 0.0048, n: 419 }
      ],
      51
    );
    // Only recall_all has a vacuous-true variant; recall_any and nDCG stay 0 for those questions
    // upstream, so restating them would not change anything and is not done.
    expect(out).toHaveLength(1);
    expect(out[0]?.n).toBe(470);
    expect(out[0]?.value).toBeCloseTo((0.5012 * 419 + 51) / 470, 10);
    expect(out[0]?.value).toBeGreaterThan(0.5012);
    expect(out[0]?.name).toContain("upstream-compatible");
  });

  it("emits nothing when no question was vacuous", () => {
    expect(upstreamCompatibleMetrics([{ name: "recall_all@10", value: 0.5, n: 10 }], 0)).toEqual([]);
  });
});

describe("the discrimination probe cases are adversarial by construction", () => {
  /**
   * The probe only proves something if the near miss is LEXICALLY CLOSER to the gold answer than the
   * correct paraphrase is. Otherwise a bag-of-words grader could pass it and the probe would prove
   * nothing about reasoning. This test measures that property on every case rather than trusting it.
   */
  const overlap = (a: string, b: string): number => {
    const tokens = (value: string): Set<string> =>
      new Set(value.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t.length > 2));
    const left = tokens(a);
    const right = tokens(b);
    let shared = 0;
    for (const token of left) {
      if (right.has(token)) {
        shared += 1;
      }
    }
    return left.size === 0 ? 0 : shared / left.size;
  };

  it("has at least ten cases", () => {
    expect(JUDGE_DISCRIMINATION_CASES.length).toBeGreaterThanOrEqual(10);
  });

  it("gives the WRONG answer more lexical overlap with the gold than the right answer, on average", () => {
    let nearMissTotal = 0;
    let correctTotal = 0;
    for (const entry of JUDGE_DISCRIMINATION_CASES) {
      nearMissTotal += overlap(entry.goldAnswer, entry.nearMissAnswer);
      correctTotal += overlap(entry.goldAnswer, entry.correctAnswer);
    }
    const n = JUDGE_DISCRIMINATION_CASES.length;
    expect(nearMissTotal / n).toBeGreaterThan(correctTotal / n);
  });

  it("has unique ids and a question type the official judge prompt table knows", () => {
    const ids = new Set(JUDGE_DISCRIMINATION_CASES.map((entry) => entry.id));
    expect(ids.size).toBe(JUDGE_DISCRIMINATION_CASES.length);
    const known = new Set([
      "single-session-user",
      "single-session-assistant",
      "multi-session",
      "temporal-reasoning",
      "knowledge-update",
      "single-session-preference"
    ]);
    for (const entry of JUDGE_DISCRIMINATION_CASES) {
      expect(known.has(entry.questionType)).toBe(true);
    }
  });
});

describe("the codex credential reader fails loudly rather than degrading", () => {
  it("refuses a missing file with an actionable message", async () => {
    await expect(readCodexCredential(path.join(tmpdir(), "definitely-not-there-auth.json"))).rejects.toThrow(
      /No Codex credentials/
    );
  });

  it("refuses an auth.json that is not a ChatGPT-subscription credential", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memeval-auth-"));
    const file = path.join(dir, "auth.json");
    await writeFile(file, JSON.stringify({ auth_mode: "apiKey", tokens: {} }), "utf8");
    await expect(readCodexCredential(file)).rejects.toThrow(/not a usable ChatGPT-subscription credential/);
  });
});
