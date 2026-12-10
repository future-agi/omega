import { describe, expect, it } from "vitest";
import { classifyMemoryQueryShape, FOCUSED_BASELINE } from "./classify.js";
import { coverageRerank, type CoverageCandidate } from "./coverage.js";
import { explainMemoryRetrievalPlan, planMemoryRetrieval, RELATIONAL_GRAPH_DEPTH } from "./plan.js";
import { MEMORY_RETRIEVAL_STRATEGIES, type MemoryRetrievalStrategy } from "./types.js";

/**
 * Unit law for strategy selection and the coverage re-rank.
 *
 * Every query quoted below is a VERBATIM question from the benchmark corpora the lane is measured on
 * (LongMemEval `s`, LoCoMo 10), not an invented example. A classifier tested only on sentences its
 * author wrote is tested against its author's imagination.
 */

describe("classifyMemoryQueryShape", () => {
  it("routes LongMemEval multi-session counting questions to the aggregate law", () => {
    // These four are verbatim `multi-session` questions; the type scores recall_all@10 = 0.2479 with
    // the single composed law and carries 2.66 evidence items on average.
    const questions = [
      "How many items of clothing do I need to pick up or return from a store?",
      "How many projects have I led or am currently leading?",
      "How many different doctors did I visit?",
      "How much total money have I spent on bike-related expenses since the start of the year?"
    ];
    for (const question of questions) {
      expect(classifyMemoryQueryShape(question).strategy).toBe("aggregate");
    }
  });

  it("routes LoCoMo set-valued multi-hop questions away from the default law", () => {
    // Verbatim `multi-hop` questions. The type scores recall_all@10 = 0.0432 with the default law.
    // The assertion is deliberately NOT "these are relational": what matters is that a question
    // needing several records stops being ranked as if one record could answer it.
    const questions = [
      "What activities does Melanie partake in?",
      "What LGBTQ+ events has Caroline participated in?",
      "What books has Melanie read?",
      "What events has Caroline participated in to help children?"
    ];
    for (const question of questions) {
      const verdict = classifyMemoryQueryShape(question);
      expect(verdict.strategy).not.toBe("focused");
      // The load-bearing assertion: whatever the law is called, the question gets the coverage pass,
      // because needing several records is what these questions have in common.
      expect(planMemoryRetrieval(question, {}, "auto").coverage).toBeDefined();
    }
  });

  it("routes explicit WHEN questions to the temporal law", () => {
    // Verbatim LoCoMo `temporal` questions.
    expect(classifyMemoryQueryShape("When did Melanie paint a sunrise?").strategy).toBe("temporal");
    expect(classifyMemoryQueryShape("When did Caroline go to the LGBTQ support group?").strategy).toBe("temporal");
  });

  it("keeps the default law when no cue fires, so an unrecognised query is not re-ranked", () => {
    const verdict = classifyMemoryQueryShape("Melanie realised something important");
    expect(verdict.strategy).toBe("focused");
    expect(verdict.signals.focused).toBe(FOCUSED_BASELINE);
    expect(verdict.matched).toEqual([]);
  });

  it("is pure: the same text yields an identical verdict every time", () => {
    const text = "How many days passed between my visit to the museum and the exhibit?";
    expect(classifyMemoryQueryShape(text)).toStrictEqual(classifyMemoryQueryShape(text));
  });

  it("always reports a full signal vector, so a near-tie is visible rather than hidden", () => {
    const verdict = classifyMemoryQueryShape("How many weeks ago did I meet up with my aunt?");
    for (const strategy of MEMORY_RETRIEVAL_STRATEGIES) {
      expect(typeof verdict.signals[strategy]).toBe("number");
    }
    expect(verdict.matched.length).toBeGreaterThan(0);
  });

  it("does not fall over on empty or symbol-only text", () => {
    expect(classifyMemoryQueryShape("").strategy).toBe("focused");
    expect(classifyMemoryQueryShape("???  ---").strategy).toBe("focused");
  });
});

describe("planMemoryRetrieval", () => {
  it("layers the caller's explicit weight OVER the strategy's override", () => {
    // The governing rule: a strategy tunes defaults, it never overrides an instruction.
    const plan = planMemoryRetrieval("What books has Melanie read?", { entityWeight: 9 }, "auto");
    expect(plan.policy.entityWeight).toBe(9);
  });

  it("applies the strategy override when the caller named no weight", () => {
    const plan = planMemoryRetrieval("Who is Melanie?", {}, "entity");
    expect(plan.policy.entityWeight).toBeGreaterThan(2.4);
  });

  it("does not let an explicitly-undefined caller key erase an override", () => {
    const plan = planMemoryRetrieval("Who is Melanie?", { entityWeight: undefined }, "entity");
    expect(plan.policy.entityWeight).toBeGreaterThan(2.4);
  });

  it("pins a named strategy while still reporting what auto would have chosen", () => {
    const plan = planMemoryRetrieval("How many doctors did I visit?", {}, "temporal");
    expect(plan.strategy).toBe("temporal");
    expect(plan.selection).toBe("pinned");
    expect(plan.classification.strategy).toBe("aggregate");
    expect(explainMemoryRetrievalPlan(plan)).toContain("auto would have chosen");
  });

  it("gives the relational law deeper traversal, and gives no other law a depth override", () => {
    expect(planMemoryRetrieval("x", {}, "relational").graphDepth).toBe(RELATIONAL_GRAPH_DEPTH);
    for (const strategy of MEMORY_RETRIEVAL_STRATEGIES) {
      if (strategy !== "relational") {
        expect(planMemoryRetrieval("x", {}, strategy).graphDepth).toBeUndefined();
      }
    }
  });

  it("carries NO scope, tenancy or time-filter field — a plan cannot change visibility", () => {
    // The structural guarantee behind the tenancy test: there is nowhere in a plan to put a filter.
    for (const strategy of MEMORY_RETRIEVAL_STRATEGIES) {
      const plan = planMemoryRetrieval("How many doctors did I visit since March?", {}, strategy);
      const keys = new Set(Object.keys(plan));
      for (const forbidden of ["scopes", "workspaceId", "orgId", "ownerId", "asOf", "agentId", "sessionId"]) {
        expect(keys.has(forbidden)).toBe(false);
      }
      const policyKeys = new Set(Object.keys(plan.policy));
      for (const forbidden of ["scopes", "workspaceId", "orgId", "ownerId", "asOf"]) {
        expect(policyKeys.has(forbidden)).toBe(false);
      }
    }
  });

  it("explains itself in one readable sentence naming the cues that fired", () => {
    const plan = planMemoryRetrieval("How many different doctors did I visit?", {}, "auto");
    const why = explainMemoryRetrievalPlan(plan);
    expect(why).toContain('strategy "aggregate"');
    expect(why).toContain("how many");
  });
});

