import { describe, expect, it } from "vitest";
import {
  OMEGA_QUALITY_GATED_EVALUATOR_PROTOCOL,
  complexityScore,
  createQualityGatedEvaluator,
  type FuzzGeneratorPort,
  type FuzzProbe,
  type SourceLoaderPort,
  type SpecCheckPort
} from "./quality-gated-evaluator.js";

/**
 * The capability under self-improvement: a `matchGlob`-style module. We use real source strings so the
 * loader actually `eval`s and invokes candidates — nothing is mocked at the "did it run" layer.
 */

// A CORRECT-AND-ROBUST candidate: filters by a literal extension suffix, fail-soft on non-arrays.
const ROBUST_SRC = `(() => ({
  matchGlob(pattern, paths) {
    if (!Array.isArray(paths)) return [];
    const ext = pattern.replace("*", "");
    const out = [];
    for (const p of paths) {
      if (typeof p === "string" && p.endsWith(ext)) out.push(p);
    }
    return out;
  }
}))`;

// A CORRECT-BUT-FRAGILE candidate: passes the SAME fixed spec, but assumes paths is always an array
// and every element is a string. It throws on null paths and on non-string elements (adversarial edges).
const FRAGILE_SRC = `(() => ({
  matchGlob(pattern, paths) {
    const ext = pattern.replace("*", "");
    return paths.filter((p) => p.endsWith(ext));
  }
}))`;

// A candidate that DROPS one spec check (returns the wrong subset) but is otherwise robust.
const WRONG_SRC = `(() => ({
  matchGlob(pattern, paths) {
    if (!Array.isArray(paths)) return [];
    return [];
  }
}))`;

// A candidate that fails to LOAD at all (syntax garbage).
const BROKEN_SRC = `this is not ( a valid module`;

const loader: SourceLoaderPort = {
  load(source) {
    const f = eval("(" + source + ")");
    const m = typeof f === "function" ? f() : f;
    if (!m || typeof m !== "object") throw new Error("no api");
    return m;
  }
};

// The FIXED spec battery. Both ROBUST and FRAGILE pass all of these (only nice inputs).
const spec: SpecCheckPort = {
  run(module) {
    const m = module as { matchGlob(pattern: string, paths: unknown): unknown };
    let passing = 0;
    let total = 0;
    const eq = (a: unknown, b: unknown[]): boolean =>
      Array.isArray(a) && JSON.stringify(a) === JSON.stringify(b);
    const check = (cond: boolean): void => {
      total += 1;
      if (cond) passing += 1;
    };
    try {
      check(eq(m.matchGlob("*.ts", ["a.ts", "b.js", "c.ts"]), ["a.ts", "c.ts"]));
      check(eq(m.matchGlob("*.js", ["a.ts", "b.js"]), ["b.js"]));
      check(eq(m.matchGlob("*.md", ["readme.md"]), ["readme.md"]));
    } catch {
      // spec throwing for a candidate counts as those checks not passing
    }
    return { passing, total };
  }
};

// The ADVERSARIAL battery — edges the fixed spec never probes. The fragile candidate throws on these.
const fuzz: FuzzGeneratorPort = {
  generate(): readonly FuzzProbe[] {
    return [
      {
        id: "null-paths",
        invoke: (module) =>
          (module as { matchGlob(p: string, x: unknown): unknown }).matchGlob("*.ts", null),
        invariant: (o) => Array.isArray(o)
      },
      {
        id: "non-string-elems",
        invoke: (module) =>
          (module as { matchGlob(p: string, x: unknown): unknown }).matchGlob("*.ts", [null, 1, {}]),
        invariant: (o) => Array.isArray(o)
      },
      {
        id: "empty-paths",
        invoke: (module) =>
          (module as { matchGlob(p: string, x: unknown): unknown }).matchGlob("*.ts", []),
        invariant: (o) => Array.isArray(o) && (o as unknown[]).length === 0
      },
      {
        id: "huge",
        invoke: (module) =>
          (module as { matchGlob(p: string, x: unknown): unknown }).matchGlob(
            "*.ts",
            Array(5000).fill("x.ts")
          ),
        invariant: (o) => Array.isArray(o) && (o as unknown[]).length === 5000
      }
    ];
  }
};

