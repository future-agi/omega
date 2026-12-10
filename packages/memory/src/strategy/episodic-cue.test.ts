import { describe, expect, it } from "vitest";
import { searchMemoryRecords } from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy } from "../types.js";
import { classifyMemoryQueryShape } from "./classify.js";
import { explainMemoryRetrievalPlan, planMemoryRetrieval } from "./plan.js";
import { DEFAULT_COVERAGE_POOL, DEFAULT_COVERAGE_WEIGHT, MEMORY_RETRIEVAL_STRATEGIES } from "./types.js";

// Synthetic contract examples only; these are not benchmark questions or accuracy evidence.
const EPISODES = [
  { text: "What happened when we met?", cue: "what happened when", temporal: 1.1, matched: ["temporal:when"], margin: 0.1 },
  { text: "What happened during the review?", cue: "during a past episode", temporal: 0, matched: [], margin: 1 },
  { text: "Remember the time we solved it?", cue: "the time we", temporal: 0, matched: [], margin: 1 },
  { text: "What did we decide last session?", cue: "last session", temporal: 0.8, matched: ["temporal:ordering"], margin: 0.2 }
] as const;
const ON = { episodicContext: true } as const;
const NOW = "2026-01-01T12:00:00.000Z";

function record(id: string, kind: MemoryRecord["kind"], workspaceId = "episode-a"): MemoryRecord {
  return {
    id, kind, scope: "workspace", workspaceId,
    content: "During the review we decided to retry the import.",
    tags: [], importance: 0.5, createdAt: NOW, updatedAt: NOW
  };
}

const RECORDS = [
  record("semantic", "semantic"),
  record("episodic", "episodic"),
  record("untyped", undefined),
  record("other-tenant", "episodic", "episode-b")
];
const QUERY: MemoryQuery = {
  text: EPISODES[1].text, scopes: ["workspace"], workspaceId: "episode-a", now: NOW, limit: 20
};

