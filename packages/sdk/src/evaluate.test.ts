import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./remote/index.js";

// The module is loaded at run time, so a missing module fails each case rather than the type check.
const MODULE = "./evaluate.js";
interface Score { key: string; score: number; comment?: string }
interface Row { index: number; example: Record<string, unknown>; output: unknown; scores: Score[]; error?: { type: string; message: string }; evaluatorErrors: { evaluator: string; message: string }[]; durationMs: number }
interface Result { name: string; aborted: boolean; results: Row[]; summary: { total: number; succeeded: number; failed: number; notRun: number; evaluatorErrors: Record<string, number>; scores: Record<string, { count: number; mean: number; min: number; max: number }> } }
type Evaluate = (options: Record<string, unknown>) => Promise<Result>;
const load = async (): Promise<Evaluate> => ((await import(MODULE)) as { evaluate: Evaluate }).evaluate;

const DATA = [{ input: "2+2", reference: "4" }, { input: "3+3", reference: "6" }, { input: "5+5", reference: "10" }];
const solve = (question: string): string => String(eval(question)); // a stand-in target
const exact = ({ output, reference }: { output: unknown; reference: unknown }) => ({ key: "exact", score: output === reference ? 1 : 0 });

describe("evaluate", () => {
  it("runs the target on each example and scores each output, keeping the data's order", async () => {
    const evaluate = await load();
    const run = await evaluate({ target: async (input: string) => (input === "3+3" ? "7" : solve(input)), data: DATA, evaluators: [exact, ({ output }: { output: unknown }) => ({ key: "length", score: String(output).length })] });
    expect(run.results.map((row) => [row.index, row.output])).toEqual([[0, "4"], [1, "7"], [2, "10"]]);
    expect(run.results.map((row) => row.scores.map((score) => [score.key, score.score]))).toEqual([[["exact", 1], ["length", 1]], [["exact", 0], ["length", 1]], [["exact", 1], ["length", 2]]]);
    expect(run.aborted).toBe(false);
    expect(run.summary).toEqual({ total: 3, succeeded: 3, failed: 0, notRun: 0, evaluatorErrors: {}, scores: { exact: { count: 3, mean: 2 / 3, min: 0, max: 1 }, length: { count: 3, mean: 4 / 3, min: 1, max: 2 } } });
  });

  it("gives the target the input and the example, and each evaluator the input, output, reference and example", async () => {
    const evaluate = await load();
    const seen: unknown[] = [];
    await evaluate({ target: (input: string, example: unknown) => { seen.push(["target", input, example]); return `out:${input}`; }, data: [{ id: "row-1", input: "q", reference: "r", metadata: { tag: "a" } }],
      evaluators: [(args: unknown) => { seen.push(["evaluator", args]); return 1; }] });
    const example = { id: "row-1", input: "q", reference: "r", metadata: { tag: "a" } };
    expect(seen).toEqual([["target", "q", example], ["evaluator", { input: "q", output: "out:q", reference: "r", example }]]);
  });

  it("takes a number, a boolean, an object with a comment, an array and a promise from an evaluator", async () => {
    const evaluate = await load();
    function named() { return 0.5; }
    const run = await evaluate({ target: () => "x", data: [{ input: 1 }], evaluators: [named, () => true, () => ({ key: "tone", score: 0.25, comment: "curt" }), () => [{ key: "a", score: 1 }, { key: "b", score: 2 }], async () => ({ key: "late", score: 3 })] });
    expect(run.results[0]!.scores).toEqual([{ key: "named", score: 0.5 }, { key: "score", score: 1 }, { key: "tone", score: 0.25, comment: "curt" }, { key: "a", score: 1 }, { key: "b", score: 2 }, { key: "late", score: 3 }]);
  });

  it("records a target that throws as that example's error and goes on", async () => {
    const evaluate = await load();
    const run = await evaluate({ target: (input: number) => { if (input === 2) throw new RangeError("bad input"); return input; }, data: [{ input: 1 }, { input: 2 }, { input: 3 }], evaluators: [() => ({ key: "k", score: 1 })] });
    expect(run.results.map((row) => row.scores.length)).toEqual([1, 0, 1]);
    expect(run.results[1]!.error).toEqual({ type: "RangeError", message: "bad input" });
    expect(run.summary).toMatchObject({ total: 3, succeeded: 2, failed: 1, scores: { k: { count: 2, mean: 1 } } });
  });

  it("records an evaluator that throws against that example and keeps the other evaluators' scores", async () => {
    const evaluate = await load();
    function broken() { throw new Error("judge down"); }
    const run = await evaluate({ target: () => "x", data: [{ input: 1 }, { input: 2 }], evaluators: [broken, () => ({ key: "ok", score: 1 })] });
    expect(run.results.map((row) => row.evaluatorErrors)).toEqual([[{ evaluator: "broken", message: "judge down" }], [{ evaluator: "broken", message: "judge down" }]]);
    expect(run.results.map((row) => row.scores)).toEqual([[{ key: "ok", score: 1 }], [{ key: "ok", score: 1 }]]);
    expect(run.results[0]!.error).toBeUndefined();
  });

  it("runs up to `concurrency` examples at once", async () => {
    const evaluate = await load();
    let running = 0, peak = 0;
    const target = async (input: number) => { running += 1; peak = Math.max(peak, running); await new Promise((resolve) => setTimeout(resolve, 15)); running -= 1; return input; };
    const data = Array.from({ length: 8 }, (_, input) => ({ input }));
    await evaluate({ target, data, evaluators: [() => 1], concurrency: 3 });
    expect(peak).toBe(3);
    peak = 0;
    await evaluate({ target, data, evaluators: [() => 1], concurrency: 1 });
    expect(peak).toBe(1);
  });

  it("names the run, by default and as given", async () => {
    const evaluate = await load();
    expect((await evaluate({ target: () => 1, data: [], evaluators: [] })).name).toMatch(/^evaluate-/);
    expect((await evaluate({ target: () => 1, data: [], evaluators: [], name: "nightly" })).name).toBe("nightly");
  });

  it("refuses bad options before running anything", async () => {
    const evaluate = await load();
    let calls = 0;
    const target = () => { calls += 1; return 1; };
    for (const options of [{ target: "x", data: [], evaluators: [] }, { target, data: "x", evaluators: [] }, { target, data: [{}], evaluators: [] }, { target, data: [], evaluators: "x" }, { target, data: [], evaluators: [1] },
      { target, data: [], evaluators: [], concurrency: 0 }, { target, data: [], evaluators: [], concurrency: 1.5 }, { target, data: [1], evaluators: [] }]) {
      await expect(evaluate(options)).rejects.toThrow(TypeError);
    }
    expect(calls).toBe(0);
  });

  it("stops when the signal aborts and returns the examples that finished, marked aborted", async () => {
    const evaluate = await load();
    const controller = new AbortController();
    let started = 0;
    const run = await evaluate({ target: async (input: number) => { started += 1; if (input === 1) controller.abort(new Error("stop")); await new Promise((resolve) => setTimeout(resolve, 5)); return input; },
      data: Array.from({ length: 5 }, (_, input) => ({ input })), evaluators: [({ output }: { output: unknown }) => ({ key: "k", score: Number(output) })], concurrency: 1, signal: controller.signal });
    expect(started).toBe(2);
    expect(run.aborted).toBe(true);
    expect(run.results.map((row) => [row.index, row.output])).toEqual([[0, 0]]);
    expect(run.summary).toEqual({ total: 5, succeeded: 1, failed: 0, notRun: 4, evaluatorErrors: {}, scores: { k: { count: 1, mean: 0, min: 0, max: 0 } } });
  });
});