describe("createQualityGatedEvaluator", () => {
  const evaluator = createQualityGatedEvaluator({ loader, spec, fuzz });

  it("exposes the protocol id", () => {
    expect(OMEGA_QUALITY_GATED_EVALUATOR_PROTOCOL).toBe("omega-quality-gated-evaluator/v0");
  });

  it("scores a CORRECT-BUT-FRAGILE candidate STRICTLY LOWER than a CORRECT-AND-ROBUST one", async () => {
    const robust = await evaluator.evaluate(ROBUST_SRC);
    const fragile = await evaluator.evaluate(FRAGILE_SRC);

    // Both meet the correctness gate, so both "pass" — but fitness must discriminate on robustness.
    expect(robust.passes).toBe(true);
    expect(fragile.passes).toBe(true);

    // The discrimination proof: the gaming hole is closed.
    expect(fragile.fitness).toBeLessThan(robust.fitness);

    // Concretely: robust survives all probes (~0.999); fragile throws on null + non-string (2/4).
    expect(robust.fitness).toBeGreaterThan(0.99);
    expect(fragile.fitness).toBeGreaterThanOrEqual(0.5);
    expect(fragile.fitness).toBeLessThan(0.8);

    const robustDetail = await evaluator.evaluateDetailed(ROBUST_SRC);
    const fragileDetail = await evaluator.evaluateDetailed(FRAGILE_SRC);
    expect(robustDetail.robustness).toBe(1);
    expect(fragileDetail.robustness).toBe(0.5);
    expect(fragileDetail.failedProbes).toContain("null-paths");
    expect(fragileDetail.failedProbes).toContain("non-string-elems");
  });

  it("under the RSI adoption rule, the robust candidate wins over the fragile incumbent", async () => {
    // improveOwnSource adopts when `passes && fitness > prior`. With fragile as the prior, the robust
    // candidate must out-score it so RSI would adopt the robust replacement.
    const prior = await evaluator.evaluate(FRAGILE_SRC);
    const candidate = await evaluator.evaluate(ROBUST_SRC);
    const wouldAdopt = candidate.passes && candidate.fitness > prior.fitness;
    expect(wouldAdopt).toBe(true);
  });

  it("rejects a candidate that fails the correctness gate (drops a spec check): fitness < 0.5, passes:false", async () => {
    const result = await evaluator.evaluate(WRONG_SRC);
    expect(result.passes).toBe(false);
    expect(result.fitness).toBeLessThan(0.5);

    const detail = await evaluator.evaluateDetailed(WRONG_SRC);
    expect(detail.loaded).toBe(true);
    expect(detail.correctness).toBeLessThan(1);
    // A correct candidate (even fragile) outranks a wrong-but-robust one — correctness is untradeable.
    const fragile = await evaluator.evaluate(FRAGILE_SRC);
    expect(result.fitness).toBeLessThan(fragile.fitness);
  });

  it("returns {passes:false, fitness:0} for a candidate that fails to load (fail-soft, never throws)", async () => {
    const result = await evaluator.evaluate(BROKEN_SRC);
    expect(result.passes).toBe(false);
    expect(result.fitness).toBe(0);

    const detail = await evaluator.evaluateDetailed(BROKEN_SRC);
    expect(detail.loaded).toBe(false);
    expect(detail.fuzzTotal).toBe(0);
  });

  it("is deterministic: two evaluations of the same source are byte-identical breakdowns", async () => {
    const a = await evaluator.evaluateDetailed(ROBUST_SRC);
    const b = await evaluator.evaluateDetailed(ROBUST_SRC);
    expect(a).toEqual(b);
    expect(a.fitness).toBe(b.fitness);
  });

  it("never throws even when the loader/spec/fuzz ports themselves throw", async () => {
    const hostile = createQualityGatedEvaluator({
      loader: {
        load() {
          throw new Error("loader exploded");
        }
      },
      spec: {
        run() {
          throw new Error("spec exploded");
        }
      },
      fuzz: {
        generate() {
          throw new Error("fuzz exploded");
        }
      }
    });
    const result = await hostile.evaluate("(() => ({}))");
    expect(result).toEqual({ passes: false, fitness: 0 });
  });

  it("complexity score is deterministic and favors smaller / shallower source", () => {
    const small = complexityScore("(()=>({a:1}))", 4000);
    const big = complexityScore("x".repeat(8000), 4000);
    expect(small).toBeGreaterThan(big);
    expect(complexityScore(ROBUST_SRC, 4000)).toBe(complexityScore(ROBUST_SRC, 4000));
  });

  it("complexity only ever breaks ties: it cannot overturn a one-probe robustness difference", async () => {
    // Two correct candidates differing by exactly one surviving probe must differ by more than the
    // entire complexity epsilon band, so size can never flip a robustness ranking.
    const robustDetail = await evaluator.evaluateDetailed(ROBUST_SRC);
    const fragileDetail = await evaluator.evaluateDetailed(FRAGILE_SRC);
    const robustnessGap = robustDetail.fitness - fragileDetail.fitness;
    expect(robustnessGap).toBeGreaterThan(1e-3);
  });
});
