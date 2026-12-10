import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  createPromotionDecision,
  isGroundTruthReceipt,
  type GroundTruthContract
} from "./harness-os-contracts.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";
import type { Proof } from "./proof-gate.js";
import type { SpecContract, SpecExecResult } from "./spec-grounded-verify.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import {
  OMEGA_REALITY_HARNESS_PROTOCOL,
  RealityHarnessError,
  createCommandOracle,
  createExecutedRealityOracle,
  createProofOracle,
  createRealityHarness,
  createRealityOracle,
  createSpecGroundedOracle,
  type CommandExec,
  type RealityCommandExecResult,
  type CommandSpec,
  type RealityOracleRunContext
} from "./harness-os-reality-harness.js";

const SUBJECT = { kind: "release", id: "omega-core-phase-1" } as const;

function strongExecutionContract(
  overrides: Partial<Parameters<typeof createGroundTruthContract>[0]> = {}
): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    ...overrides
  });
}

// A real bash execute port (mirrors executed-reality-gate.test.ts) - proves execution, not opinion.
const bashExecute: ExecutePort = async (script): Promise<ExecuteResult> => {
  const r = spawnSync("bash", ["-lc", script], { encoding: "utf8", timeout: 20_000 });
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
};

function mockModel(authoredScript: string | null): ModelProvider {
  return {
    id: "mock-verifier",
    supports: ["text"] as const,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      return { content: authoredScript === null ? "I cannot write a check." : "```bash\n" + authoredScript + "\n```" };
    }
  };
}

/** Return the RealityHarnessError code thrown by fn, or a marker string when it did not throw one. */
function codeOf(fn: () => unknown): string {
  try {
    fn();
    return "DID_NOT_THROW";
  } catch (err) {
    return err instanceof RealityHarnessError ? err.code : `NOT_HARNESS_ERROR:${String(err)}`;
  }
}

/** An exec stub returning a fully-specified RealityCommandExecResult (deterministic; no real process). */
function stubExec(result: RealityCommandExecResult): CommandExec {
  return async () => result;
}

describe("reality harness - oracle selection, ordering, and receipt outcomes", () => {
  it("returns oracle_insufficient (fail-closed, promotion-blocking) when no oracle satisfies the required tier", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "weak-cmd", trustTier: "weak", commandOf: () => ({ command: ["true"] }) })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });

    expect(isGroundTruthReceipt(receipt)).toBe(true);
    expect(receipt.status).toBe("oracle_insufficient");
    expect(receipt.metadata?.insufficientDisposition).toBe("fail_closed");
    expect(JSON.stringify(receipt.metadata?.availableOracles)).toContain("weak-cmd");
    expect(() =>
      createPromotionDecision({ decision: "promote", subject: SUBJECT, reason: "x", groundTruthReceipts: [receipt] })
    ).toThrow();
  });

  it("returns oracle_insufficient with an empty available list when no oracle is registered at all", async () => {
    const harness = createRealityHarness();
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
    expect(receipt.metadata?.availableOracles).toEqual([]);
    expect(JSON.stringify(receipt.checks)).toContain("no oracle registered");
  });

  it("excludes oracles whose kind is not allowed by the contract", async () => {
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "judge",
        kind: "model_judge",
        trustTier: "strong",
        run: () => ({ checks: [{ id: "j", status: "passed", assertions: ["ok"] }] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
  });

  it("runs strongest trust first and short-circuits before consulting a weaker oracle", async () => {
    let weakRan = false;
    const harness = createRealityHarness()
      .register(
        createRealityOracle({
          id: "weak-exec",
          kind: "execution",
          trustTier: "weak",
          run: () => {
            weakRan = true;
            return { checks: [{ id: "w", status: "passed", assertions: ["weak ok"] }] };
          }
        })
      )
      .register(
        createRealityOracle({
          id: "strong-exec",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "s", status: "passed", assertions: ["strong ok"] }] })
        })
      );
    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: strongExecutionContract({ requiredTrustTier: "weak" })
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.verifier.id).toBe("strong-exec");
    expect(weakRan).toBe(false);
  });

  it("breaks trust ties by registration order and does not oracle-shop past a refutation", async () => {
    let secondRan = false;
    const harness = createRealityHarness()
      .register(
        createRealityOracle({
          id: "first",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "f", status: "failed", assertions: ["first refutes"] }] })
        })
      )
      .register(
        createRealityOracle({
          id: "second",
          kind: "execution",
          trustTier: "strong",
          run: () => {
            secondRan = true;
            return { checks: [{ id: "s", status: "passed", assertions: ["second passes"] }] };
          }
        })
      );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    // First-registered strong oracle runs first; its refutation is decisive - no shopping for a pass.
    expect(receipt.status).toBe("failed");
    expect(receipt.verifier.id).toBe("first");
    expect(secondRan).toBe(false);
  });

  it("escalates past an inconclusive oracle to a later decisive one, scoring only the decisive checks", async () => {
    const harness = createRealityHarness()
      .register(
        createRealityOracle({
          id: "first-inconclusive",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "a", status: "skipped", assertions: ["could not run a decisive check"] }] })
        })
      )
      .register(
        createRealityOracle({
          id: "second-decisive",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "b", status: "passed", assertions: ["decisive check passed"] }] })
        })
      );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("passed");
    expect(receipt.verifier.id).toBe("second-decisive");
    expect(receipt.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("returns oracle_insufficient when every satisfying oracle is inconclusive (all skipped)", async () => {
    const harness = createRealityHarness()
      .register(
        createRealityOracle({
          id: "s1",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "a", status: "skipped", assertions: ["no check"] }] })
        })
      )
      .register(
        createRealityOracle({
          id: "s2",
          kind: "execution",
          trustTier: "strong",
          run: () => ({ checks: [{ id: "b", status: "oracle_insufficient", assertions: ["no check"] }] })
        })
      );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
    expect(receipt.checks).toHaveLength(2);
  });
});

