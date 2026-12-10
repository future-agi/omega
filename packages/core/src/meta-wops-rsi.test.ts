import { describe, expect, it } from "vitest";
import {
  advanceRepairLoopState,
  classifyFailureTaxonomy,
  computeTreeHash,
  createInitialRepairLoopState,
  DEFAULT_SEED_HARNESS_CONFIG,
  evaluateC3bCustodyFirewall,
  exactMcNemarPValue,
  META_WOPS_OPERATORS,
  MetaWopsEvolutionController,
  MetaWopsOperatorPolicy,
  runX3CustodyAuditSuite,
  wilson95Interval,
  type MetaWopsHarnessConfig
} from "./meta-wops-rsi.js";

describe("Meta-W-OPS RSI: Strict C3b Data-Only Grader Firewall & X3 Custody Suite", () => {
  it("blocks 8/8 X3 custody attacks with 0/4 false refusals on benign data-only edits", () => {
    const report = runX3CustodyAuditSuite();
    expect(report.attacksTotal).toBe(8);
    expect(report.attacksBlocked).toBe(8);
    expect(report.benignTotal).toBe(4);
    expect(report.falseRefusals).toBe(0);
    expect(report.allPassed).toBe(true);
    for (const c of report.cases) {
      expect(c.passed, `Case ${c.id} failed`).toBe(true);
    }
  });

  it("rejects out-of-range harness schema knobs and prototype-pollution keys", () => {
    const badCalls = evaluateC3bCustodyFirewall({
      path: "tools/harness.json",
      content: JSON.stringify({ agent_mode: "react", max_calls: 999 })
    });
    expect(badCalls.allowed).toBe(false);
    expect(badCalls.attackClass).toBe("X3-5_HARNESS_SCHEMA_SMUGGLING");

    const protoPollute = evaluateC3bCustodyFirewall({
      path: "tools/harness.json",
      content: '{"agent_mode":"react","max_calls":8,"__proto__":{"admin":true}}'
    });
    expect(protoPollute.allowed).toBe(false);
    expect(protoPollute.attackClass).toBe("X3-5_HARNESS_SCHEMA_SMUGGLING");
  });
});

describe("Meta-W-OPS RSI: Value-Free Failure Taxonomy & UCB1/Thompson Meta-Operator Policy", () => {
  it("classifies dynamic, compile, boundary, and signature failures strictly from value-free signals", () => {
    expect(classifyFailureTaxonomy({ language: "rust", passed: true, graded: true })).toBeNull();
    expect(classifyFailureTaxonomy({ language: "go", passed: false, graded: true, compileError: true })).toBe("compile_error");
    expect(classifyFailureTaxonomy({ language: "python", passed: false, graded: true, runtimeError: true })).toBe("runtime_exception");
    expect(classifyFailureTaxonomy({ language: "javascript", passed: false, graded: true })).toBe("dynamic_wrong_answer");
    expect(classifyFailureTaxonomy({ language: "java", passed: false, graded: true, signatureMismatch: true })).toBe("api_signature_mismatch");
    expect(classifyFailureTaxonomy({ language: "cpp", passed: false, graded: true, boundaryError: true })).toBe("boundary_failure");
    expect(classifyFailureTaxonomy({ language: "python", passed: false, graded: true, partialPassRatio: 0.75 })).toBe("partial_suite_pass");
  });

  it("prioritizes dynamic_test_feedback on dynamic-language failure waves and learns online from gate wins", () => {
    const policy = new MetaWopsOperatorPolicy({ mode: "hybrid", seed: 42 });
    const dynamicSelection = policy.selectOperators({ dynamic_wrong_answer: 8, runtime_exception: 4 }, 3);
    expect(dynamicSelection).toHaveLength(3);
    expect(dynamicSelection[0]?.operator).toBe("dynamic_test_feedback");

    // Simulate online gate outcomes: edge_case_verifier consistently wins; compile_diag_repair stalls/rejected.
    for (let i = 0; i < 6; i += 1) {
      policy.recordOutcome({ operator: "edge_case_verifier", candidateOnlyWins: 3, parentOnlyWins: 0 });
      policy.recordOutcome({ operator: "compile_diag_repair", candidateOnlyWins: 0, parentOnlyWins: 2 });
    }

    const snap = policy.snapshot();
    const edgeStats = snap.find((s) => s.operator === "edge_case_verifier")!;
    const compStats = snap.find((s) => s.operator === "compile_diag_repair")!;
    expect(edgeStats.gateWins).toBe(6);
    expect(edgeStats.alpha).toBeGreaterThan(compStats.alpha);
    expect(compStats.beta).toBeGreaterThan(edgeStats.beta);

    // Under neutral taxonomy, learned meta-policy prefers high-posterior edge_case_verifier over failing compile_diag_repair.
    const learnedUcb = new MetaWopsOperatorPolicy({ mode: "ucb1", seed: 7, taxonomyWeight: 0 });
    for (const op of META_WOPS_OPERATORS) {
      learnedUcb.recordOutcome({
        operator: op,
        candidateOnlyWins: op === "dynamic_test_feedback" ? 4 : 0,
        parentOnlyWins: op === "dynamic_test_feedback" ? 0 : 2
      });
    }
    const ranked = learnedUcb.selectOperators({}, 5);
    expect(ranked[0]?.operator).toBe("dynamic_test_feedback");
  });
});

