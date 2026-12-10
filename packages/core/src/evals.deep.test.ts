import { describe, expect, it } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  evaluateJudge,
  parseEvalSuite,
  summarizeEvalSuiteResult,
  type AgentSpec,
  type EvalJudgeSpec,
  type EvalSuite,
  type ModelProvider,
  type RunOutput,
  type TraceEvent
} from "./index.js";
import { aggregateRepeatedCase, resolveEvalRunOptions, runBounded } from "./eval-repeats.js";

/** Evals and gates: judge arithmetic, validation, repeats, concurrency limits and failure isolation. */

function output(content: string, tools: Array<{ name: string; ok?: boolean }> = []): RunOutput {
  return {
    id: "run_1",
    agentId: "a",
    sessionId: "s",
    content,
    messages: [],
    toolResults: tools.map((t, i) => ({ id: `t${i}`, name: t.name, ok: t.ok ?? true, content: null })),
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace_1"
  } as unknown as RunOutput;
}
const ev = (kind: TraceEvent["kind"]): TraceEvent => ({ id: kind, traceId: "t", runId: "r", kind, timestamp: "2026-01-01T00:00:00Z", data: {} }) as TraceEvent;
const judge = (spec: EvalJudgeSpec, out: RunOutput, events: TraceEvent[] = []) => evaluateJudge(spec, out, events);

