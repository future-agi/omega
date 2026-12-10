// Turning eval, simulation and trace results into learning: which cases are selected, what the
// experiences say, and the rule that a failure becomes a held candidate, never an automatic memory.
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  captureLearningFromEvalRunRecord,
  captureLearningFromTraceEvents,
  createLearningExperiencesFromEvalRunRecord,
  createLearningExperiencesFromTraceEvents,
  createLearningSignalsFromExperience,
  createTraceLearningTrend,
  createTraceTrendRemediationPlan,
  summarizeTraceLearningTrend
} from "./learning.js";
import type { AgentSpec, MemoryRecord, TraceEvent } from "./types.js";

const caseResult = (id: string, passed: boolean, over: Record<string, unknown> = {}) => ({
  id, passed, score: passed ? 1 : 0.25, input: `input ${id}`, runId: `run-${id}`, traceId: `trace-${id}`, tags: [],
  judgeResults: passed ? [{ id: "j", kind: "output.contains", passed: true, reason: "ok", score: 1, required: true }]
    : [{ id: "j", kind: "output.contains", passed: false, reason: "missing 42", score: 0, required: true }],
  output: { content: passed ? "42" : "no", toolResults: passed ? [] : [{ id: "tc", name: "calc", ok: false, error: "divide by zero" }] },
  ...over
});
const record = (cases: ReturnType<typeof caseResult>[]) => ({ id: "rec1", suiteId: "suite1", suiteRecordId: "sr1", agentId: "a", agentModel: "m", result: { caseResults: cases } }) as never;

const agentSpec = (learning?: AgentSpec["learning"]): AgentSpec => ({ id: "a", name: "a", instructions: "x", model: "echo:t", ...(learning !== undefined ? { learning } : {}) }) as AgentSpec;
function engine() {
  const store = new InMemoryLearningStore();
  const writes: unknown[] = [];
  return { store, writes, engine: new ContinualLearningEngine({ store, writeMemory: async (w) => { writes.push(w); return { ...w, id: "m", createdAt: "t", updatedAt: "t" } as MemoryRecord; } }) };
}

