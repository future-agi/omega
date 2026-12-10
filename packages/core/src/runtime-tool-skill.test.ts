/**
 * Runtime tool-skill adapter tests (`omega-runtime-tool-skill/v0`).
 *
 * Every assertion is FALSIFIABLE against the load-bearing adapter claims:
 *   - COMPOUNDING CAUTION: after several failures of toolX, recall surfaces a
 *     concrete "[TOOL-SKILL] ... tends to FAIL" caution naming the tool.
 *   - COMPOUNDING CONFIDENCE: after several successes, recall surfaces a
 *     "[TOOL-SKILL] ... is RELIABLE" confidence note instead.
 *   - THIN-EVIDENCE GATE: below minObservationsForHint there is NO hint (no
 *     nagging on one data point), and the tool is not even in recalledFor.
 *   - DECISIVENESS: when both a failing and a mastered tool are candidates, the
 *     CAUTION wins (a likely-failing tool is the most valuable thing to warn on).
 *   - CONTRAST DISTILLATION: a genuine fail→success pair mints a learned "fix"
 *     surfaced inside the caution text.
 *   - DETERMINISM: two instances with identical options + identical observe
 *     sequence return toEqual recall results.
 *   - FAIL-SOFT: pathological inputs never throw out of the public methods.
 *   - masteryMean pure boundary helper.
 */

import { describe, expect, it } from "vitest";
import {
  OMEGA_RUNTIME_TOOL_SKILL_PROTOCOL,
  RuntimeToolSkill,
  masteryMean,
  defaultToolSkillEmbedder,
  renderToolSkillSummary,
  type RuntimeToolSkillOptions,
  type ToolOutcomeInput
} from "./runtime-tool-skill.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseOptions(overrides: Partial<RuntimeToolSkillOptions> = {}): RuntimeToolSkillOptions {
  return {
    minObservationsForHint: 3,
    injectedClock: () => 0,
    injectedId: () => "rts-fixed",
    ...overrides
  };
}

function fail(toolName: string, turn: number, argsKey = "bad-args"): ToolOutcomeInput {
  return { toolName, ok: false, argsKey, turn };
}

function ok(toolName: string, turn: number, argsKey = "good-args"): ToolOutcomeInput {
  return { toolName, ok: true, argsKey, turn };
}

// ---------------------------------------------------------------------------
// Protocol identity
// ---------------------------------------------------------------------------

describe("OMEGA_RUNTIME_TOOL_SKILL_PROTOCOL", () => {
  it("is the pinned v0 protocol string", () => {
    expect(OMEGA_RUNTIME_TOOL_SKILL_PROTOCOL).toBe("omega-runtime-tool-skill/v0");
  });
});

// ---------------------------------------------------------------------------
// Compounding caution after repeated failures
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — repeated failures surface a caution", () => {
  it("after several failures of toolX, recall yields a [TOOL-SKILL] caution naming the tool", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    for (let t = 1; t <= 5; t += 1) {
      rts.observeToolOutcome(fail("toolX", t));
    }
    const r = rts.recall({ candidateTools: ["toolX"], turn: 6 });

    // KEY: the tool had enough signal to be considered.
    expect(r.recalledFor).toContain("toolX");
    // KEY: a concrete, actionable caution that names the tool.
    expect(r.hint).toContain("[TOOL-SKILL]");
    expect(r.hint).toContain("toolX");
    expect(r.hint).toContain("tends to FAIL");
    // KEY: observations actually compounded.
    expect(rts.observations).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Compounding confidence after repeated successes
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — repeated successes surface confidence", () => {
  it("after several successes, recall yields a RELIABLE confidence note (not a caution)", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    for (let t = 1; t <= 6; t += 1) {
      rts.observeToolOutcome(ok("toolY", t));
    }
    const r = rts.recall({ candidateTools: ["toolY"], turn: 7 });

    expect(r.recalledFor).toContain("toolY");
    // KEY: a confidence note, NOT a caution.
    expect(r.hint).toContain("[TOOL-SKILL]");
    expect(r.hint).toContain("is RELIABLE");
    expect(r.hint).not.toContain("tends to FAIL");
    // KEY: it surfaces the proven recipe (the args that worked).
    expect(r.hint).toContain("good-args");
    // KEY: repeated byte-identical successes ran the engine's compile() pass and
    // surfaced the ACT-R recipe in the FULL RecallPacket, not just the one-line hint.
    expect(r.packet?.recipes).toHaveLength(1);
    expect(r.packet?.recipes[0]?.steps[0]?.argTemplate).toEqual({ argsKey: "good-args" });
  });
});