describe("reality harness - check aggregation rules within one decisive oracle", () => {
  function oneOracle(checks: readonly { id: string; status: string; assertions: string[] }[]) {
    return createRealityHarness().register(
      createRealityOracle({
        id: "multi",
        kind: "execution",
        trustTier: "strong",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        run: () => ({ checks: checks as any })
      })
    );
  }

  it("passed + warning aggregates to warning", async () => {
    const receipt = await oneOracle([
      { id: "a", status: "passed", assertions: ["a"] },
      { id: "b", status: "warning", assertions: ["b"] }
    ]).verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("warning");
  });

  it("passed + failed aggregates to failed", async () => {
    const receipt = await oneOracle([
      { id: "a", status: "passed", assertions: ["a"] },
      { id: "b", status: "failed", assertions: ["b"] }
    ]).verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
  });

  it("warning + skipped aggregates to oracle_insufficient", async () => {
    const receipt = await oneOracle([
      { id: "a", status: "warning", assertions: ["a"] },
      { id: "b", status: "skipped", assertions: ["b"] }
    ]).verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
  });

  it("all passed aggregates to passed", async () => {
    const receipt = await oneOracle([
      { id: "a", status: "passed", assertions: ["a"] },
      { id: "b", status: "passed", assertions: ["b"] }
    ]).verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("passed");
  });
});

