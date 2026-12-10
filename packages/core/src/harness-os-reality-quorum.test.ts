// Omega Agent Harness OS - Phase 1 (Reality Kernel) QUORUM path tests.
//
// The default reality-harness path certifies on the first decisive oracle. That cannot raise truth: a
// single verifier downstream of the belief is gameable. The quorum path runs INDEPENDENT, DIVERSE oracles
// and an ADVERSARY, and decides by AGREEMENT — an unconditional refutation veto, then diversity/
// independence/refutation minimums for a pass, else oracle_insufficient (fail-closed).
//
// These tests are deterministic (fixture oracles + a scripted model). The LIVE confident-wrong proof
// (real Gemini authoring an adversarial check in the real sandbox) is `harness-os-reality-quorum.live.ts`.

import { describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  type GroundTruthCheckStatus,
  type GroundTruthContract,
  type GroundTruthOracleKind,
  type GroundTruthReceipt,
  type GroundTruthTrustTier
} from "./harness-os-contracts.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import {
  aggregateByQuorum,
  createRealityHarness,
  createRealityOracle,
  createRefutationOracle,
  resolveQuorumRequirement,
  type OracleVerdict,
  type RealityOracleRole,
  type RealityOracleRunResult
} from "./harness-os-reality-harness.js";

const SUBJECT = { kind: "release", id: "omega-core-phase-1" } as const;

function quorumContract(
  quorum: NonNullable<Parameters<typeof createGroundTruthContract>[0]["quorum"]>,
  overrides: Partial<Parameters<typeof createGroundTruthContract>[0]> = {}
): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution", "model_judge", "static_analysis"],
    quorum,
    ...overrides
  });
}

interface FixtureSpec {
  readonly kind?: GroundTruthOracleKind;
  readonly trustTier?: GroundTruthTrustTier;
  readonly independent?: boolean;
  readonly role?: RealityOracleRole;
  readonly status: GroundTruthCheckStatus;
  /** Optional shared log to prove all oracles actually ran (no short-circuit). */
  readonly onRun?: (id: string) => void;
}

/** A deterministic oracle that emits one check with a fixed status; records that it ran. */
function fixtureOracle(id: string, spec: FixtureSpec) {
  return createRealityOracle({
    id,
    kind: spec.kind ?? "execution",
    trustTier: spec.trustTier ?? "strong",
    independent: spec.independent ?? true,
    role: spec.role ?? "verifier",
    run: async (): Promise<RealityOracleRunResult> => {
      spec.onRun?.(id);
      // A tiny async hop so concurrent scheduling is observable.
      await Promise.resolve();
      return { checks: [{ id: `${id}:check`, status: spec.status, assertions: [`${id} => ${spec.status}`] }] };
    }
  });
}

function verdict(overrides: Partial<OracleVerdict> & Pick<OracleVerdict, "status">): OracleVerdict {
  return {
    oracleId: overrides.oracleId ?? "o",
    kind: overrides.kind ?? "execution",
    trustTier: overrides.trustTier ?? "strong",
    independent: overrides.independent ?? true,
    role: overrides.role ?? "verifier",
    status: overrides.status
  };
}