describe("evaluate with a dataset name", () => {
  const TOKEN = "dataset-token-1234567890";
  const rows = [{ id: "r1", input: "2+2", output: "4", source: null, createdAt: null }, { id: "r2", input: "3+3", output: "6", source: null, createdAt: null }];
  function client(status: number, body: unknown, calls: { url: string; auth: string | null }[] = []) {
    return connect("https://agent.example/team", { token: TOKEN, fetch: async (url, init) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    } });
  }

  it("reads the dataset's rows as the examples", async () => {
    const evaluate = await load();
    const calls: { url: string; auth: string | null }[] = [];
    const run = await evaluate({ target: solve, data: "support questions", client: client(200, { protocol: "studio-datasets/1", name: "support questions", location: null, rows }, calls), evaluators: [exact] });
    expect(calls).toEqual([{ url: "https://agent.example/team/studio/v1/datasets/support%20questions", auth: `Bearer ${TOKEN}` }]);
    expect(run.results.map((row) => [row.example.id, row.output, row.scores[0]!.score])).toEqual([["r1", "4", 1], ["r2", "6", 1]]);
  });

  it("needs a client to read a dataset", async () => {
    const evaluate = await load();
    await expect(evaluate({ target: solve, data: "support", evaluators: [] })).rejects.toThrow(/client/);
  });

  it.each([[401, "unauthorized"], [403, "forbidden"], [404, "dataset_not_found"]] as const)("raises the client's typed error for %i without the token", async (status, code) => {
    const evaluate = await load();
    const error = await evaluate({ target: solve, data: "support", client: client(status, { error: { code, message: `refused: ${TOKEN}` } }), evaluators: [] }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect([(error as RemoteAgentError).status, (error as RemoteAgentError).code]).toEqual([status, code]);
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });
});