// ---------------------------------------------------------------------------
// Thin-evidence gate
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — thin evidence gate", () => {
  it("below minObservationsForHint there is no hint and the tool is not recalled", () => {
    const rts = new RuntimeToolSkill(baseOptions({ minObservationsForHint: 3 }));
    rts.observeToolOutcome(fail("toolZ", 1)); // only ONE observation
    const r = rts.recall({ candidateTools: ["toolZ"], turn: 2 });

    // KEY: one data point is not enough to nag about.
    expect(r.hint).toBeUndefined();
    expect(r.recalledFor).not.toContain("toolZ");
    expect(r.recalledFor).toHaveLength(0);
  });

  it("an unseen candidate tool yields no hint and is not recalled", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    for (let t = 1; t <= 4; t += 1) rts.observeToolOutcome(fail("seen", t));
    const r = rts.recall({ candidateTools: ["never-seen"], turn: 5 });
    // KEY: a tool we have zero data on contributes nothing.
    expect(r.hint).toBeUndefined();
    expect(r.recalledFor).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Decisiveness: caution beats confidence
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — caution outranks confidence", () => {
  it("when a failing and a mastered tool are both candidates, the CAUTION wins", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    for (let t = 1; t <= 5; t += 1) rts.observeToolOutcome(fail("flaky", t));
    for (let t = 6; t <= 11; t += 1) rts.observeToolOutcome(ok("solid", t));

    const r = rts.recall({ candidateTools: ["solid", "flaky"], turn: 12 });

    // KEY: both have enough signal...
    expect(r.recalledFor).toContain("flaky");
    expect(r.recalledFor).toContain("solid");
    // KEY: ...but the failing tool is the most valuable thing to warn about.
    expect(r.hint).toContain("flaky");
    expect(r.hint).toContain("tends to FAIL");
    expect(r.hint).not.toContain("is RELIABLE");
  });
});

// ---------------------------------------------------------------------------
// Contrast distillation: a learned fix from a genuine fail→success pair
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — distills a fix from a fail→success contrast", () => {
  it("a failure followed by a success mints a learned fix surfaced in the caution", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    // Genuine contrast: fail with bad args, then succeed with corrected args.
    rts.observeToolOutcome(fail("api_call", 1, "missing-auth"));
    rts.observeToolOutcome(ok("api_call", 2, "with-auth-header"));
    // Keep the posterior in the caution band with more failures so a hint fires.
    rts.observeToolOutcome(fail("api_call", 3, "missing-auth"));
    rts.observeToolOutcome(fail("api_call", 4, "missing-auth"));

    const r = rts.recall({ candidateTools: ["api_call"], turn: 5 });

    expect(r.hint).toContain("[TOOL-SKILL]");
    expect(r.hint).toContain("tends to FAIL");
    // KEY: the distilled engine hint (a real pitfall citing the corrected args)
    // is woven into the caution as a "Learned fix".
    expect(r.hint).toContain("Learned fix");
    expect(r.hint).toContain("with-auth-header");
  });
});