describe("coverageRerank", () => {
  const plan = { weight: 0.35, poolSize: 200 };
  const candidate = (id: string, score: number, text: string): CoverageCandidate => ({ id, score, text });

  it("returns a PERMUTATION: never adds, never drops", () => {
    const input = [
      candidate("a", 10, "the aurora borealis over Tromso"),
      candidate("b", 9, "the aurora again"),
      candidate("c", 8, "the fjord cruise in Bergen")
    ];
    const out = coverageRerank(input, "aurora fjord", plan);
    expect(out).toHaveLength(input.length);
    expect(new Set(out.map((entry) => entry.id))).toStrictEqual(new Set(["a", "b", "c"]));
  });

  it("promotes the record covering the UNCOVERED part of a two-part question", () => {
    // The measured defect in miniature: three near-tied records, two of which answer the same half.
    const input = [
      candidate("aurora-1", 10, "we watched the aurora for hours"),
      candidate("aurora-2", 9.8, "the aurora was bright again that night"),
      candidate("fjord-1", 9.5, "the fjord cruise left at dawn")
    ];
    const out = coverageRerank(input, "aurora and fjord", plan);
    // The property that matters is that the top TWO cover BOTH halves of the question, instead of
    // spending both slots on the half that scored loudest. Which of the two leads is not the point —
    // `recall_all@k` asks whether every evidence item is inside k, not in what order.
    expect(new Set(out.slice(0, 2).map((entry) => entry.id))).toStrictEqual(new Set(["aurora-1", "fjord-1"]));
    // The redundant record — the one covering only an already-covered term — is demoted to last.
    expect(out[2]?.id).toBe("aurora-2");
  });

  it("does NOT overturn a decisively stronger record", () => {
    // Coverage weight is 0.35, so a normalised-score gap wider than that cannot be closed by coverage.
    const input = [
      candidate("strong", 10, "aurora"),
      candidate("weak-but-broad", 4, "aurora fjord reindeer")
    ];
    const out = coverageRerank(input, "aurora fjord reindeer", plan);
    expect(out[0]?.id).toBe("strong");
  });

  it("ignores terms that every candidate carries, without a stopword list", () => {
    // "the" and "i" are in every record, so they carry ~zero inverse-document-frequency mass and
    // cannot earn a candidate a coverage bonus. Only "chandelier" can.
    const input = [
      candidate("a", 10, "the day I went out"),
      candidate("b", 9.9, "the day I came back"),
      candidate("c", 9.8, "the chandelier I received")
    ];
    const out = coverageRerank(input, "the day I received the chandelier", plan);
    expect(out[0]?.id).toBe("c");
  });

  it("is deterministic and stable on an exact tie", () => {
    const input = [candidate("a", 5, "same text"), candidate("b", 5, "same text")];
    const first = coverageRerank(input, "same text", plan).map((entry) => entry.id);
    expect(first).toEqual(["a", "b"]);
    expect(coverageRerank(input, "same text", plan).map((entry) => entry.id)).toEqual(first);
  });

  it("leaves everything past the bounded pool in its original order", () => {
    const input = Array.from({ length: 10 }, (_, index) => candidate(`r${index}`, 10 - index, `text ${index}`));
    const out = coverageRerank(input, "text", { weight: 0.35, poolSize: 3 });
    expect(out.slice(3).map((entry) => entry.id)).toEqual(["r3", "r4", "r5", "r6", "r7", "r8", "r9"]);
  });

  it("degrades to the input order when there is nothing to cover", () => {
    const input = [candidate("a", 5, "alpha"), candidate("b", 4, "beta")];
    expect(coverageRerank(input, "", plan)).toStrictEqual(input);
    expect(coverageRerank(input, "gamma delta", plan)).toStrictEqual(input);
    expect(coverageRerank([], "alpha", plan)).toStrictEqual([]);
  });

  it("degrades to the input order when every score is zero", () => {
    const input = [candidate("a", 0, "alpha"), candidate("b", 0, "beta")];
    expect(coverageRerank(input, "alpha beta", plan)).toStrictEqual(input);
  });
});

describe("the strategy set itself", () => {
  it("puts focused first, so a tie keeps today's ranking law", () => {
    expect(MEMORY_RETRIEVAL_STRATEGIES[0]).toBe("focused");
  });

  it("names every strategy exactly once", () => {
    const seen = new Set<MemoryRetrievalStrategy>(MEMORY_RETRIEVAL_STRATEGIES);
    expect(seen.size).toBe(MEMORY_RETRIEVAL_STRATEGIES.length);
  });
});
