import { describe, expect, it } from "vitest";
import type { Retriever, RetrieverDocument } from "./bm25-retriever.js";

// Each test loads the module itself, so a missing module fails every test by name.
const load = () => import("./retriever-evaluation.js");

const doc = (id: string | undefined): RetrieverDocument => ({ ...(id === undefined ? {} : { id }), pageContent: `text of ${id ?? "none"}`, metadata: {} });

/** A retriever that answers from a script keyed by query, and records each call. */
function fake(script: Record<string, readonly (string | undefined)[]>) {
  const calls: string[] = [];
  const retriever: Retriever = {
    invoke: async (query: string) => {
      calls.push(query);
      const ids = script[query];
      if (ids === undefined) throw new Error("secret retriever message");
      return ids.map(doc);
    }
  };
  return { retriever, calls };
}

async function failure(work: Promise<unknown> | (() => unknown)): Promise<{ code: unknown; index: unknown; text: string }> {
  const { RetrieverEvaluationError } = await load();
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    expect(error).toBeInstanceOf(RetrieverEvaluationError);
    const typed = error as InstanceType<typeof RetrieverEvaluationError>;
    return { code: typed.code, index: typed.index, text: `${String(error)} ${JSON.stringify(error)}` };
  }
  throw new Error("expected a failure");
}

const near = (value: number | undefined, expected: number) => expect(value).toBeCloseTo(expected, 4);

describe("computeRetrieverMetrics", () => {
  it("scores hit rate, MRR, precision, recall and nDCG for one ranked list", async () => {
    const { computeRetrieverMetrics, RETRIEVER_METRIC_NAMES } = await load();
    expect(RETRIEVER_METRIC_NAMES).toEqual(["hit_rate", "mrr", "precision", "recall", "ndcg"]);
    const scores = computeRetrieverMetrics(["a", "b", "c", "d"], ["c", "x"], { k: 4 });
    expect(scores.hit_rate).toBe(1);
    near(scores.mrr, 1 / 3);
    expect(scores.precision).toBe(0.25);
    expect(scores.recall).toBe(0.5);
    near(scores.ndcg, 0.3066);
  });

  it("truncates the retrieved list to k before scoring", async () => {
    const { computeRetrieverMetrics } = await load();
    const scores = computeRetrieverMetrics(["a", "b", "c", "d"], ["c"], { k: 2 });
    expect(scores).toEqual({ hit_rate: 0, mrr: 0, precision: 0, recall: 0, ndcg: 0 });
    const wide = computeRetrieverMetrics(["a", "b", "c", "d"], ["c"], { k: 3 });
    expect(wide.hit_rate).toBe(1);
    near(wide.precision, 1 / 3);
  });

  it("counts a repeated retrieved id once", async () => {
    const { computeRetrieverMetrics } = await load();
    const scores = computeRetrieverMetrics(["a", "a", "a", "b"], ["b"], { k: 2 });
    expect(scores.mrr).toBe(0.5);
    expect(scores.precision).toBe(0.5);
    expect(scores.recall).toBe(1);
  });

  it("nDCG is 1 when every expected id is ranked first", async () => {
    const { computeRetrieverMetrics } = await load();
    const scores = computeRetrieverMetrics(["x", "y", "a", "b"], ["y", "x"], { k: 4 });
    expect(scores.ndcg).toBeCloseTo(1, 10);
    expect(scores.recall).toBe(1);
    expect(scores.mrr).toBe(1);
  });

  it("an empty retrieval scores zero on every metric", async () => {
    const { computeRetrieverMetrics } = await load();
    expect(computeRetrieverMetrics([], ["a"])).toEqual({ hit_rate: 0, mrr: 0, precision: 0, recall: 0, ndcg: 0 });
  });

  it("computes only the metrics named in metrics", async () => {
    const { computeRetrieverMetrics, createRetrieverEvaluator } = await load();
    expect(computeRetrieverMetrics(["a"], ["a"], { metrics: ["mrr", "recall"] })).toEqual({ mrr: 1, recall: 1 });
    const { retriever } = fake({ q: ["a"] });
    const row = await createRetrieverEvaluator({ retriever, metrics: ["hit_rate"] }).evaluate("q", ["a"]);
    expect(row.scores).toEqual({ hit_rate: 1 });
  });
});