describe("judge arithmetic", () => {
  it("output.contains: all-mode scores the fraction found, any-mode is 0/1, empty needle list scores 0", () => {
    expect(judge({ kind: "output.contains", params: { all: ["a", "b", "c", "d"] } }, output("a b")).score).toBe(0.5);
    expect(judge({ kind: "output.contains", params: { any: ["x", "b"] } }, output("a b")).score).toBe(1);
    expect(judge({ kind: "output.contains", params: { any: ["x", "y"] } }, output("a b")).score).toBe(0);
    expect(judge({ kind: "output.contains", params: { text: "a b" } }, output("a b")).passed).toBe(true);
    expect(judge({ kind: "output.contains", params: { all: [] } }, output("a b")).passed).toBe(false);
    expect(judge({ kind: "output.contains" }, output("a b")).passed).toBe(false);
  });

  it("threshold decides pass: a 0.5 score passes at 0.5 and fails at 0.51", () => {
    const spec = { kind: "output.contains" as const, params: { all: ["a", "z"] } };
    expect(judge({ ...spec, threshold: 0.5 }, output("a")).passed).toBe(true);
    expect(judge({ ...spec, threshold: 0.51 }, output("a")).passed).toBe(false);
  });

  it("output.exact trims both sides; output.regex honours flags and refuses a missing or invalid pattern", () => {
    expect(judge({ kind: "output.exact", params: { text: "  hi " } }, output("hi\n")).passed).toBe(true);
    expect(judge({ kind: "output.exact", params: { text: "hi" } }, output("hi there")).passed).toBe(false);
    expect(judge({ kind: "output.regex", params: { pattern: "^HI", flags: "i" } }, output("hi")).passed).toBe(true);
    expect(() => judge({ kind: "output.regex", params: {} }, output("x"))).toThrow(/pattern/);
    expect(() => judge({ kind: "output.regex", params: { pattern: "(" } }, output("x"))).toThrow();
    expect(() => judge({ kind: "output.exact", params: {} }, output("x"))).toThrow(/text/);
  });

  it("tool.called counts within [min,max]; tool.not_called is the complement", () => {
    const out = output("", [{ name: "a" }, { name: "a" }, { name: "b" }]);
    expect(judge({ kind: "tool.called", params: { name: "a", min: 2, max: 2 } }, out).passed).toBe(true);
    expect(judge({ kind: "tool.called", params: { name: "a", max: 1 } }, out).passed).toBe(false);
    expect(judge({ kind: "tool.called", params: { name: "c" } }, out).passed).toBe(false);
    expect(judge({ kind: "tool.not_called", params: { name: "c" } }, out).passed).toBe(true);
    expect(judge({ kind: "tool.not_called", params: { name: "a" } }, out).passed).toBe(false);
    expect(() => judge({ kind: "tool.called", params: {} }, out)).toThrow(/name/);
  });

  it("tool.sequence: exact, subsequence and unordered semantics differ on the same trace", () => {
    const out = output("", [{ name: "a" }, { name: "x" }, { name: "b" }]);
    const run = (mode: string, names: string[]) => judge({ kind: "tool.sequence", params: { names, mode } }, out).passed;
    expect(run("exact", ["a", "x", "b"])).toBe(true);
    expect(run("exact", ["a", "b"])).toBe(false);
    expect(run("subsequence", ["a", "b"])).toBe(true);
    expect(run("subsequence", ["b", "a"])).toBe(false);
  });

  it("tool.success_rate: no tools is a pass, a failing tool lowers the score to the rate", () => {
    expect(judge({ kind: "tool.success_rate" }, output("")).passed).toBe(true);
    const r = judge({ kind: "tool.success_rate" }, output("", [{ name: "a" }, { name: "b", ok: false }, { name: "c" }, { name: "d" }]));
    expect(r.score).toBeCloseTo(0.75);
    expect(r.passed).toBe(false);
    expect(judge({ kind: "tool.success_rate", params: { min: 0.7 } }, output("", [{ name: "a" }, { name: "b", ok: false }, { name: "c" }, { name: "d" }])).passed).toBe(true);
  });

  it("trace.includes / excludes / max_turns read the trace, and an empty trace never passes includes", () => {
    const events = [ev("model.requested"), ev("model.requested"), ev("run.finished")];
    expect(judge({ kind: "trace.includes", params: { kinds: ["run.finished", "tool.started"] } }, output(""), events).score).toBe(0.5);
    expect(judge({ kind: "trace.includes", params: { kinds: ["run.finished"] } }, output(""), []).passed).toBe(false);
    expect(judge({ kind: "trace.excludes", params: { kinds: ["run.failed"] } }, output(""), events).passed).toBe(true);
    expect(judge({ kind: "trace.excludes", params: { kinds: ["run.finished"] } }, output(""), events).passed).toBe(false);
    expect(judge({ kind: "trace.max_turns", params: { max: 2 } }, output(""), events).passed).toBe(true);
    const over = judge({ kind: "trace.max_turns", params: { max: 1 } }, output(""), events);
    expect([over.passed, over.score]).toEqual([false, 0.5]);
  });

  it("id defaults to the kind, weight to 1 and required to true, and an explicit id wins", () => {
    const r = judge({ kind: "output.exact", params: { text: "x" } }, output("x"));
    expect([r.id, r.weight, r.required]).toEqual(["output.exact", 1, true]);
    expect(judge({ id: "mine", kind: "output.exact", params: { text: "x" }, required: false, weight: 3 }, output("x"))).toMatchObject({ id: "mine", weight: 3, required: false });
  });
});

describe("suite validation", () => {
  const ok = { id: "s", cases: [{ id: "c", input: "hi" }] };
  it("accepts a minimal suite and rejects each structural defect with a path", () => {
    expect(parseEvalSuite(ok)).toBe(ok);
    const bad: Array<[unknown, RegExp]> = [
      [null, /object/], [[], /object/], [{ ...ok, id: " " }, /id/], [{ ...ok, id: 5 }, /id/],
      [{ id: "s", cases: [] }, /at least one case/], [{ id: "s" }, /at least one case/],
      [{ id: "s", cases: [null] }, /cases\[0\]/], [{ id: "s", cases: [{ input: "x" }] }, /cases\[0\]\.id/],
      [{ id: "s", cases: [{ id: "c" }] }, /cases\[0\]\.input/],
      [{ ...ok, judges: [{ kind: "nope" }] }, /judges/], [{ ...ok, judges: "x" }, /judges/],
      [{ id: "s", cases: [{ id: "c", input: "x", judges: [{ kind: "nope" }] }] }, /cases\[0\]\.judges/]
    ];
    for (const [value, message] of bad) expect(() => parseEvalSuite(value), JSON.stringify(value)).toThrow(message);
  });

  it("an input of the empty string is accepted (only undefined is missing)", () => {
    expect(() => parseEvalSuite({ id: "s", cases: [{ id: "c", input: "" }] })).not.toThrow();
  });
});