describe("quorum aggregation (pure) - the agreement law", () => {
  it("floors decisive+distinct minimums at 1 so a zero-evidence policy can never open a pass", () => {
    const req = resolveQuorumRequirement({ minDecisiveOracles: 0, minDistinctKinds: 0, minIndependentOracles: 0 });
    expect(req.minDecisiveOracles).toBe(1);
    expect(req.minDistinctKinds).toBe(1);
    // No verdicts at all under any policy => not a pass.
    const decision = aggregateByQuorum([], { minDecisiveOracles: 0 });
    expect(decision.status).toBe("oracle_insufficient");
    expect(decision.satisfied).toBe(false);
  });

  it("ANY decisive failure vetoes, even against a majority of passes (refutation is never out-voted)", () => {
    const decision = aggregateByQuorum(
      [
        verdict({ oracleId: "p1", status: "passed", kind: "model_judge" }),
        verdict({ oracleId: "p2", status: "passed", kind: "execution" }),
        verdict({ oracleId: "adv", status: "failed", role: "refuter", kind: "execution" })
      ],
      { minDecisiveOracles: 1 }
    );
    expect(decision.status).toBe("failed");
    expect(decision.satisfied).toBe(false);
    expect(decision.breakdown.vetoedBy).toEqual(["adv"]);
    expect(decision.reason).toContain("adv");
  });

  it("passes only when decisive count, kind diversity, and independence are all met", () => {
    const verdicts = [
      verdict({ oracleId: "a", status: "passed", kind: "execution", independent: true }),
      verdict({ oracleId: "b", status: "passed", kind: "model_judge", independent: true })
    ];
    const decision = aggregateByQuorum(verdicts, {
      minDecisiveOracles: 2,
      minDistinctKinds: 2,
      minIndependentOracles: 2
    });
    expect(decision.status).toBe("passed");
    expect(decision.satisfied).toBe(true);
    expect(decision.breakdown.distinctKinds).toBe(2);
    expect(decision.breakdown.independent).toBe(2);
  });

  it("blocks (oracle_insufficient) a monoculture pass when distinct-kind diversity is unmet", () => {
    const verdicts = [
      verdict({ oracleId: "a", status: "passed", kind: "execution" }),
      verdict({ oracleId: "b", status: "passed", kind: "execution" })
    ];
    const decision = aggregateByQuorum(verdicts, { minDecisiveOracles: 2, minDistinctKinds: 2 });
    expect(decision.status).toBe("oracle_insufficient");
    expect(decision.reason).toContain("distinct oracle kind");
  });

  it("blocks a pass that lacks the required independent oracles", () => {
    const verdicts = [
      verdict({ oracleId: "a", status: "passed", kind: "execution", independent: false }),
      verdict({ oracleId: "b", status: "passed", kind: "model_judge", independent: false })
    ];
    const decision = aggregateByQuorum(verdicts, { minDecisiveOracles: 2, minDistinctKinds: 2, minIndependentOracles: 1 });
    expect(decision.status).toBe("oracle_insufficient");
    expect(decision.reason).toContain("independent oracle");
  });

  it("requireRefutation: a pass needs a refuter that ran and failed-to-refute (cleared)", () => {
    const withoutRefuter = aggregateByQuorum(
      [
        verdict({ oracleId: "a", status: "passed", kind: "execution" }),
        verdict({ oracleId: "b", status: "passed", kind: "model_judge" })
      ],
      { minDecisiveOracles: 2, minDistinctKinds: 2, requireRefutation: true }
    );
    expect(withoutRefuter.status).toBe("oracle_insufficient");
    expect(withoutRefuter.reason).toContain("refuter");

    const withCleared = aggregateByQuorum(
      [
        verdict({ oracleId: "a", status: "passed", kind: "execution" }),
        verdict({ oracleId: "adv", status: "passed", kind: "model_judge", role: "refuter" })
      ],
      { minDecisiveOracles: 2, minDistinctKinds: 2, requireRefutation: true }
    );
    expect(withCleared.status).toBe("passed");
    expect(withCleared.breakdown.refutersCleared).toBe(1);
  });

  it("rejectWarnings: a warning is non-evidence (does not meet minimums, does not veto), and a clean pass stays 'passed'", () => {
    // Two verdicts, one warning: under rejectWarnings the warning cannot satisfy minDecisiveOracles=2.
    const short = aggregateByQuorum(
      [
        verdict({ oracleId: "a", status: "passed", kind: "execution" }),
        verdict({ oracleId: "b", status: "warning", kind: "model_judge" })
      ],
      { minDecisiveOracles: 2, rejectWarnings: true }
    );
    expect(short.status).toBe("oracle_insufficient");
    expect(short.reason).toContain("decisive oracle");

    // Met by clean passes alone: the decision is passed (the warning stays visible in the breakdown).
    const clean = aggregateByQuorum(
      [
        verdict({ oracleId: "a", status: "passed", kind: "execution" }),
        verdict({ oracleId: "b", status: "passed", kind: "model_judge" }),
        verdict({ oracleId: "c", status: "warning", kind: "static_analysis" })
      ],
      { minDecisiveOracles: 2, minDistinctKinds: 2, rejectWarnings: true }
    );
    expect(clean.status).toBe("passed");
    expect(clean.breakdown.warning).toBe(1);
  });

  it("a single warning among passes softens the receipt to warning, not failed", () => {
    const decision = aggregateByQuorum(
      [
        verdict({ oracleId: "a", status: "passed", kind: "execution" }),
        verdict({ oracleId: "b", status: "warning", kind: "model_judge" })
      ],
      { minDecisiveOracles: 2, minDistinctKinds: 2 }
    );
    expect(decision.status).toBe("warning");
    expect(decision.satisfied).toBe(true);
  });
});