describe("evaluate under odd inputs", () => {
  it("ends the run when the signal aborts, without waiting for targets that are still running", async () => {
    const evaluate = await load();
    const controller = new AbortController();
    const began = Date.now();
    setTimeout(() => controller.abort(new Error("stop")), 30);
    const run = await evaluate({ target: (input: number) => (input === 1 ? 1 : new Promise(() => undefined)), data: [{ input: 1 }, { input: 2 }], evaluators: [], signal: controller.signal });
    expect(Date.now() - began).toBeLessThan(1000);
    expect([run.aborted, run.results.map((row) => row.index), run.summary.notRun]).toEqual([true, [0], 1]);
  });

  it("an abort before the run starts returns no rows, marked aborted; an abort while the dataset is read rejects", async () => {
    const evaluate = await load();
    const run = await evaluate({ target: () => 1, data: [{ input: 1 }], evaluators: [], signal: AbortSignal.abort(new Error("early")) });
    expect([run.aborted, run.results, run.summary.total, run.summary.notRun]).toEqual([true, [], 1, 1]);
    const client = { datasets: { get: async () => { throw new Error("read stopped"); } } };
    await expect(evaluate({ target: () => 1, data: "rows", client, evaluators: [] })).rejects.toThrow("read stopped");
  });

  it("records an error that cannot be turned into text, and goes on", async () => {
    const evaluate = await load();
    const run = await evaluate({ target: (input: number) => { if (input === 1) throw Object.create(null); return input; }, data: [{ input: 1 }, { input: 2 }], evaluators: [() => { throw Object.create(null); }] });
    expect(run.results[0]!.error).toEqual({ type: "object", message: "[unprintable]" });
    expect(run.results[1]!.evaluatorErrors).toEqual([{ evaluator: "score", message: "[unprintable]" }]);
  });

  it("refuses an array with a hole", async () => {
    const evaluate = await load();
    await expect(evaluate({ target: () => 1, data: [{ input: 1 }, , { input: 3 }], evaluators: [] })).rejects.toThrow(TypeError);
    await expect(evaluate({ target: () => 1, data: [], evaluators: [ , ] })).rejects.toThrow(TypeError);
  });
});