describe("bounded runner", () => {
  it("never exceeds the concurrency limit, keeps results in task order, and uses the whole limit", async () => {
    for (const limit of [1, 2, 3, 7]) {
      let active = 0;
      let peak = 0;
      const tasks = Array.from({ length: 12 }, (_, i) => async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 2 + (i % 3)));
        active -= 1;
        return i;
      });
      expect(await runBounded(tasks, limit)).toEqual(Array.from({ length: 12 }, (_, i) => i));
      expect(peak).toBe(Math.min(limit, 12));
    }
  });

  it("after a failure no new task starts, in-flight tasks finish, and the first error is thrown", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const tasks = Array.from({ length: 10 }, (_, i) => async () => {
      started.push(i);
      await new Promise((r) => setTimeout(r, 5));
      if (i === 1) throw new Error("boom-1");
      finished.push(i);
      return i;
    });
    await expect(runBounded(tasks, 3)).rejects.toThrow("boom-1");
    expect(started.length).toBeLessThan(10);
    const seen = started.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(started.length).toBe(seen); // nothing keeps launching after the rejection
    expect(finished).toContain(0);
  });

  it("an empty task list resolves to an empty list", async () => {
    expect(await runBounded([], 4)).toEqual([]);
  });

  it("rejects repeats and concurrency that are zero, negative, fractional or NaN", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveEvalRunOptions({ repeats: bad })).toThrow(/repeats/);
      expect(() => resolveEvalRunOptions({ concurrency: bad })).toThrow(/concurrency/);
    }
    expect(resolveEvalRunOptions()).toEqual({ repeats: 1, concurrency: 1 });
  });

  it("aggregateRepeatedCase: pass only if every run passed; mean/stddev/min/max are exact", () => {
    const sample = (score: number, passed: boolean) => ({ id: "c", passed, score, repeat: 1, judgeResults: [], output: output("x") }) as never;
    const agg = aggregateRepeatedCase([sample(1, true), sample(0.5, false), sample(0, false), sample(1, true)]);
    expect(agg.passed).toBe(false);
    expect(agg.repeats).toMatchObject({ runs: 4, passedRuns: 2, passRate: 0.5, meanScore: 0.625, minScore: 0, maxScore: 1 });
    expect(agg.repeats!.stddevScore).toBeCloseTo(Math.sqrt((0.375 ** 2 + 0.125 ** 2 + 0.625 ** 2 + 0.375 ** 2) / 4), 10);
    expect(aggregateRepeatedCase([sample(1, true), sample(1, true)]).passed).toBe(true);
    expect(aggregateRepeatedCase([sample(1, true)])).not.toHaveProperty("repeat");
  });
});