describe("quorum verify path (harness) - independent oracles, agreement, veto", () => {
  it("THE CONFIDENT-WRONG CATCH: a lenient oracle passes a wrong answer; an independent refuter fails => receipt FAILED", async () => {
    // The lenient oracle is exactly the failure mode the kernel exists to stop: a check that says "looks
    // right" (e.g. self-consistent with the producer's own framing). Alone, on the default path, it would
    // certify. The quorum runs an independent adversary that finds a counterexample and vetoes.
    const harness = createRealityHarness()
      .register(fixtureOracle("lenient-judge", { kind: "model_judge", status: "passed" }))
      .register(fixtureOracle("adversary", { kind: "execution", role: "refuter", status: "failed" }));

    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 1, requireRefutation: true })
    });

    expect(receipt.status).toBe("failed");
    const quorumCheck = receipt.checks.find((c) => c.id === "reality-harness:quorum");
    expect(quorumCheck?.summary).toContain("adversary");
    expect(receipt.metadata?.mode).toBe("quorum");
    // The adversary's own failed check is present in the receipt as the evidence of the veto.
    expect(receipt.checks.some((c) => c.id === "adversary:check" && c.status === "failed")).toBe(true);
  });

  it("runs the full satisfying set CONCURRENTLY (no short-circuit on the first pass)", async () => {
    const ran: string[] = [];
    const record = (id: string): void => void ran.push(id);
    const harness = createRealityHarness()
      .register(fixtureOracle("first-pass", { kind: "execution", status: "passed", onRun: record }))
      .register(fixtureOracle("second-judge", { kind: "model_judge", status: "passed", onRun: record }))
      .register(fixtureOracle("third-static", { kind: "static_analysis", status: "passed", onRun: record }));

    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 3, minDistinctKinds: 3 })
    });

    expect(receipt.status).toBe("passed");
    // All three ran even though the first was already a pass — the default path would have stopped at one.
    expect(ran.sort()).toEqual(["first-pass", "second-judge", "third-static"]);
    expect(receipt.metadata?.ranOracles).toEqual(["first-pass", "second-judge", "third-static"]);
  });

  it("blocks (oracle_insufficient) when the quorum's diversity minimum is unmet, even with a pass", async () => {
    const harness = createRealityHarness()
      .register(fixtureOracle("exec-a", { kind: "execution", status: "passed" }))
      .register(fixtureOracle("exec-b", { kind: "execution", status: "passed" }));

    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 2, minDistinctKinds: 2 })
    });

    expect(receipt.status).toBe("oracle_insufficient");
    const quorumCheck = receipt.checks.find((c) => c.id === "reality-harness:quorum");
    expect(quorumCheck?.summary).toContain("distinct oracle kind");
  });

  it("honors maxOracles: caps the run to the strongest N and records what it skipped", async () => {
    const ran: string[] = [];
    const record = (id: string): void => void ran.push(id);
    // All three satisfy the tier; the cap (not the tier filter) is what drops the third-registered one.
    const harness = createRealityHarness()
      .register(fixtureOracle("strong-1", { trustTier: "strong", kind: "execution", status: "passed", onRun: record }))
      .register(fixtureOracle("strong-2", { trustTier: "strong", kind: "model_judge", status: "passed", onRun: record }))
      .register(fixtureOracle("strong-3", { trustTier: "strong", kind: "static_analysis", status: "passed", onRun: record }));

    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 2, minDistinctKinds: 2, maxOracles: 2 })
    });

    expect(receipt.status).toBe("passed");
    expect(ran.sort()).toEqual(["strong-1", "strong-2"]);
    expect(receipt.metadata?.skippedForCap).toEqual(["strong-3"]);
  });

  it("verify never throws even in the quorum path: a throwing oracle degrades to insufficient, not a crash", async () => {
    const harness = createRealityHarness()
      .register(
        createRealityOracle({
          id: "boom",
          kind: "execution",
          trustTier: "strong",
          run: () => {
            throw new Error("oracle blew up");
          }
        })
      )
      .register(fixtureOracle("ok-judge", { kind: "model_judge", status: "passed" }));

    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 2, minDistinctKinds: 2 })
    });
    // One oracle threw (=> insufficient, not a veto) and only one pass remains => quorum not met.
    expect(receipt.status).toBe("oracle_insufficient");
    expect(receipt.checks.some((c) => c.id === "boom:insufficient")).toBe(true);
  });
});