describe("reality harness - required evidence, fail-closed input validation, determinism", () => {
  it("fails (not throws) when the contract requires evidence refs the oracles never produced", async () => {
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "no-ref",
        kind: "execution",
        trustTier: "strong",
        run: () => ({ checks: [{ id: "c", status: "passed", assertions: ["ok"] }] })
      })
    );
    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: strongExecutionContract({ requiredEvidenceRefs: ["coverage-report"] })
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.checks.some((c) => c.id === "reality-harness:missing-evidence")).toBe(true);
  });

  it("passes and carries the contract when required evidence refs are produced", async () => {
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "with-ref",
        kind: "execution",
        trustTier: "strong",
        run: () => ({ checks: [{ id: "c", status: "passed", assertions: ["ok"], evidenceRefs: ["coverage-report"] }] })
      })
    );
    const receipt = await harness.verify({
      subject: SUBJECT,
      contract: strongExecutionContract({ requiredEvidenceRefs: ["coverage-report"] })
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.contract?.requiredEvidenceRefs).toContain("coverage-report");
    expect(receipt.metadata?.harness).toBe(OMEGA_REALITY_HARNESS_PROTOCOL);
  });

  it("fails closed to oracle_insufficient when the only satisfying oracle throws", async () => {
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "boom",
        kind: "execution",
        trustTier: "strong",
        run: () => {
          throw new Error("sandbox exploded");
        }
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
    expect(JSON.stringify(receipt.checks)).toContain("oracle threw");
  });

  it("treats an oracle that returns zero checks as oracle_insufficient (never a pass)", async () => {
    const harness = createRealityHarness().register(
      createRealityOracle({ id: "empty", kind: "execution", trustTier: "strong", run: () => ({ checks: [] }) })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
  });

  it("fails closed to internal_error when receipt construction itself throws (verify never throws)", async () => {
    // An oracle returns a check with empty assertions; createGroundTruthReceipt's normalizer throws when
    // building the receipt, which propagates to verify's outer catch - the last line of the never-throw
    // guarantee.
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "bad",
        kind: "execution",
        trustTier: "strong",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        run: () => ({ checks: [{ id: "x", status: "passed", assertions: [] as any }] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
    expect(receipt.checks[0]!.id).toBe("reality-harness:internal_error");
  });

  it("falls back to a valid generatedAt when the injected clock is non-finite", async () => {
    const harness = createRealityHarness({ now: () => Number.NaN }).register(
      createRealityOracle({
        id: "c",
        kind: "execution",
        trustTier: "strong",
        run: () => ({ checks: [{ id: "c", status: "passed", assertions: ["ok"] }] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(Number.isNaN(Date.parse(receipt.generatedAt))).toBe(false);
  });

  it("rejects a structurally invalid verify input with a failed receipt (never throws)", async () => {
    const harness = createRealityHarness();
    // Missing subject.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r1 = await harness.verify({ contract: strongExecutionContract() } as any);
    expect(r1.status).toBe("failed");
    expect(r1.checks[0]!.id).toBe("reality-harness:subject_invalid");
    // safeSubject coerces the missing subject so receipt construction cannot itself throw.
    expect(r1.subject).toEqual({ kind: "unknown", id: "unknown" });
    // Empty allowedOracleKinds.
    const r2 = await harness.verify({
      subject: SUBJECT,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      contract: { subjectKind: "release", requiredTrustTier: "strong", allowedOracleKinds: [] } as any
    });
    expect(r2.status).toBe("failed");
    expect(r2.checks[0]!.id).toBe("reality-harness:allowed_oracle_kinds_invalid");
  });

  it("produces deterministic receipt id and generatedAt when clock and id factory are injected", async () => {
    const harness = createRealityHarness({ now: () => 1_700_000_000_000, newId: () => "gtr_fixed" }).register(
      createRealityOracle({
        id: "c",
        kind: "execution",
        trustTier: "strong",
        run: () => ({ checks: [{ id: "c", status: "passed", assertions: ["ok"] }] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.id).toBe("gtr_fixed");
    expect(receipt.generatedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("exposes a defensive snapshot from oracles()", () => {
    const harness = createRealityHarness().register(
      createRealityOracle({ id: "o", kind: "execution", trustTier: "strong", run: () => ({ checks: [] }) })
    );
    const snapshot = harness.oracles();
    expect(snapshot).toHaveLength(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (snapshot as any).push({ id: "sneaky" });
    expect(harness.oracles()).toHaveLength(1);
  });
});

describe("reality harness - built-in command oracle ACTUATION (real child_process)", () => {
  const nodeCommand = (body: string): CommandSpec => ({ command: [process.execPath, "-e", body] });

  it("produces a passed receipt with real exit code, sha256 refs, duration, and termination reason", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "cmd", commandOf: () => nodeCommand("console.log('hello'); process.exit(0)") })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });

    expect(receipt.status).toBe("passed");
    const check = receipt.checks[0]!;
    expect(check.status).toBe("passed");
    expect(check.command?.exitCode).toBe(0);
    expect(check.command?.command).toEqual([process.execPath, "-e", "console.log('hello'); process.exit(0)"]);
    expect(check.command?.stdoutRef).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(check.command?.stderrRef).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(typeof check.command?.durationMs).toBe("number");
    expect((check.command?.metadata as { terminationReason?: string })?.terminationReason).toBe("exited");
  });

  it("produces a failed receipt (nonzero_exit) when the real command exits non-zero", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "cmd", commandOf: () => nodeCommand("process.exit(3)") })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
    expect(receipt.checks[0]!.command?.exitCode).toBe(3);
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("nonzero_exit");
  });

  it("honors a custom passExitCodes set", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "cmd", passExitCodes: [3], commandOf: () => nodeCommand("process.exit(3)") })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("passed");
  });

  it("emits a skipped check (not a false pass) when no command resolves", async () => {
    const harness = createRealityHarness().register(createCommandOracle({ id: "cmd", commandOf: () => undefined }));
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
  });

  it("REAL timeout: a hung command is killed and reported as a timeout failure", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({
        id: "cmd",
        timeoutMs: 300,
        commandOf: () => nodeCommand("setTimeout(() => {}, 30000)")
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("timeout");
    expect((receipt.checks[0]!.command?.metadata as { terminationReason?: string })?.terminationReason).toBe("timeout");
  }, 15_000);

  it("REAL spawn failure: a missing binary is oracle_insufficient (spawn_error), so it can escalate", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "cmd", commandOf: () => ({ command: ["omega-definitely-not-a-real-binary-xyz"] }) })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("spawn_error");
  });

  it("treats a malformed argv from commandOf as oracle_insufficient (command_invalid)", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({ id: "cmd", commandOf: () => ({ command: [] }) })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("oracle_insufficient");
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("command_invalid");
  });
});