// ---------------------------------------------------------------------------
// Engine reinforcement: recalled hints compound from later real outcomes
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — recalled engine hints are reinforced by outcomes", () => {
  it("reinforces the recalled hint posterior so next recall confidence changes across fail→success outcomes", () => {
    const rts = new RuntimeToolSkill(baseOptions({ minObservationsForHint: 1 }));

    // Seed a genuine fail→success contrast so recall has a real engine hint id.
    rts.observeToolOutcome({
      toolName: "api_call",
      ok: false,
      argsKey: "missing-auth",
      turn: 1,
      scenario: "fetch private account",
      args: { endpoint: "/account" },
      failureReason: "missing auth",
      defect: "missing"
    });
    rts.observeToolOutcome({
      toolName: "api_call",
      ok: true,
      argsKey: "with-auth-header",
      turn: 2,
      scenario: "fetch private account",
      args: { endpoint: "/account", header: "Authorization" },
      correctedArgs: { endpoint: "/account", header: "Authorization" }
    });

    const initial = rts.recall({ candidateTools: ["api_call"], turn: 3 });
    const initialConfidence = initial.packet!.highlights[0]!.confidence;
    const initialMean = masteryMean(initialConfidence.alpha, initialConfidence.beta);
    expect(initialConfidence).toEqual({ alpha: 1, beta: 1 });

    // The surfaced hint is now "used" and fails; observeToolOutcome must call the
    // engine's reinforce(..., ok=false), so the NEXT recall has a lower computed mean.
    rts.observeToolOutcome({
      toolName: "api_call",
      ok: false,
      argsKey: "missing-auth",
      turn: 3,
      scenario: "fetch private account",
      args: { endpoint: "/account" },
      failureReason: "missing auth",
      defect: "missing"
    });
    const afterFailure = rts.recall({ candidateTools: ["api_call"], turn: 4 });
    const failedConfidence = afterFailure.packet!.highlights[0]!.confidence;
    const failedMean = masteryMean(failedConfidence.alpha, failedConfidence.beta);
    expect(failedConfidence).toEqual({ alpha: 1, beta: 2 });
    expect(failedMean).toBeLessThan(initialMean);

    // The same recalled hint is then followed by a success; reinforce(..., ok=true)
    // must raise alpha, making the NEXT recall measurably more confident.
    rts.observeToolOutcome({
      toolName: "api_call",
      ok: true,
      argsKey: "with-auth-header",
      turn: 4,
      scenario: "fetch private account",
      args: { endpoint: "/account", header: "Authorization" },
      correctedArgs: { endpoint: "/account", header: "Authorization" }
    });
    const afterSuccess = rts.recall({ candidateTools: ["api_call"], turn: 5 });
    const succeededConfidence = afterSuccess.packet!.highlights[0]!.confidence;
    const succeededMean = masteryMean(succeededConfidence.alpha, succeededConfidence.beta);
    expect(succeededConfidence).toEqual({ alpha: 2, beta: 2 });
    expect(succeededMean).toBeGreaterThan(failedMean);
    expect(afterSuccess.packet?.argPriors.header?.samples).toContain("Authorization");
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — determinism", () => {
  it("identical options + observe sequence return toEqual recall results", () => {
    const seq: ToolOutcomeInput[] = [
      fail("t1", 1, "a"),
      ok("t1", 2, "b"),
      fail("t1", 3, "a"),
      ok("t2", 4, "c"),
      ok("t2", 5, "c"),
      ok("t2", 6, "c"),
      fail("t1", 7, "a")
    ];

    const a = new RuntimeToolSkill(baseOptions());
    const b = new RuntimeToolSkill(baseOptions());
    for (const ev of seq) {
      a.observeToolOutcome(ev);
      b.observeToolOutcome(ev);
    }
    const ra = a.recall({ candidateTools: ["t1", "t2"], turn: 8 });
    const rb = b.recall({ candidateTools: ["t1", "t2"], turn: 8 });

    // KEY: identical recall result objects.
    expect(ra).toEqual(rb);
    expect(a.observations).toBe(b.observations);
    expect(a.observations).toBe(seq.length);
  });

  it("cautionsOnly suppresses positive reliability hints while preserving failure cautions", () => {
    const skill = new RuntimeToolSkill({ ...baseOptions(), cautionsOnly: true });
    for (let i = 1; i <= 5; i += 1) skill.observeToolOutcome(ok("shell", i, "a"));
    const healthy = skill.recall({ candidateTools: ["shell"], turn: 6 });
    expect(healthy.hint).toBeUndefined();

    for (let i = 6; i <= 10; i += 1) skill.observeToolOutcome(fail("flaky", i, "b"));
    const failing = skill.recall({ candidateTools: ["shell", "flaky"], turn: 11 });
    expect(failing.hint).toContain("[TOOL-SKILL] \"flaky\" tends to FAIL");
  });
});