describe("opt-in episodic-context cue", () => {
  it("cue phrases classify to the episodic plan when the option is on", () => {
    for (const { text, cue } of EPISODES) {
      const baseline = classifyMemoryQueryShape(text);
      const classification = classifyMemoryQueryShape(text, ON);
      expect(classification.context).toBe("episodic");
      expect(classification.matched).toContain(`episodic-context:${cue}`);
      // Context refines the selected law: it does not erase temporal/aggregate evidence.
      expect(classification.strategy).toBe(baseline.strategy);
      expect(classification.signals).toStrictEqual(baseline.signals);
      expect(classification.margin).toBe(baseline.margin);
      const plan = planMemoryRetrieval(text, ON, "auto");
      expect(plan.classification).toStrictEqual(classification);
      expect(plan.policy.kindBoosts?.episodic).toBeGreaterThan(0);
      expect(plan.coverage).toStrictEqual({ weight: DEFAULT_COVERAGE_WEIGHT, poolSize: DEFAULT_COVERAGE_POOL });
    }
    for (const text of [
      "WHAT HAPPENED WHEN we met?",
      "During the review, what did we decide?",
      "What happened during\nthe review?",
      "Remember the time\twe solved it?",
      "What did we decide LAST SESSION?",
      "During the last session, what happened?",
      "What did we discuss during onboarding yesterday?",
      "What happened when we last met?",
      "Remember the time we agreed on a retry?",
      "Remind me what happened last session.",
      "Recall the time we were testing the import."
    ]) {
      expect(classifyMemoryQueryShape(text, ON).context).toBe("episodic");
    }
  });

  it("the same queries with the option off are unchanged", () => {
    for (const { text, temporal, matched, margin } of EPISODES) {
      // Literal pre-change verdicts prevent a new default from agreeing only with itself.
      const classification = {
        strategy: temporal > 1 ? "temporal" : "focused",
        signals: { focused: 1, entity: 0, relational: 0, temporal, aggregate: 0 },
        matched, margin
      };
      const policy = temporal > 1 ? { recencyWeight: 2, keywordWeight: 1.4, entityWeight: 2.6 } : {};
      const baseline = {
        protocol: "omega-memory-strategy/v0", strategy: classification.strategy, selection: "auto",
        classification, policy
      };
      expect(JSON.stringify(classifyMemoryQueryShape(text))).toBe(JSON.stringify(classification));
      expect(classifyMemoryQueryShape(text, { episodicContext: false })).toStrictEqual(classification);
      expect(classifyMemoryQueryShape(text, { episodicContext: undefined })).toStrictEqual(classification);
      expect(JSON.stringify(planMemoryRetrieval(text, {}, "auto"))).toBe(JSON.stringify(baseline));
      expect(JSON.stringify(planMemoryRetrieval(text, { episodicContext: false }, "auto"))).toBe(
        JSON.stringify({ ...baseline, policy: { ...policy, episodicContext: false } })
      );
    }
  });

  it("non-episodic queries are unchanged either way", () => {
    for (const text of [
      "", "???", "Find the invoice", "Who is Morgan?", "How many entries are there?",
      "When is the next review?", "Compare the relation between cedar and pine",
      "What should we do during the next session?", "What usually happens during a review?",
      "What is the time we will meet?", "What did we decide last sessional review?"
    ]) {
      const classification = classifyMemoryQueryShape(text);
      expect(classifyMemoryQueryShape(text, ON)).toStrictEqual(classification);
      const baseline = planMemoryRetrieval(text, {}, "auto");
      for (const episodicContext of [true, false]) {
        expect(planMemoryRetrieval(text, { episodicContext }, "auto")).toStrictEqual({
          ...baseline, policy: { ...baseline.policy, episodicContext }
        });
      }
    }
  });

  it("the plan's weights favour episodic records", () => {
    const policy = Object.freeze({ mode: "hybrid" as const, ...ON });
    const plan = planMemoryRetrieval(EPISODES[1].text, policy, "auto");
    const boost = plan.policy.kindBoosts?.episodic ?? 0;
    expect(boost).toBeGreaterThan(0);
    for (const kind of ["working", "semantic", "procedural", "preference"] as const) {
      expect(boost).toBeGreaterThan(plan.policy.kindBoosts?.[kind] ?? 0);
    }
    expect(plan.policy.mode).toBe("hybrid");
    expect(policy).toStrictEqual({ mode: "hybrid", episodicContext: true });
    for (const key of ["scopes", "kinds", "workspaceId", "orgId", "ownerId", "asOf", "sessionId"]) {
      expect(Object.hasOwn(plan, key)).toBe(false);
      expect(Object.hasOwn(plan.policy, key)).toBe(false);
    }
  });

  it("keeps explicit caller weights and pinned strategies above the episodic refinement", () => {
    for (const kindBoosts of [{ episodic: 0 }, { semantic: 5 }, {}]) {
      const policy = { ...ON, kindBoosts, recencyWeight: 9 };
      const plan = planMemoryRetrieval(EPISODES[0].text, policy, "auto");
      expect(plan.policy.kindBoosts).toStrictEqual(kindBoosts);
      expect(plan.policy.recencyWeight).toBe(9);
    }
    for (const strategy of MEMORY_RETRIEVAL_STRATEGIES) {
      const baseline = planMemoryRetrieval(EPISODES[1].text, {}, strategy);
      const pinned = planMemoryRetrieval(EPISODES[1].text, ON, strategy);
      expect(pinned.strategy).toBe(strategy);
      expect(pinned.selection).toBe("pinned");
      expect(pinned.policy).toStrictEqual({ ...baseline.policy, ...ON });
      expect(pinned.coverage).toStrictEqual(baseline.coverage);
    }
  });

  it("does not let an undefined kind map erase the episodic override", () => {
    const plan = planMemoryRetrieval(EPISODES[1].text, { ...ON, kindBoosts: undefined }, "auto");
    expect(plan.policy.kindBoosts?.episodic).toBeGreaterThan(0);
  });

  it("serializes the episodic cue and explains it without changing the strategy vocabulary", () => {
    const text = EPISODES[1].text;
    const policy: MemoryRetrievalPolicy = JSON.parse(JSON.stringify({ mode: "hybrid", ...ON }));
    const plan = planMemoryRetrieval(text, policy, "auto");
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    expect(plan.classification.context).toBe("episodic");
    expect(explainMemoryRetrievalPlan(plan)).toContain("episodic-context:during a past episode");
    expect(MEMORY_RETRIEVAL_STRATEGIES).toStrictEqual(["focused", "entity", "relational", "temporal", "aggregate"]);
  });

  it("requires boolean true and accepts a null-prototype option object", () => {
    const text = EPISODES[1].text;
    const baseline = classifyMemoryQueryShape(text);
    for (const value of [false, undefined, null, 1, "true"]) {
      const options = { episodicContext: value } as unknown as Pick<MemoryRetrievalPolicy, "episodicContext">;
      expect(classifyMemoryQueryShape(text, options)).toStrictEqual(baseline);
    }
    const options = Object.assign(Object.create(null), ON) as MemoryRetrievalPolicy;
    expect(classifyMemoryQueryShape(text, options).context).toBe("episodic");
  });
});