describe("evaluate counts evaluator failures and keeps going on malformed scores", () => {
  it("the summary counts, per evaluator, the examples where it threw or gave no score, and those examples add nothing to its key", async () => {
    const evaluate = await load();
    function good() { return 1; }
    function judge({ input }: { input: unknown }) { if (input === 2) throw new Error("judge down"); return { key: "quality", score: 0.5 }; }
    function malformed() { return "high"; }
    const run = await evaluate({ target: (input: number) => input, data: [{ input: 1 }, { input: 2 }], evaluators: [good, judge, malformed] });
    expect(run.summary).toEqual({ total: 2, succeeded: 2, failed: 0, notRun: 0, evaluatorErrors: { judge: 1, malformed: 2 },
      scores: { good: { count: 2, mean: 1, min: 1, max: 1 }, quality: { count: 1, mean: 0.5, min: 0.5, max: 0.5 } } });
  });

  it("an evaluator name counts once per example, when it is listed twice or two evaluators share it", async () => {
    const evaluate = await load();
    function bad() { return "x"; }
    const twin = { bad() { throw new Error("down"); } }.bad;
    const run = await evaluate({ target: (input: number) => input, data: [{ input: 1 }, { input: 2 }, { input: 3 }], evaluators: [bad, bad, twin] });
    expect(run.results[0]!.evaluatorErrors).toHaveLength(3);
    expect(run.summary.evaluatorErrors).toEqual({ bad: 3 });
  });

  it("an evaluator that returns an array with a hole records a malformed score for that example, and the run goes on", async () => {
    const evaluate = await load();
    // eslint-disable-next-line no-sparse-arrays
    function holes() { return [1, , 3]; }
    const run = await evaluate({ target: (input: number) => input, data: [{ input: 1 }, { input: 2 }], evaluators: [holes, () => ({ key: "ok", score: 1 })] });
    expect(run.results.map((row) => row.scores)).toEqual([[{ key: "ok", score: 1 }], [{ key: "ok", score: 1 }]]);
    expect(run.results[0]!.evaluatorErrors).toEqual([{ evaluator: "holes", message: "it returned an array with no score at index 1: return a number, a boolean, { key, score, comment? } or an array of those" }]);
    expect(run.summary.evaluatorErrors).toEqual({ holes: 2 });
  });

  it("keys evaluatorErrors and default scores by .key on an evaluator, keeping anonymous evaluators separate", async () => {
    const evaluate = await load();
    const first = Object.assign(() => { throw new Error("first failed"); }, { key: "faithfulness" });
    const second = Object.assign(() => { throw new Error("second failed"); }, { key: "relevance" });
    function namedCheck({ input }: { input: unknown }) {
      if (input === 2) throw new Error("check failed");
      return 1;
    }
    const keyedNamed = Object.assign(namedCheck, { key: "latency_ok" });
    const run = await evaluate({ target: (input: number) => input, data: [{ input: 1 }, { input: 2 }], evaluators: [first, second, keyedNamed] });
    expect(run.results[0]!.scores).toEqual([{ key: "latency_ok", score: 1 }]);
    expect(run.results[0]!.evaluatorErrors).toEqual([
      { evaluator: "faithfulness", message: "first failed" },
      { evaluator: "relevance", message: "second failed" }
    ]);
    expect(run.results[1]!.evaluatorErrors).toEqual([
      { evaluator: "faithfulness", message: "first failed" },
      { evaluator: "relevance", message: "second failed" },
      { evaluator: "latency_ok", message: "check failed" }
    ]);
    expect(run.summary.evaluatorErrors).toEqual({ faithfulness: 2, relevance: 2, latency_ok: 1 });
    expect(run.summary.scores).toEqual({ latency_ok: { count: 1, mean: 1, min: 1, max: 1 } });
  });

  it("keys failures of anonymous evaluators by their returned score key instead of merging into score", async () => {
    const evaluate = await load();
    const run = await evaluate({
      target: (input: number) => input,
      data: [{ input: 1 }, { input: 2 }],
      evaluators: [
        ({ input }: { input: unknown }) => {
          if (input === 2) throw new Error("exact failed");
          return { key: "exact", score: 1 };
        },
        ({ input }: { input: unknown }) => {
          if (input === 2) return "not-a-score";
          return { key: "length", score: 2 };
        }
      ]
    });
    expect(run.results[1]!.evaluatorErrors).toEqual([
      { evaluator: "exact", message: "exact failed" },
      { evaluator: "length", message: "it returned a value that is not a score: return a number, a boolean, { key, score, comment? } or an array of those" }
    ]);
    expect(run.summary.evaluatorErrors).toEqual({ exact: 1, length: 1 });
  });
});