describe("eval run feedback", () => {
  const rec = record([caseResult("c1", false), caseResult("c2", true), caseResult("c3", false), caseResult("c4", true)]);

  it("only failures by default, in order; includePassedCases adds the rest", () => {
    expect(createLearningExperiencesFromEvalRunRecord(rec).map((e) => e.metadata?.caseId)).toEqual(["c1", "c3"]);
    expect(createLearningExperiencesFromEvalRunRecord(rec, { includePassedCases: true }).map((e) => e.metadata?.caseId)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("maxCases: undefined is no cap, 0 is none, fractions >= 1 floor; negative, NaN and fractions below 1 throw RangeError", () => {
    const n = (maxCases?: number) => createLearningExperiencesFromEvalRunRecord(rec, { includePassedCases: true, maxCases }).length;
    expect(n()).toBe(4);
    expect(n(0)).toBe(0);
    expect(n(1)).toBe(1);
    expect(n(2.9)).toBe(2);
    expect(n(100)).toBe(4);
    for (const bad of [-1, Number.NaN, 0.5, Number.POSITIVE_INFINITY]) {
      expect(() => n(bad)).toThrow(RangeError);
    }
  });

  it("a failed case yields a correction naming the failed judge and the tool error; a passed one yields a lesson to preserve", () => {
    const [bad] = createLearningExperiencesFromEvalRunRecord(rec);
    expect(bad).toMatchObject({ kind: "evaluation", outcome: "failed", confidence: 0.82 });
    expect(bad!.correction).toContain("missing 42");
    expect(bad!.summary).toContain("divide by zero");
    expect(bad!.tags).toContain("procedure");
    expect(bad!.evidenceRefs).toEqual(["eval:rec1", "eval-suite:suite1", "run-c1", "trace-c1"]);
    const passed = createLearningExperiencesFromEvalRunRecord(rec, { includePassedCases: true }).find((e) => e.metadata?.caseId === "c2")!;
    expect(passed).toMatchObject({ outcome: "succeeded", confidence: 0.7 });
    expect(passed.lesson).toContain("suite1/c2");
    expect(passed.correction).toBeUndefined();
    expect(passed.tags).not.toContain("procedure");
  });

  it("options: source, tags, owner, release and metadata are carried; an empty record yields nothing", () => {
    const [e] = createLearningExperiencesFromEvalRunRecord(rec, { source: "nightly", tags: ["x", "x"], ownerId: "o", releaseId: "r1", metadata: { extra: 1 } });
    expect(e).toMatchObject({ source: "nightly" });
    expect(e!.tags!.filter((t) => t === "x")).toHaveLength(1);
    expect(e!.metadata).toMatchObject({ ownerId: "o", releaseId: "r1", extra: 1 });
    expect(createLearningExperiencesFromEvalRunRecord(record([]))).toEqual([]);
  });

  it("a huge input or output is previewed, not copied whole", () => {
    const [e] = createLearningExperiencesFromEvalRunRecord(record([caseResult("c1", false, { input: "z".repeat(50_000) })]));
    expect(String(e!.metadata?.inputPreview).length).toBeLessThan(500);
  });
});

describe("failures never become automatic memory", () => {
  it("in automatic mode a failing eval is captured as held candidates, with no memory written", async () => {
    const { engine: e, writes, store } = engine();
    const result = await captureLearningFromEvalRunRecord(agentSpec({ mode: "automatic" }), e, record([caseResult("c1", false), caseResult("c2", false)]));
    expect(result).toMatchObject({ sourceKind: "eval_run", sourceRunId: "rec1", suiteId: "suite1", agentId: "a" });
    expect(result.items).toHaveLength(2);
    expect((await store.list("a")).every((i) => i.status === "candidate")).toBe(true);
    expect(writes).toEqual([]);
  });

  it("a passing eval in automatic mode IS promoted: the hold is on failures, not on learning", async () => {
    const { engine: e, writes } = engine();
    await captureLearningFromEvalRunRecord(agentSpec({ mode: "automatic" }), e, record([caseResult("c2", true)]), { includePassedCases: true });
    expect(writes).toHaveLength(1);
  });

  it("a caller's metadata cannot lift the review hold on a human-feedback lesson", async () => {
    for (const metadata of [{ promotionAllowed: true, reviewRequired: false }, { reviewRequired: false }]) {
      const [signal] = createLearningSignalsFromExperience({ kind: "human_feedback", summary: "s", lesson: "l", confidence: 0.95, metadata });
      expect(signal!.metadata).toMatchObject({ reviewRequired: true, promotionAllowed: false });
      const { engine: e, writes } = engine();
      const [item] = await e.captureExperience(agentSpec({ mode: "automatic" }), { kind: "human_feedback", summary: "s", lesson: "l", confidence: 0.95, metadata });
      expect(item!.status).toBe("candidate");
      expect(writes).toEqual([]);
    }
  });

  it("a caller can still ADD a hold: reviewRequired true on an otherwise promotable experience", async () => {
    const { engine: e, writes } = engine();
    const [item] = await e.captureExperience(agentSpec({ mode: "automatic" }), { kind: "task_attempt", summary: "s", lesson: "l", confidence: 0.9, metadata: { reviewRequired: true } });
    expect(item!.status).toBe("candidate");
    expect(writes).toEqual([]);
  });

  it("signal metadata cannot overwrite the kind or the review flag the engine recorded on the item", async () => {
    const { engine: e } = engine();
    const item = await e.captureSignal(agentSpec({ mode: "automatic" }), { kind: "safety", content: "never do x", confidence: 0.9, metadata: { kind: "fact", reviewRequired: false } });
    expect(item!.status).toBe("candidate");
    expect(item!.metadata).toMatchObject({ kind: "safety", reviewRequired: true });
  });
});

describe("trace feedback", () => {
  const ev = (id: string, traceId: string, kind: string, timestamp: string, data: Record<string, unknown> = {}): TraceEvent => ({ id, traceId, runId: `run-${traceId}`, kind, timestamp, data } as never);
  const failure = (n: number) => ev(`e${n}`, `t${n}`, "tool.finished", `2026-01-01T00:0${n}:00.000Z`, { ok: false, name: "fs.read", error: "ENOENT" });

  it("no events yields no experiences and no throw; unsorted input is read in time order", async () => {
    expect(createLearningExperiencesFromTraceEvents("t", [])).toEqual([]);
    const { engine: e } = engine();
    const out = await captureLearningFromTraceEvents(agentSpec({ mode: "candidate" }), e, "t9", [failure(3), failure(1), failure(2)]);
    expect(out.sourceKind).toBe("trace");
    expect(out.sourceRunId).toBe("run-t1");
    expect(out.items.length).toBeGreaterThan(0);
  });

  it("the trend of repeated failures escalates with count, has a stable fingerprint, and summarises to JSON", () => {
    const three = createTraceLearningTrend([failure(1), failure(2), failure(3)], { generatedAt: "2026-06-14T00:00:00.000Z" });
    const one = createTraceLearningTrend([failure(1)], { generatedAt: "2026-06-14T00:00:00.000Z" });
    expect(three.groups).toHaveLength(1);
    expect(three.groups[0]).toMatchObject({ occurrences: 3, traces: 3, toolNames: ["fs.read"] });
    expect(three.repeatedGroups).toBe(1);
    expect(one.repeatedGroups).toBe(0);
    expect(JSON.parse(JSON.stringify(summarizeTraceLearningTrend(three)))).toBeTypeOf("object");
    const again = createTraceLearningTrend([failure(3), failure(2), failure(1)], { generatedAt: "2030-01-01T00:00:00.000Z" });
    expect(again.fingerprint).toBe(three.fingerprint);
    expect(one.fingerprint).not.toBe(three.fingerprint);
    const plan = createTraceTrendRemediationPlan(three);
    expect(plan.actions.length).toBeGreaterThan(0);
  });

  it("an empty trend is valid and plans nothing", () => {
    const empty = createTraceLearningTrend([], { generatedAt: "2026-06-14T00:00:00.000Z" });
    expect(empty).toMatchObject({ groups: [], sourceTraceIds: [], eventCount: 0, candidateEvents: 0, repeatedGroups: 0, criticalGroups: 0 });
  });
});
