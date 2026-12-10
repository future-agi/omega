// RealityOracleInput: oracles are the verifiers that write receipts. A reality harness picks the
// ones a contract allows, strongest first, and records what they found. A harness started with
// `defineHarness({ oracles })` registers yours next to its built-in command oracle.
import {
  createGroundTruthContract,
  createRealityHarness,
  type GroundTruthCheckInput,
  type RealityOracleInput
} from "@omega/core";

const subject = { kind: "release", id: "support-bot@2.1.0" };
const check = (id: string, status: GroundTruthCheckInput["status"]): GroundTruthCheckInput =>
  ({ id, status, assertions: [`${id} ${status}`] });

const releaseSuite: RealityOracleInput = {
  id: "release-suite", // (1)
  kind: "execution",
  trustTier: "strong", // (2)
  version: "ci-2026.09",
  run: () => ({ checks: [check("suite", "passed")] }) // (3)
};
const judge: RealityOracleInput = {
  id: "judge",
  kind: "model_judge",
  trustTier: "weak",
  run: () => ({ checks: [check("judge", "passed")] })
};
const crashing: RealityOracleInput = {
  id: "flaky-probe",
  kind: "execution",
  trustTier: "strong",
  run: () => {
    throw new Error("probe crashed");
  }
};
const selfCheck: RealityOracleInput = {
  id: "self-check", kind: "static_analysis", trustTier: "strong", independent: false, // (4)
  run: () => ({ checks: [check("lint", "passed")] })
};
const fuzzer = (finds: boolean): RealityOracleInput => ({
  id: "fuzzer", kind: "execution", trustTier: "strong", role: "refuter", // (5)
  run: () => ({ checks: [check("fuzz", finds ? "failed" : "passed")] })
});

export async function main() {
  const contract = createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution", "model_judge", "static_analysis"]
  });
  const agree = { ...contract, quorum: { minDecisiveOracles: 2, minIndependentOracles: 2 } };
  const refute = { ...contract, quorum: { ...agree.quorum, requireRefutation: true } };
  const verify = (oracles: RealityOracleInput[], governing = contract) =>
    createRealityHarness({ oracles }).verify({ subject, contract: governing });
  return {
    strongestFirst: await verify([judge, releaseSuite]),
    onlyWeak: await verify([judge]),
    crashThenPass: await verify([crashing, releaseSuite]),
    selfCheckInQuorum: await verify([releaseSuite, selfCheck], agree),
    refuterCleared: await verify([releaseSuite, fuzzer(false)], refute),
    refuterFound: await verify([releaseSuite, fuzzer(true)], refute)
  };
}

export async function deterministic() {
  const contract = createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const echoesMetadata: RealityOracleInput = {
    id: "smoke",
    kind: "execution",
    trustTier: "strong",
    run: (ctx) => ({ checks: [check(`smoke-${String(ctx.metadata?.buildId)}`, "passed")] }) // (1)
  };
  const harness = createRealityHarness({
    oracles: [echoesMetadata],
    now: () => Date.UTC(2026, 8, 24, 10), // (2)
    newId: (prefix) => `${prefix}_build-81`
  });
  return harness.verify({ subject, contract, metadata: { buildId: "81" } }); // (3)
}

if (process.argv[1] === import.meta.filename) await main();