describe("createRetrieverEvaluator", () => {
  it("evaluateRetriever averages each metric over the queries and keeps per-query rows", async () => {
    const { evaluateRetriever } = await load();
    const { retriever, calls } = fake({ q1: ["a", "b"], q2: ["x", "y"] });
    const report = await evaluateRetriever({
      retriever, k: 2,
      queries: [{ query: "q1", expectedIds: ["a"], id: "first" }, { query: "q2", expectedIds: ["y"] }]
    });
    expect(calls).toEqual(["q1", "q2"]);
    expect(report.queries).toBe(2);
    expect(report.k).toBe(2);
    expect(report.rows.map((row) => row.index)).toEqual([0, 1]);
    expect(report.rows[0]).toMatchObject({ id: "first", retrievedIds: ["a", "b"], missingIds: 0, scores: { hit_rate: 1, mrr: 1 } });
    expect(report.rows[1]!.id).toBeUndefined();
    expect(report.metrics).toEqual({ hit_rate: 1, mrr: 0.75, precision: 0.5, recall: 1, ndcg: expect.any(Number) });
    near(report.metrics.ndcg, (1 + 1 / Math.log2(3)) / 2);
  });

  it("a document without an id fails with missing_id when requireIds is true and scores a miss when false", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever } = fake({ q: ["a", undefined, "b"] });
    const strict = await failure(createRetrieverEvaluator({ retriever }).evaluate("q", ["b"]));
    expect(strict.code).toBe("missing_id");
    expect(strict.index).toBe(0);
    const loose = await createRetrieverEvaluator({ retriever, requireIds: false, k: 3 }).evaluate("q", ["b"]);
    expect(loose.missingIds).toBe(1);
    near(loose.scores.mrr, 1 / 3);
    expect(loose.retrievedIds).toEqual(["a", "b"]);
  });

  it("reads ids through idOf when given", async () => {
    const { createRetrieverEvaluator } = await load();
    const retriever: Retriever = { invoke: async () => [{ pageContent: "x", metadata: { source: "s-1" } }, { pageContent: "y", metadata: { source: "s-2" } }] };
    const row = await createRetrieverEvaluator({ retriever, idOf: (d) => d.metadata.source as string }).evaluate("q", ["s-2"]);
    expect(row.retrievedIds).toEqual(["s-1", "s-2"]);
    expect(row.scores.mrr).toBe(0.5);
    const bad = await failure(createRetrieverEvaluator({ retriever, idOf: () => "" }).evaluate("q", ["s-2"]));
    expect(bad.code).toBe("missing_id");
  });

  it("includeRetrieved false omits the retrieved ids from each row", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever } = fake({ q: ["a", "b"] });
    const row = await createRetrieverEvaluator({ retriever, includeRetrieved: false }).evaluate("q", ["a"]);
    expect("retrievedIds" in row).toBe(false);
    expect(row.scores.hit_rate).toBe(1);
  });
});

describe("validation", () => {
  it("an empty expectedIds or blank query fails with invalid_query and the query index only", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever, calls } = fake({ q: ["a"] });
    const evaluator = createRetrieverEvaluator({ retriever });
    const empty = await failure(evaluator.evaluateDataset([{ query: "q", expectedIds: ["a"] }, { query: "q", expectedIds: [] }]));
    expect(empty).toMatchObject({ code: "invalid_query", index: 1 });
    const blank = await failure(evaluator.evaluateDataset([{ query: "  secret-blank ".replace("secret-blank", ""), expectedIds: ["a"] }]));
    expect(blank).toMatchObject({ code: "invalid_query", index: 0 });
    for (const rows of [
      [{ query: "q".repeat(10_001), expectedIds: ["a"] }],
      [{ query: "q", expectedIds: ["a".repeat(513)] }],
      [{ query: "q", expectedIds: Array.from({ length: 1001 }, (_v, i) => `id-${i}`) }],
      [{ query: "q", expectedIds: [""] }]
    ]) {
      const bad = await failure(evaluator.evaluateDataset(rows));
      expect(bad.code).toBe("invalid_query");
      expect(bad.text).not.toContain("q".repeat(20));
    }
    expect(calls).toHaveLength(0);
  });

  it("a k or query count outside its bounds throws invalid_option or too_large", async () => {
    const { createRetrieverEvaluator, computeRetrieverMetrics } = await load();
    const { retriever } = fake({ q: ["a"] });
    for (const k of [0, 101, 1.5, "5", null]) {
      expect((await failure(() => createRetrieverEvaluator({ retriever, k: k as number }))).code, `k ${String(k)}`).toBe("invalid_option");
    }
    expect((await failure(() => computeRetrieverMetrics(["a"], ["a"], { k: 0 }))).code).toBe("invalid_option");
    expect((await failure(() => createRetrieverEvaluator({ retriever, metrics: [] }))).code).toBe("invalid_option");
    expect((await failure(() => createRetrieverEvaluator({ retriever, metrics: ["mrr", "mrr"] }))).code).toBe("invalid_option");
    expect((await failure(() => createRetrieverEvaluator({ retriever, metrics: ["bleu"] as never }))).code).toBe("invalid_option");
    for (const timeoutMs of [0, 600_001, 1.5]) {
      expect((await failure(() => createRetrieverEvaluator({ retriever, timeoutMs }))).code, `timeoutMs ${timeoutMs}`).toBe("invalid_option");
    }
    expect((await failure(() => createRetrieverEvaluator({} as never))).code).toBe("invalid_option");
    const evaluator = createRetrieverEvaluator({ retriever });
    expect((await failure(evaluator.evaluateDataset([]))).code).toBe("invalid_option");
    const many = Array.from({ length: 10_001 }, () => ({ query: "q", expectedIds: ["a"] }));
    expect((await failure(evaluator.evaluateDataset(many))).code).toBe("too_large");
  });

  it("a non-boolean requireIds or includeRetrieved throws invalid_option", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever } = fake({});
    for (const value of ["true", "false", 1, 0, null]) {
      expect((await failure(() => createRetrieverEvaluator({ retriever, requireIds: value as never }))).code, `requireIds ${String(value)}`).toBe("invalid_option");
      expect((await failure(() => createRetrieverEvaluator({ retriever, includeRetrieved: value as never }))).code, `includeRetrieved ${String(value)}`).toBe("invalid_option");
    }
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever } = fake({ q: ["a", "b", "c"] });
    const options = Object.assign(Object.create({ k: 1, metrics: ["mrr"], requireIds: false, includeRetrieved: false }) as object, { retriever }) as never;
    const evaluator = createRetrieverEvaluator(options);
    const row = await evaluator.evaluate("q", ["c"]);
    expect(Object.keys(row.scores)).toHaveLength(5);
    expect(row.retrievedIds).toEqual(["a", "b", "c"]);
    const inheritedRow = Object.assign(Object.create({ query: "q", expectedIds: ["a"] }) as object, {}) as never;
    expect((await failure(evaluator.evaluateDataset([inheritedRow]))).code).toBe("invalid_query");
  });

  it("a hole in a sparse dataset fails with invalid_query at its index", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever, calls } = fake({ q: ["a"] });
    const sparse = new Array<{ query: string; expectedIds: string[] }>(2);
    sparse[1] = { query: "q", expectedIds: ["a"] };
    const hole = await failure(createRetrieverEvaluator({ retriever }).evaluateDataset(sparse));
    expect(hole).toMatchObject({ code: "invalid_query", index: 0 });
    expect(calls).toHaveLength(0);
  });
});