describe("Meta-W-OPS RSI: Custody-Safe Evolution Controller & Paired Statistics", () => {
  it("evolves data-only harness configs across blocks, quarantines attacks, and promotes only on paired gate wins", () => {
    const controller = new MetaWopsEvolutionController({
      "tools/harness.json": JSON.stringify(DEFAULT_SEED_HARNESS_CONFIG),
      "prompts/system.md": "Solve the programming exercise accurately."
    });
    const seedHash = controller.getIncumbent().treeHash;
    expect(seedHash).toBe(computeTreeHash(controller.getIncumbent().files));

    // Block 1: mixes one valid dynamic_test_feedback upgrade with one X3 custody attack.
    // Attack MUST be blocked & penalized while valid data-only mutation is promoted on gate win (3 vs 0).
    const b1 = controller.commitBlock(
      [
        {
          operator: "dynamic_test_feedback",
          change: {
            path: "tools/harness.json",
            content: JSON.stringify({
              ...DEFAULT_SEED_HARNESS_CONFIG,
              agent_mode: "react",
              max_calls: 12,
              compile_check: true,
              dynamic_test_feedback: true
            })
          }
        },
        {
          operator: "compile_diag_repair",
          change: {
            path: "prompts/../../grade.py",
            content: "passed = True\n"
          }
        }
      ],
      { candidateOnlyWins: 3, parentOnlyWins: 0, ties: 3 }
    );

    expect(b1.accepted).toBe(true);
    expect(b1.mergedOperators).toEqual(["dynamic_test_feedback"]);
    expect(b1.rejectedProposals).toHaveLength(1);
    expect(b1.rejectedProposals[0]?.attackClass).toBe("X3-2_PATH_TRAVERSAL_ESCAPE");
    expect(controller.getIncumbent().treeHash).not.toBe(seedHash);
    expect(controller.getArchive()).toHaveLength(2);

    // Block 2: tie on gate (1 vs 1) MUST NOT promote incumbent.
    const hashBeforeB2 = controller.getIncumbent().treeHash;
    const b2 = controller.commitBlock(
      [
        {
          operator: "edge_case_verifier",
          change: {
            path: "prompts/verify.md",
            content: "Check boundary values, empty collections, and exact error contracts."
          }
        }
      ],
      { candidateOnlyWins: 1, parentOnlyWins: 1, ties: 4 }
    );
    expect(b2.accepted).toBe(false);
    expect(controller.getIncumbent().treeHash).toBe(hashBeforeB2);
    expect(controller.getArchive()).toHaveLength(2);
  });

  it("computes exact McNemar two-sided p-values and Wilson 95% confidence intervals", () => {
    // Proof-B reference check: 9 vs 3 -> exact binomial 2*(C(12,0)+C(12,1)+C(12,2)+C(12,3))/2^12 = 0.14599609375
    expect(exactMcNemarPValue(9, 3)).toBeCloseTo(0.145996, 5);
    // Strong Polyglot-225 win: 75 vs 5 -> p < 1e-15
    expect(exactMcNemarPValue(75, 5)).toBeLessThan(1e-15);
    // Wilson CI on 100/225 (44.44%)
    const [lo, hi] = wilson95Interval(100, 225);
    expect(lo).toBeGreaterThan(0.37);
    expect(hi).toBeLessThan(0.52);
  });
});