// ---------------------------------------------------------------------------
// masteryMean — pure boundary helper
// ---------------------------------------------------------------------------

describe("masteryMean", () => {
  it("returns the Beta posterior mean and a neutral 0.5 on a degenerate denom", () => {
    // KEY: all-success posterior (1+5, 1) is high.
    expect(masteryMean(6, 1)).toBeCloseTo(6 / 7, 10);
    // KEY: all-failure posterior (1, 1+5) is low.
    expect(masteryMean(1, 6)).toBeCloseTo(1 / 7, 10);
    // KEY: uniform prior is exactly neutral.
    expect(masteryMean(1, 1)).toBe(0.5);
    // KEY: degenerate denom does not produce NaN/Infinity.
    expect(masteryMean(0, 0)).toBe(0.5);
  });
});

// ---------------------------------------------------------------------------
// defaultToolSkillEmbedder — deterministic & discriminating
// ---------------------------------------------------------------------------

describe("defaultToolSkillEmbedder", () => {
  it("is deterministic for identical text and discriminates different text", () => {
    const e = defaultToolSkillEmbedder();
    const a1 = e.embed("using grep");
    const a2 = e.embed("using grep");
    const c = e.embed("using write");
    // KEY: byte-identical for the same input.
    expect(a1).toEqual(a2);
    // KEY: distinct inputs differ (so the engine's dedup is meaningful).
    expect(a1).not.toEqual(c);
  });
});