describe("reality harness - command oracle distinct outcomes via injected exec", () => {
  const base: RealityCommandExecResult = {
    exitCode: 0,
    stdout: "",
    stderr: "",
    terminationReason: "exited",
    durationMs: 5
  };

  it("signal death maps to a failed check with failureReason=signal", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({
        id: "cmd",
        exec: stubExec({ ...base, exitCode: 128, terminationReason: "signal", signal: "SIGSEGV", stderr: "boom" }),
        commandOf: () => ({ command: ["x"] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("signal");
    expect((receipt.checks[0]!.command?.metadata as { signal?: string })?.signal).toBe("SIGSEGV");
  });

  it("output cap: truncated is advisory by default (still passes) but recorded", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({
        id: "cmd",
        exec: stubExec({ ...base, stdout: "x", truncated: true, stdoutBytes: 5_000_000 }),
        commandOf: () => ({ command: ["x"] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("passed");
    expect((receipt.checks[0]!.metadata as { truncated?: boolean })?.truncated).toBe(true);
  });

  it("output cap: fails when failOnOutputCap is set (failureReason=output_cap)", async () => {
    const harness = createRealityHarness().register(
      createCommandOracle({
        id: "cmd",
        failOnOutputCap: true,
        exec: stubExec({ ...base, stdout: "x", truncated: true }),
        commandOf: () => ({ command: ["x"] })
      })
    );
    const receipt = await harness.verify({ subject: SUBJECT, contract: strongExecutionContract() });
    expect(receipt.status).toBe("failed");
    expect((receipt.checks[0]!.metadata as { failureReason?: string })?.failureReason).toBe("output_cap");
  });
});

describe("reality harness - construction-time validation with typed error codes", () => {
  it("createRealityOracle rejects invalid definitions with stable codes", () => {
    expect(codeOf(() => createRealityOracle({ id: "  ", kind: "execution", trustTier: "strong", run: () => ({ checks: [] }) }))).toBe(
      "oracle_id_required"
    );
    // @ts-expect-error invalid kind on purpose
    expect(codeOf(() => createRealityOracle({ id: "x", kind: "nope", trustTier: "strong", run: () => ({ checks: [] }) }))).toBe(
      "oracle_kind_unknown"
    );
    // @ts-expect-error invalid trust tier on purpose
    expect(codeOf(() => createRealityOracle({ id: "x", kind: "execution", trustTier: "epic", run: () => ({ checks: [] }) }))).toBe(
      "oracle_trust_tier_unknown"
    );
    // @ts-expect-error run not a function on purpose
    expect(codeOf(() => createRealityOracle({ id: "x", kind: "execution", trustTier: "strong", run: 5 }))).toBe(
      "oracle_run_not_function"
    );
  });

  it("createCommandOracle rejects invalid config with stable codes", () => {
    // @ts-expect-error commandOf not a function
    expect(codeOf(() => createCommandOracle({ commandOf: 5 }))).toBe("command_of_not_function");
    expect(codeOf(() => createCommandOracle({ commandOf: () => undefined, timeoutMs: 0 }))).toBe(
      "command_timeout_invalid"
    );
    expect(codeOf(() => createCommandOracle({ commandOf: () => undefined, passExitCodes: [1.5] }))).toBe(
      "command_pass_exit_codes_invalid"
    );
    expect(codeOf(() => createCommandOracle({ commandOf: () => undefined, maxOutputBytes: -1 }))).toBe(
      "command_output_cap_invalid"
    );
  });

  it("adapter factories reject invalid config with stable codes", () => {
    // @ts-expect-error missing trust tier
    expect(codeOf(() => createProofOracle({ proof: () => ({ proven: true, evidence: "" }), resultOf: () => 1 }))).toBe(
      "proof_trust_tier_required"
    );
    // @ts-expect-error proof not a function
    expect(codeOf(() => createProofOracle({ trustTier: "strong", proof: 1, resultOf: () => 1 }))).toBe("proof_not_function");
    expect(
      // @ts-expect-error resultOf not a function
      codeOf(() => createProofOracle({ trustTier: "strong", proof: () => ({ proven: true, evidence: "" }), resultOf: 1 }))
    ).toBe("proof_result_selector_not_function");
    // @ts-expect-error base missing required fields
    expect(codeOf(() => createExecutedRealityOracle({ base: {} }))).toBe("executed_reality_base_invalid");
    // @ts-expect-error contractOf not a function
    expect(codeOf(() => createSpecGroundedOracle({ contractOf: 1, exec: async () => ({ stdout: "", exitCode: 0 }) }))).toBe(
      "spec_contract_selector_not_function"
    );
    // @ts-expect-error exec not a function
    expect(codeOf(() => createSpecGroundedOracle({ contractOf: () => ({}), exec: 1 }))).toBe("spec_exec_not_function");
  });

  it("RealityHarnessError is a real Error carrying code and details", () => {
    try {
      createCommandOracle({ commandOf: () => undefined, timeoutMs: -1 });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(RealityHarnessError);
      expect((err as RealityHarnessError).code).toBe("command_timeout_invalid");
      expect((err as RealityHarnessError).details).toBeDefined();
    }
  });
});

describe("reality harness - gate adapters (1D)", () => {
  const proofContract = strongExecutionContract({ allowedOracleKinds: ["static_analysis"] });

  it("proof-gate adapter maps proven -> passed", async () => {
    const proof: Proof<number> = () => ({ proven: true, evidence: "re-derived independently" });
    const harness = createRealityHarness().register(
      createProofOracle({ id: "proof", kind: "static_analysis", trustTier: "strong", proof, resultOf: () => 42 })
    );
    expect((await harness.verify({ subject: SUBJECT, contract: proofContract })).status).toBe("passed");
  });

  it("proof-gate adapter maps a nonzero-exit refutation -> failed", async () => {
    const proof: Proof<number> = () => ({ proven: false, failure: "nonzero_exit", evidence: "check exit 1" });
    const harness = createRealityHarness().register(
      createProofOracle({ id: "proof", kind: "static_analysis", trustTier: "strong", proof, resultOf: () => 42 })
    );
    expect((await harness.verify({ subject: SUBJECT, contract: proofContract })).status).toBe("failed");
  });

  it("proof-gate adapter maps a missing/undecidable proof -> oracle_insufficient", async () => {
    const proof: Proof<number> = () => ({ proven: false, failure: "missing", evidence: "no verification command" });
    const harness = createRealityHarness().register(
      createProofOracle({ id: "proof", kind: "static_analysis", trustTier: "strong", proof, resultOf: () => 42 })
    );
    expect((await harness.verify({ subject: SUBJECT, contract: proofContract })).status).toBe("oracle_insufficient");
  });

  it("executed-reality adapter maps pass/fail/insufficient verdicts", async () => {
    const passHarness = createRealityHarness().register(
      createExecutedRealityOracle({
        id: "er",
        base: { instruction: "double the input", model: mockModel('echo "REALITY_VERDICT: PASS"'), execute: bashExecute }
      })
    );
    expect((await passHarness.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe("passed");

    const failHarness = createRealityHarness().register(
      createExecutedRealityOracle({
        id: "er",
        base: { instruction: "double the input", model: mockModel('echo "REALITY_VERDICT: FAIL: wrong"'), execute: bashExecute }
      })
    );
    expect((await failHarness.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe("failed");

    const insufficientHarness = createRealityHarness().register(
      createExecutedRealityOracle({
        id: "er",
        base: { instruction: "double the input", model: mockModel(null), execute: bashExecute }
      })
    );
    expect((await insufficientHarness.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe(
      "oracle_insufficient"
    );
  });

  it("spec-grounded adapter maps the four acceptance cases", async () => {
    const strongCheckContract: SpecContract = {
      deliverables: [],
      statedCheck: { command: "run", expected: { kind: "exit_zero" } },
      properties: [],
      sizeLimits: [],
      examples: []
    };
    const verified = createRealityHarness().register(
      createSpecGroundedOracle({
        id: "spec",
        contractOf: () => strongCheckContract,
        exec: async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_V_OK", exitCode: 0 })
      })
    );
    expect((await verified.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe("passed");

    const failed = createRealityHarness().register(
      createSpecGroundedOracle({
        id: "spec",
        contractOf: () => strongCheckContract,
        exec: async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_V_DIFF", exitCode: 1 })
      })
    );
    expect((await failed.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe("failed");

    const weakOnlyContract: SpecContract = {
      deliverables: ["/app/out.json"],
      statedCheck: null,
      properties: [],
      sizeLimits: [],
      examples: []
    };
    const warned = createRealityHarness().register(
      createSpecGroundedOracle({
        id: "spec",
        contractOf: () => weakOnlyContract,
        exec: async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_EXISTS", exitCode: 0 })
      })
    );
    expect(
      (await warned.verify({ subject: SUBJECT, contract: strongExecutionContract({ requiredTrustTier: "weak" }) })).status
    ).toBe("warning");

    const keepTryingContract: SpecContract = {
      deliverables: [],
      statedCheck: null,
      properties: [{ kind: "runs", command: "make test" }],
      sizeLimits: [],
      examples: []
    };
    const keepTrying = createRealityHarness().register(
      createSpecGroundedOracle({
        id: "spec",
        contractOf: () => keepTryingContract,
        exec: async (): Promise<SpecExecResult> => ({ stdout: "OMEGA_V_INSUFFICIENT: no runner", exitCode: 0 })
      })
    );
    expect((await keepTrying.verify({ subject: SUBJECT, contract: strongExecutionContract() })).status).toBe(
      "oracle_insufficient"
    );
  });

  it("spec-grounded adapter reports commandless public mechanisms as unverified warning, not failure", async () => {
    const contract: SpecContract = {
      deliverables: ["/app/headless_terminal.py"],
      statedCheck: null,
      properties: [{ kind: "python_callable", path: "/app/headless_terminal.py", functions: ["HeadlessTerminal"] }],
      requiredMechanisms: ["Supports interactive programs."],
      mechanismGroundings: [],
      sizeLimits: [],
      examples: []
    };
    const harness = createRealityHarness().register(
      createSpecGroundedOracle({
        id: "spec",
        contractOf: () => contract,
        exec: async (command): Promise<SpecExecResult> => command.includes("OMEGA_EXISTS")
          ? { stdout: "OMEGA_EXISTS", exitCode: 0 }
          : { stdout: "OMEGA_V_OK", exitCode: 0 }
      })
    );

    expect((await harness.verify({
      subject: SUBJECT,
      contract: strongExecutionContract({ requiredTrustTier: "weak" })
    })).status).toBe("warning");
  });

  it("reads subject/contract/metadata from the run context", async () => {
    let seen: RealityOracleRunContext | undefined;
    const harness = createRealityHarness().register(
      createRealityOracle({
        id: "ctx",
        kind: "execution",
        trustTier: "strong",
        run: (ctx) => {
          seen = ctx;
          return { checks: [{ id: "c", status: "passed", assertions: ["ok"] }] };
        }
      })
    );
    await harness.verify({ subject: SUBJECT, contract: strongExecutionContract(), metadata: { run: "1" } });
    expect(seen?.subject.id).toBe("omega-core-phase-1");
    expect(seen?.metadata?.run).toBe("1");
  });
});