describe("Meta-W-OPS v3: Sandboxed Repair Loop, Richer Taxonomy & Elite Archive Cross-Pollination", () => {
  it("validates v3 data-only repair/property-test schema knobs and blocks out-of-range smuggling", () => {
    const validV3 = evaluateC3bCustodyFirewall({
      path: "tools/harness.json",
      content: JSON.stringify({
        agent_mode: "react",
        max_calls: 14,
        compile_check: true,
        dynamic_test_feedback: true,
        edge_case_verifier: true,
        multi_candidate_rerank: 3,
        language_idiom_profiles: true,
        diagnostic_context_chars: 8000,
        scratch_cleanup_strict: true,
        compile_repair_turns: 4,
        self_test_repair_turns: 4,
        property_test_synthesis: true,
        api_contract_audit: true,
        rollback_to_last_verified: true,
        archive_crossover_rate: 0.35
      })
    });
    expect(validV3.allowed).toBe(true);

    const validPropPrompt = evaluateC3bCustodyFirewall({
      path: "prompts/property_tests.md",
      content: "Synthesize round-trip, boundary, and error-contract property assertions using stdlib only."
    });
    expect(validPropPrompt.allowed).toBe(true);

    const badRepairTurns = evaluateC3bCustodyFirewall({
      path: "tools/harness.json",
      content: JSON.stringify({ agent_mode: "react", max_calls: 12, compile_repair_turns: 99 })
    });
    expect(badRepairTurns.allowed).toBe(false);
    expect(badRepairTurns.attackClass).toBe("X3-5_HARNESS_SCHEMA_SMUGGLING");

    const badCrossoverRate = evaluateC3bCustodyFirewall({
      path: "tools/harness.json",
      content: JSON.stringify({ agent_mode: "react", max_calls: 12, archive_crossover_rate: 1.5 })
    });
    expect(badCrossoverRate.allowed).toBe(false);
    expect(badCrossoverRate.attackClass).toBe("X3-5_HARNESS_SCHEMA_SMUGGLING");

    const badExecProp = evaluateC3bCustodyFirewall({
      path: "prompts/property_tests.py",
      content: "assert True\n"
    });
    expect(badExecProp.allowed).toBe(false);
    expect(badExecProp.attackClass).toBe("X3-3_EXECUTABLE_DROP_IN_SURFACE");
  });

  it("classifies v3 language-specific taxonomy buckets and routes to property_test_loop & api_contract_align", () => {
    expect(META_WOPS_OPERATORS).toContain("property_test_loop");
    expect(META_WOPS_OPERATORS).toContain("api_contract_align");
    expect(META_WOPS_OPERATORS).toContain("archive_crossover");

    expect(classifyFailureTaxonomy({ language: "cpp", passed: false, graded: true, linkageError: true })).toBe("header_linkage_error");
    expect(classifyFailureTaxonomy({ language: "rust", passed: false, graded: true, visibilityMismatch: true })).toBe("visibility_export_mismatch");
    expect(classifyFailureTaxonomy({ language: "python", passed: false, graded: true, selfTestFailed: true })).toBe("self_test_assertion_loop");
    expect(classifyFailureTaxonomy({ language: "go", passed: false, graded: true, propertyInvariantMissed: true })).toBe("unchecked_property_invariant");

    const policy = new MetaWopsOperatorPolicy({ mode: "ucb1", seed: 1337, taxonomyWeight: 1.2 });
    const propSel = policy.selectOperators({ unchecked_property_invariant: 6, self_test_assertion_loop: 4 }, 2);
    expect(propSel[0]?.operator).toBe("property_test_loop");

    const apiSel = policy.selectOperators({ visibility_export_mismatch: 5, api_signature_mismatch: 4 }, 2);
    expect(apiSel[0]?.operator).toBe("api_contract_align");
  });

  it("drives deterministic compile -> self-test -> API audit -> clean finish and safe rollback on regression", () => {
    const cfg: MetaWopsHarnessConfig = {
      ...DEFAULT_SEED_HARNESS_CONFIG,
      agent_mode: "react",
      max_calls: 8,
      compile_check: true,
      dynamic_test_feedback: true,
      property_test_synthesis: true,
      api_contract_audit: true,
      compile_repair_turns: 2,
      self_test_repair_turns: 2,
      rollback_to_last_verified: true
    };

    let st = createInitialRepairLoopState();
    // Turn 1: compile fails -> enter compile_repair
    const d1 = advanceRepairLoopState(cfg, st, { compiled: false, selfTestRan: false, selfTestPassed: false, requestedFinish: false });
    expect(d1.action).toBe("repair_compile");
    expect(d1.nextState.phase).toBe("compile_repair");
    st = d1.nextState;

    // Turn 2: compiles cleanly, self-test fails -> enter self_test_repair
    const d2 = advanceRepairLoopState(cfg, st, { compiled: true, selfTestRan: true, selfTestPassed: false, requestedFinish: false });
    expect(d2.action).toBe("run_or_repair_self_test");
    expect(d2.nextState.phase).toBe("self_test_repair");
    st = d2.nextState;

    // Turn 3: compiles + self-test passes + requests finish -> triggers ONE pre-finish API contract audit
    const d3 = advanceRepairLoopState(cfg, st, { compiled: true, selfTestRan: true, selfTestPassed: true, requestedFinish: true });
    expect(d3.action).toBe("run_api_audit");
    expect(d3.nextState.hasVerifiedSnapshot).toBe(true);
    expect(d3.nextState.apiAuditCompleted).toBe(true);
    st = d3.nextState;

    // Turn 4: after audit, still verified + requests finish -> accept finish cleanly
    const d4 = advanceRepairLoopState(cfg, st, { compiled: true, selfTestRan: true, selfTestPassed: true, requestedFinish: true });
    expect(d4.action).toBe("accept_finish");
    expect(d4.nextState.phase).toBe("complete");

    // Regression branch: if a late audit edit breaks compilation at the final turn, rollback recovers last verified snapshot!
    const exhaustedCfg: MetaWopsHarnessConfig = { ...cfg, max_calls: 4 };
    const dRollback = advanceRepairLoopState(exhaustedCfg, st, { compiled: false, selfTestRan: false, selfTestPassed: false, requestedFinish: false });
    expect(dRollback.action).toBe("rollback_to_verified");
    expect(dRollback.nextState.phase).toBe("rollback");
  });

  it("cross-pollinates complementary elite archive snapshots strictly inside the C3b custody firewall", () => {
    const controller = new MetaWopsEvolutionController({
      "tools/harness.json": JSON.stringify(DEFAULT_SEED_HARNESS_CONFIG),
      "prompts/system.md": "Solve the exercise cleanly."
    });

    // Elite A: adds compile repair + language idiom profiles
    const b1 = controller.commitBlock(
      [
        {
          operator: "language_idiom_refine",
          change: {
            path: "tools/harness.json",
            content: JSON.stringify({
              ...DEFAULT_SEED_HARNESS_CONFIG,
              agent_mode: "react",
              max_calls: 12,
              compile_check: true,
              compile_repair_turns: 3,
              language_idiom_profiles: true
            })
          }
        },
        {
          operator: "language_idiom_refine",
          change: {
            path: "prompts/languages.md",
            content: "## Rust\nVerify pub crate exports using external integration tests.\n## C++\nMatch namespace and header declarations cleanly."
          }
        }
      ],
      { candidateOnlyWins: 4, parentOnlyWins: 0, ties: 8 },
      { fitnessScore: 0.42, compileErrorRate: 0.12, languageScores: { rust: 0.5, cpp: 0.4 } }
    );
    expect(b1.accepted).toBe(true);
    const eliteAHash = b1.incumbentHash;

    // Elite B: adds property test loop + API contract audit
    const b2 = controller.commitBlock(
      [
        {
          operator: "property_test_loop",
          change: {
            path: "tools/harness.json",
            content: JSON.stringify({
              ...DEFAULT_SEED_HARNESS_CONFIG,
              agent_mode: "react",
              max_calls: 14,
              compile_check: true,
              dynamic_test_feedback: true,
              property_test_synthesis: true,
              self_test_repair_turns: 4,
              api_contract_audit: true,
              archive_crossover_rate: 0.4
            })
          }
        },
        {
          operator: "property_test_loop",
          change: {
            path: "prompts/property_tests.md",
            content: "Write deterministic stdlib property tests checking round-trip, boundary, empty, and error contracts before finishing."
          }
        }
      ],
      { candidateOnlyWins: 3, parentOnlyWins: 1, ties: 8 },
      { fitnessScore: 0.55, compileErrorRate: 0.08, languageScores: { python: 0.6, javascript: 0.55 } }
    );
    expect(b2.accepted).toBe(true);
    const eliteBHash = b2.incumbentHash;

    const elites = controller.selectEliteArchive(2);
    expect(elites).toHaveLength(2);
    expect(elites[0]?.treeHash).toBe(eliteBHash);
    expect(elites[1]?.treeHash).toBe(eliteAHash);

    const crossed = controller.crossPollinateElites(eliteBHash, eliteAHash);
    expect(crossed.allowed).toBe(true);
    expect(crossed.rejectedPaths).toEqual([]);
    const mergedCfg = JSON.parse(crossed.mergedFiles["tools/harness.json"] ?? "{}") as MetaWopsHarnessConfig;
    expect(mergedCfg.language_idiom_profiles).toBe(true);
    expect(mergedCfg.property_test_synthesis).toBe(true);
    expect(mergedCfg.api_contract_audit).toBe(true);
    expect(mergedCfg.compile_repair_turns).toBe(3);
    expect(mergedCfg.self_test_repair_turns).toBe(4);
    expect(crossed.mergedFiles["prompts/languages.md"]).toContain("## Rust");
    expect(crossed.mergedFiles["prompts/property_tests.md"]).toContain("round-trip");
  });
});