// A scripted execute port + model that let us drive the REFUTATION oracle deterministically.
const passExecute: ExecutePort = async (): Promise<ExecuteResult> => ({
  exitCode: 1,
  stdout: "REALITY_VERDICT: FAIL: input 42 -> deliverable said 7, contract requires 84",
  stderr: "",
  timedOut: false
});

const cannotRefuteExecute: ExecutePort = async (): Promise<ExecuteResult> => ({
  exitCode: 0,
  stdout: "tried 200 adversarial inputs, all held\nREALITY_VERDICT: PASS",
  stderr: "",
  timedOut: false
});

function scriptedModel(): ModelProvider {
  return {
    id: "scripted-refuter",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      return { content: "```bash\n#!/usr/bin/env bash\necho adversarial\n```" };
    }
  };
}

describe("refutation oracle - adversarial verdict mapping", () => {
  it("maps a found counterexample (gate fail) to a FAILED check that vetoes, tagged role=refuter", async () => {
    const oracle = createRefutationOracle({
      base: { instruction: "the deliverable doubles its input", model: scriptedModel(), execute: passExecute }
    });
    expect(oracle.role).toBe("refuter");

    const harness = createRealityHarness()
      .register(fixtureOracle("confirmer", { kind: "model_judge", status: "passed" }))
      .register(oracle);
    const receipt: GroundTruthReceipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 1 })
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.checks.some((c) => c.id === "refutation-oracle:refutation" && c.status === "failed")).toBe(true);
  });

  it("maps failure-to-refute (gate pass) to a PASSED check that CLEARS a requireRefutation quorum", async () => {
    const oracle = createRefutationOracle({
      base: { instruction: "the deliverable doubles its input", model: scriptedModel(), execute: cannotRefuteExecute }
    });
    const harness = createRealityHarness()
      .register(fixtureOracle("confirmer", { kind: "model_judge", status: "passed" }))
      .register(oracle);
    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: quorumContract({ minDecisiveOracles: 2, minDistinctKinds: 2, requireRefutation: true })
    });
    expect(receipt.status).toBe("passed");
    const quorumCheck = receipt.checks.find((c) => c.id === "reality-harness:quorum");
    expect(quorumCheck?.summary).toContain("refuter");
  });
});