describe("EvalRunner end to end", () => {
  const agent: AgentSpec = { id: "ag", name: "Ag", instructions: "x", model: "scripted", tools: [], sandbox: { mode: "none" } };
  function runner(reply: (n: number, input: string) => string | Error) {
    let n = 0;
    const calls: string[] = [];
    const provider: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        n += 1;
        const input = String([...request.messages].reverse().find((m) => m.role === "user")?.content ?? "");
        calls.push(input);
        const r = reply(n, input);
        if (r instanceof Error) throw r;
        return { content: r };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, maxTurns: 3 });
    return { runner: new EvalRunner({ runtime, agent }), trace, calls };
  }

  it("weighted case score, suite score, pass threshold and required-judge override are computed from judge results", async () => {
    const { runner: r } = runner(() => "alpha");
    const suite: EvalSuite = {
      id: "w",
      passThreshold: 0.6,
      judges: [{ id: "hit", kind: "output.contains", params: { text: "alpha" }, weight: 3 }],
      cases: [
        { id: "ok", input: "1" },
        { id: "soft", input: "2", judges: [{ id: "miss", kind: "output.contains", params: { text: "zzz" }, weight: 1, required: false }] },
        { id: "hard", input: "3", judges: [{ id: "miss", kind: "output.contains", params: { text: "zzz" }, weight: 1 }] }
      ]
    };
    const result = await r.runSuite(suite);
    const byId = Object.fromEntries(result.caseResults.map((c) => [c.id, c]));
    expect(byId.ok).toMatchObject({ passed: true, score: 1 });
    expect(byId.soft!.score).toBeCloseTo(0.75); // (3*1 + 1*0)/4 >= 0.6 and the failing judge is not required
    expect(byId.soft!.passed).toBe(true);
    expect(byId.hard!.score).toBeCloseTo(0.75);
    expect(byId.hard!.passed).toBe(false); // above the threshold but a required judge failed
    expect(result).toMatchObject({ passed: false, passedCases: 2, failedCases: 1 });
    expect(result.score).toBeCloseTo((1 + 0.75 + 0.75) / 3);
  });

  it("repeats run each case in its own session and aggregate; results keep suite order under concurrency", async () => {
    const { runner: r } = runner((n) => (n % 2 === 0 ? "bad" : "good"));
    const suite: EvalSuite = { id: "rep", judges: [{ kind: "output.contains", params: { text: "good" } }], cases: [{ id: "a", input: "a" }, { id: "b", input: "b" }] };
    const result = await r.runSuite(suite, { repeats: 3, concurrency: 2 });
    expect(result.caseResults.map((c) => c.id)).toEqual(["a", "b"]);
    for (const c of result.caseResults) {
      expect(c.repeats!.runs).toBe(3);
      expect(c.samples).toHaveLength(3);
      expect(new Set(c.samples!.map((s) => s.output.sessionId)).size).toBe(3);
    }
    expect(summarizeEvalSuiteResult(result)).toMatchObject({ id: "rep", failedCases: expect.any(Number) });
  });

  it("a run that throws is a failed case with the error; the other cases still run; trace events record every case", async () => {
    const { runner: r, trace } = runner((_n, input) => (input === "boom" ? new Error("provider exploded") : "fine"));
    const suite: EvalSuite = { id: "iso", judges: [{ kind: "output.contains", params: { text: "fine" } }], cases: [{ id: "x", input: "boom" }, { id: "y", input: "go" }] };
    const result = await r.runSuite(suite);
    expect(result.caseResults[0]).toMatchObject({ id: "x", passed: false });
    expect(String(result.caseResults[0]!.error)).toContain("provider exploded");
    expect(result.caseResults[1]).toMatchObject({ id: "y", passed: true });
    const kinds = (await trace.list()).map((e) => e.kind);
    expect(kinds.filter((k) => k === "eval.case.finished")).toHaveLength(2);
    expect(kinds).toContain("eval.suite.finished");
  });

  it("an invalid suite, repeats or regex stops before or during the run with an error, not a silent pass", async () => {
    const { runner: r, calls } = runner(() => "x");
    await expect(r.runSuite({ id: "", cases: [] } as unknown as EvalSuite)).rejects.toThrow();
    await expect(r.runSuite({ id: "s", cases: [{ id: "c", input: "i" }] }, { repeats: 0 })).rejects.toThrow(/repeats/);
    expect(calls).toHaveLength(0);
    await expect(r.runSuite({ id: "s", judges: [{ kind: "output.regex", params: { pattern: "(" } }], cases: [{ id: "c", input: "i" }] })).rejects.toThrow();
  });

  it("a case with no judges at all passes with score 1 (documented: the suite must bring its judges)", async () => {
    const { runner: r } = runner(() => "anything");
    const result = await r.runSuite({ id: "nj", cases: [{ id: "c", input: "i" }] });
    expect(result.caseResults[0]).toMatchObject({ passed: true, score: 1 });
  });
});