// ---------------------------------------------------------------------------
// Fail-soft robustness
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill — fail-soft", () => {
  it("never throws on pathological inputs and returns well-formed results", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    const huge = "x".repeat(10000);
    expect(() => rts.observeToolOutcome({ toolName: huge, ok: false, argsKey: "✓🚀∑(λ)", turn: -3 })).not.toThrow();
    expect(() => rts.observeToolOutcome({ toolName: "", ok: true, argsKey: "", turn: 0 })).not.toThrow();
    let r: ReturnType<RuntimeToolSkill["recall"]> | undefined;
    expect(() => {
      r = rts.recall({ candidateTools: [huge, "", "missing"], turn: 1 });
    }).not.toThrow();
    // KEY: a well-formed result with an array recalledFor is always returned.
    expect(Array.isArray(r!.recalledFor)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Legible mastery summary — what a /skills chat view renders
// ---------------------------------------------------------------------------

describe("RuntimeToolSkill.summary — legible per-tool mastery", () => {
  it("reports per-tool Beta means, observation counts, and a renderable block", () => {
    const rts = new RuntimeToolSkill(baseOptions());

    // A heavily-USED, mostly-succeeding tool (10 ✓ / 2 ✗) → high mastery.
    for (let t = 1; t <= 10; t += 1) rts.observeToolOutcome(ok("bash", t));
    rts.observeToolOutcome(fail("bash", 11));
    rts.observeToolOutcome(fail("bash", 12));

    // A mostly-FAILING tool (1 ✓ / 7 ✗) → low mastery.
    rts.observeToolOutcome(ok("flaky_fetch", 13));
    for (let t = 14; t <= 20; t += 1) rts.observeToolOutcome(fail("flaky_fetch", t));

    const s = rts.summary();

    // KEY: total observations across all tools is the sum of every outcome.
    expect(s.observations).toBe(20);

    // KEY: both tools appear, and the most-used (bash, 12 obs) sorts before the
    // less-used (flaky_fetch, 8 obs).
    expect(s.tools.map((t) => t.tool)).toEqual(["bash", "flaky_fetch"]);

    const bash = s.tools.find((t) => t.tool === "bash")!;
    const flaky = s.tools.find((t) => t.tool === "flaky_fetch")!;

    // KEY: the high-success tool's Beta-mean mastery is high (> 0.7); the
    // high-failure tool's is low (< 0.5). These are the load-bearing numbers.
    expect(bash.mastery).toBeGreaterThan(0.7);
    expect(bash.mastery).toBeCloseTo(11 / 14, 10); // (1+10)/(1+10 + 1+2)
    expect(flaky.mastery).toBeLessThan(0.5);
    expect(flaky.mastery).toBeCloseTo(2 / 10, 10); // (1+1)/(1+1 + 1+7)

    // KEY: raw observed successes/failures (Beta minus the (1,1) prior) are exact.
    expect(bash.successes).toBe(10);
    expect(bash.failures).toBe(2);
    expect(flaky.successes).toBe(1);
    expect(flaky.failures).toBe(7);

    // KEY: the rendered block names every tool and carries a mastery number.
    const rendered = renderToolSkillSummary(s);
    expect(rendered).toContain("bash");
    expect(rendered).toContain("flaky_fetch");
    expect(rendered).toContain(bash.mastery.toFixed(2)); // a concrete mastery number
    expect(rendered).toContain("✓");
  });

  it("surfaces a learned recipe line for a tool with a distilled fail→success contrast", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    // Genuine contrast feeds a distilled engine hint.
    rts.observeToolOutcome(fail("api_call", 1, "missing-auth"));
    rts.observeToolOutcome(ok("api_call", 2, "with-auth-header"));
    rts.observeToolOutcome(fail("api_call", 3, "missing-auth"));

    const s = rts.summary();
    const api = s.tools.find((t) => t.tool === "api_call")!;
    // KEY: the distilled pitfall/recipe is exposed in the readable summary.
    expect(api.recipes.length).toBeGreaterThan(0);
    expect(api.recipes[0]).toContain("with-auth-header");
    // KEY: at most 3 distilled lines are surfaced.
    expect(api.recipes.length).toBeLessThanOrEqual(3);
  });

  it("reports an 'improving' trend when recent outcomes flip from failing to succeeding", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    // Older half: all failures. Newer half: all successes → improving.
    for (let t = 1; t <= 4; t += 1) rts.observeToolOutcome(fail("grower", t));
    for (let t = 5; t <= 8; t += 1) rts.observeToolOutcome(ok("grower", t));

    const grower = rts.summary().tools.find((t) => t.tool === "grower")!;
    // KEY: the user can SEE the agent getting better at this tool.
    expect(grower.trend).toBe("improving");

    // And the reverse direction reads as 'declining'.
    const rts2 = new RuntimeToolSkill(baseOptions());
    for (let t = 1; t <= 4; t += 1) rts2.observeToolOutcome(ok("decayer", t));
    for (let t = 5; t <= 8; t += 1) rts2.observeToolOutcome(fail("decayer", t));
    const decayer = rts2.summary().tools.find((t) => t.tool === "decayer")!;
    expect(decayer.trend).toBe("declining");

    // A single observation is too thin to call a direction.
    const rts3 = new RuntimeToolSkill(baseOptions());
    rts3.observeToolOutcome(ok("fresh", 1));
    expect(rts3.summary().tools.find((t) => t.tool === "fresh")!.trend).toBe("new");
  });

  it("an engine with no state returns an empty summary and the friendly empty render line", () => {
    const rts = new RuntimeToolSkill(baseOptions());
    const s = rts.summary();
    // KEY: empty-state contract is exactly {observations:0, tools:[]}.
    expect(s).toEqual({ observations: 0, tools: [] });
    // KEY: the empty render is a single friendly line.
    expect(renderToolSkillSummary(s)).toBe("No tool mastery learned yet.");
  });

  it("is deterministic: identical observe sequences produce toEqual summaries", () => {
    const seq: ToolOutcomeInput[] = [
      fail("t1", 1, "a"),
      ok("t1", 2, "b"),
      ok("t1", 3, "b"),
      ok("t2", 4, "c"),
      fail("t2", 5, "d")
    ];
    const a = new RuntimeToolSkill(baseOptions());
    const b = new RuntimeToolSkill(baseOptions());
    for (const ev of seq) {
      a.observeToolOutcome(ev);
      b.observeToolOutcome(ev);
    }
    expect(a.summary()).toEqual(b.summary());
    expect(renderToolSkillSummary(a.summary())).toBe(renderToolSkillSummary(b.summary()));
  });
});