describe("episodic-context retrieval integration", () => {
  it("promotes episodic evidence through hybrid scoring without changing the admitted fixture set", () => {
    const baseline = searchMemoryRecords(RECORDS, { ...QUERY, retrieval: { mode: "hybrid" } });
    const results = searchMemoryRecords(RECORDS, { ...QUERY, retrieval: { mode: "hybrid", ...ON } });
    // Re-pinned: without the cue the two records tie, and a tie is no longer ordered by insertion order, so the
    // baseline does not say which of them leads. The cue is what lifts the episodic one above the tie.
    const tied = (id: string) => baseline.find((row) => row.record.id === id)?.score;
    expect(tied("episodic")).toBe(tied("semantic"));
    expect(results[0]?.record.id).toBe("episodic");
    expect(results[0]?.score).toBeGreaterThan(baseline.find((row) => row.record.id === "episodic")?.score ?? Infinity);
    expect(new Set(results.map((row) => row.record.id))).toStrictEqual(new Set(["semantic", "episodic", "untyped"]));
    expect(new Set(results.map((row) => row.record.id))).toStrictEqual(new Set(baseline.map((row) => row.record.id)));
    expect(results[0]?.strategy?.matched).toContain("episodic-context:during a past episode");
    expect(results[0]?.strategy?.why).toContain("episodic-context");
    expect(searchMemoryRecords(RECORDS, {
      ...QUERY, workspaceId: "episode-c", retrieval: { mode: "hybrid", ...ON }
    })).toStrictEqual([]);
  });

  it("keeps result bytes unchanged when disabled, irrelevant, pinned, or strategy is off", () => {
    for (const text of EPISODES.map((entry) => entry.text)) {
      const baseline = searchMemoryRecords(RECORDS, { ...QUERY, text, retrieval: { mode: "hybrid" } });
      const disabled = searchMemoryRecords(RECORDS, {
        ...QUERY, text, retrieval: { mode: "hybrid", episodicContext: false }
      });
      expect(JSON.stringify(disabled)).toBe(JSON.stringify(baseline));
    }
    for (const strategy of ["off", "focused"] as const) {
      const baseline = searchMemoryRecords(RECORDS, { ...QUERY, retrieval: { mode: "hybrid", strategy } });
      const enabled = searchMemoryRecords(RECORDS, { ...QUERY, retrieval: { mode: "hybrid", strategy, ...ON } });
      // Pinned results can explain what auto would do; their scores and ordering must remain pinned.
      expect(enabled.map((row) => [row.record.id, row.score])).toStrictEqual(
        baseline.map((row) => [row.record.id, row.score])
      );
      if (strategy === "off") expect(JSON.stringify(enabled)).toBe(JSON.stringify(baseline));
    }
    const text = "Find the review";
    const baseline = searchMemoryRecords(RECORDS, { ...QUERY, text, retrieval: { mode: "hybrid" } });
    const enabled = searchMemoryRecords(RECORDS, { ...QUERY, text, retrieval: { mode: "hybrid", ...ON } });
    expect(JSON.stringify(enabled)).toBe(JSON.stringify(baseline));
  });
});