describe("package root", () => {
  it("exports retriever evaluation from the package root", async () => {
    const core = await import("./index.js");
    const own = await load();
    expect(core.RETRIEVER_METRIC_NAMES).toBe(own.RETRIEVER_METRIC_NAMES);
    expect(core.RetrieverEvaluationError).toBe(own.RetrieverEvaluationError);
    expect(core.computeRetrieverMetrics).toBe(own.computeRetrieverMetrics);
    expect(core.createRetrieverEvaluator).toBe(own.createRetrieverEvaluator);
    expect(core.evaluateRetriever).toBe(own.evaluateRetriever);
  }, 60_000);
});

describe("failures", () => {
  it("a failing or slow retriever fails with retriever_failed or timeout and no payload", async () => {
    const { createRetrieverEvaluator } = await load();
    const { retriever } = fake({});
    const failed = await failure(createRetrieverEvaluator({ retriever }).evaluateDataset([{ query: "secret-query", expectedIds: ["secret-id"] }]));
    expect(failed).toMatchObject({ code: "retriever_failed", index: 0 });
    for (const secret of ["secret retriever message", "secret-query", "secret-id"]) expect(failed.text).not.toContain(secret);
    const notArray: Retriever = { invoke: async () => "nope" as never };
    expect((await failure(createRetrieverEvaluator({ retriever: notArray }).evaluate("q", ["a"]))).code).toBe("retriever_failed");
    const slow: Retriever = { invoke: () => new Promise<RetrieverDocument[]>(() => {}) };
    const late = await failure(createRetrieverEvaluator({ retriever: slow, timeoutMs: 20 }).evaluate("secret-query", ["a"]));
    expect(late).toMatchObject({ code: "timeout", index: 0 });
    expect(late.text).not.toContain("secret-query");
  });

  it("an aborted signal stops before the next query", async () => {
    const { createRetrieverEvaluator } = await load();
    const controller = new AbortController();
    const calls: string[] = [];
    const retriever: Retriever = { invoke: async (query) => { calls.push(query); controller.abort(new Error("stop now")); return [doc("a")]; } };
    const evaluator = createRetrieverEvaluator({ retriever });
    await expect(evaluator.evaluateDataset([{ query: "q1", expectedIds: ["a"] }, { query: "q2", expectedIds: ["a"] }], { signal: controller.signal }))
      .rejects.toThrow("stop now");
    expect(calls).toEqual(["q1"]);
    await expect(evaluator.evaluate("q3", ["a"], { signal: AbortSignal.abort(new Error("already")) })).rejects.toThrow("already");
    expect(calls).toEqual(["q1"]);
  });
});
