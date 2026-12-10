// RESEARCH:
//   Principle: an RSI loop cannot improve truth by consulting a signal downstream
//   of its own belief. Close each control loop with an execution-grounded reality
//   bit before spending more depth, mirroring scientific experiment cycles and
//   human team review: propose -> test against the world -> update the ledger.
//   Math: deterministic set-membership policy over benchmarks with explicit
//   fail-closed guards for missing matrix mode or missing execution oracle.
//   Prior work: Popperian falsification, Goodhart/Data-Processing failures in
//   self-evaluation, and the project transcript law: verify by execution, not
//   opinion; no organ grades its own success criterion.

const DEFAULT_SINGLE_PASS_BENCHES = Object.freeze(["arc", "gaia", "finance"]);

export function normalizeBenchmark(value) {
  return String(value || "").trim().toLowerCase();
}

export function parseBenchmarkList(value, fallback = DEFAULT_SINGLE_PASS_BENCHES) {
  const source = Array.isArray(value)
    ? value
    : String(value == null ? "" : value)
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  if (!source.length) return [...fallback];
  if (source.some((x) => normalizeBenchmark(x) === "none")) return [];
  return [...new Set(source.map(normalizeBenchmark).filter(Boolean))];
}

export function shouldUseSinglePassCertification({
  matrixV2 = false,
  benchmark = "",
  executionOracle = true,
  singlePassBenchmarks = DEFAULT_SINGLE_PASS_BENCHES,
} = {}) {
  if (!matrixV2 || !executionOracle) return false;
  const bench = normalizeBenchmark(benchmark);
  if (!bench) return false;
  return new Set(parseBenchmarkList(singlePassBenchmarks)).has(bench);
}

export function shouldBypassForcedFinalizeForCertification({
  benchmark = "",
  singlePassCertification = false,
  hasGradableCandidate = false,
} = {}) {
  if (!singlePassCertification || hasGradableCandidate) return false;
  return false;
}

export function shouldBypassAdvisoryTriangulationForCertification({
  singlePassCertification = false,
  hasGradableCandidate = false,
} = {}) {
  return !!(singlePassCertification && hasGradableCandidate);
}

export function shouldBypassArcTtaForCertification({
  singlePassCertification = false,
  directCertification = false,
  anyTrainPassing = false,
  allowNoTrainTta = false,
  allowTrainPassTta = false,
} = {}) {
  if (!singlePassCertification || !directCertification) return false;
  if (anyTrainPassing) return !allowTrainPassTta;
  return !allowNoTrainTta;
}

export function shouldReuseSinglePassVerdict({
  singlePassCertification = false,
  certified = false,
  inFlight = false,
  hasVerdict = false,
} = {}) {
  return !!(singlePassCertification && certified && !inFlight && hasVerdict);
}

export function shouldReuseTerminalOracleVerdict({
  ledgered = false,
  hasVerdict = false,
  inFlight = false,
  allowRegrade = false,
} = {}) {
  return !!(ledgered && hasVerdict && !inFlight && !allowRegrade);
}

export function shouldSkipFinalSinglePassVerification({
  hasVerdict = false,
  inFlight = false,
  allowRegrade = false,
} = {}) {
  return !!(hasVerdict && !inFlight && !allowRegrade);
}

export function shouldPreserveVerifiedWin({
  won = false,
  hasOkVerdict = false,
} = {}) {
  return !!(won && hasOkVerdict);
}

export function shouldDeferEarlyCertificationUntilReady({
  earlyCertification = false,
  singlePassCertification = false,
  hasNewCandidate = false,
  requireReadyCandidate = false,
  hasReadyCandidate = false,
} = {}) {
  return !!(earlyCertification && singlePassCertification && hasNewCandidate && requireReadyCandidate && !hasReadyCandidate);
}

export function shouldDeferSinglePassVerificationUntilReady({
  finalCertification = false,
  singlePassCertification = false,
  requireReadyCandidate = false,
  hasReadyCandidate = false,
} = {}) {
  return !!(!finalCertification && singlePassCertification && requireReadyCandidate && !hasReadyCandidate);
}

export function societyCertificationTimingPolicy({
  benchmark = "",
  singlePassOneWave = false,
  budgetMs = 300000,
  env = {},
} = {}) {
  const bench = normalizeBenchmark(benchmark);
  const resolvedBudgetMs = Math.max(1, Number(budgetMs || 300000));
  if (!singlePassOneWave || bench !== "arc") return { perSubtaskMs: resolvedBudgetMs, maxWallClockMs: resolvedBudgetMs };

  const delegateMs = Math.max(1, Number(env.OMEGA_ORG_ARC_DELEGATE_MS || env.OMEGA_ORG_NESTED_AGENT_MS || 180000));
  const configured = Number(env.OMEGA_ORG_ARC_SINGLE_PASS_PER_SUBTASK_MS || 0);
  const perSubtaskMs = Math.max(30000, configured || (delegateMs + 15000));
  const configuredWall = Number(env.OMEGA_ORG_ARC_SINGLE_PASS_WALL_MS || 0);
  const arcWall = Number(env.OMEGA_ORG_ARC_WALL_MS || env.OMEGA_ORG_ARC_BUDGET_MS || 0);
  const defaultWall = Math.max(resolvedBudgetMs, arcWall || 0, (delegateMs * 3) + 60000);
  const maxWallClockMs = Math.max(perSubtaskMs, configuredWall || defaultWall);
  return { perSubtaskMs, delegateMs, maxWallClockMs };
}

export function explainCertificationPolicy(opts = {}) {
  const active = shouldUseSinglePassCertification(opts);
  if (active) return { mode: "single-pass-certify", reason: "matrix-v2 execution oracle closes the loop after one society pass" };
  if (!opts.matrixV2) return { mode: "rsi-depth", reason: "matrix-v2 disabled" };
  if (!opts.executionOracle) return { mode: "rsi-depth", reason: "no execution oracle available" };
  return { mode: "rsi-depth", reason: "benchmark not in single-pass certification set" };
}

export function runCertificationPolicySelftest() {
  const cases = [
    ["default gaia", shouldUseSinglePassCertification({ matrixV2: true, benchmark: "gaia" }) === true],
    ["default finance", shouldUseSinglePassCertification({ matrixV2: true, benchmark: "finance" }) === true],
    ["default arc on", shouldUseSinglePassCertification({ matrixV2: true, benchmark: "arc" }) === true],
    ["configured arc on", shouldUseSinglePassCertification({ matrixV2: true, benchmark: "arc", singlePassBenchmarks: "arc,gaia,finance" }) === true],
    ["matrix guard", shouldUseSinglePassCertification({ matrixV2: false, benchmark: "arc", singlePassBenchmarks: "arc" }) === false],
    ["oracle guard", shouldUseSinglePassCertification({ matrixV2: true, benchmark: "arc", executionOracle: false, singlePassBenchmarks: "arc" }) === false],
    ["none disables", parseBenchmarkList("none").length === 0],
    ["arc single-pass allows no-candidate finalizer", shouldBypassForcedFinalizeForCertification({ benchmark: "arc", singlePassCertification: true, hasGradableCandidate: false }) === false],
    ["candidate keeps finalizer gate closed", shouldBypassForcedFinalizeForCertification({ benchmark: "arc", singlePassCertification: true, hasGradableCandidate: true }) === false],
    ["gaia finalizer unchanged", shouldBypassForcedFinalizeForCertification({ benchmark: "gaia", singlePassCertification: true, hasGradableCandidate: false }) === false],
    ["single-pass candidate skips advisory triangulation", shouldBypassAdvisoryTriangulationForCertification({ singlePassCertification: true, hasGradableCandidate: true }) === true],
    ["no candidate keeps advisory path available", shouldBypassAdvisoryTriangulationForCertification({ singlePassCertification: true, hasGradableCandidate: false }) === false],
    ["direct single-pass no-train skips ARC TTA", shouldBypassArcTtaForCertification({ singlePassCertification: true, directCertification: true, anyTrainPassing: false }) === true],
    ["direct single-pass train-pass skips ARC TTA", shouldBypassArcTtaForCertification({ singlePassCertification: true, directCertification: true, anyTrainPassing: true }) === true],
    ["env override keeps no-train ARC TTA available", shouldBypassArcTtaForCertification({ singlePassCertification: true, directCertification: true, anyTrainPassing: false, allowNoTrainTta: true }) === false],
    ["env override keeps train-pass ARC TTA available", shouldBypassArcTtaForCertification({ singlePassCertification: true, directCertification: true, anyTrainPassing: true, allowTrainPassTta: true }) === false],
    ["single-pass certified verdict can be reused", shouldReuseSinglePassVerdict({ singlePassCertification: true, certified: true, hasVerdict: true }) === true],
    ["in-flight verdict is not reused", shouldReuseSinglePassVerdict({ singlePassCertification: true, certified: true, inFlight: true, hasVerdict: true }) === false],
    ["missing verdict is not reused", shouldReuseSinglePassVerdict({ singlePassCertification: true, certified: true, hasVerdict: false }) === false],
    ["ledgered terminal oracle verdict can be reused", shouldReuseTerminalOracleVerdict({ ledgered: true, hasVerdict: true }) === true],
    ["unledgered terminal oracle verdict is not reused", shouldReuseTerminalOracleVerdict({ ledgered: false, hasVerdict: true }) === false],
    ["terminal oracle regrade escape hatch disables reuse", shouldReuseTerminalOracleVerdict({ ledgered: true, hasVerdict: true, allowRegrade: true }) === false],
    ["final single-pass skips when a terminal verdict already exists", shouldSkipFinalSinglePassVerification({ hasVerdict: true }) === true],
    ["final single-pass does not skip without a verdict", shouldSkipFinalSinglePassVerification({ hasVerdict: false }) === false],
    ["final single-pass regrade escape hatch disables skip", shouldSkipFinalSinglePassVerification({ hasVerdict: true, allowRegrade: true }) === false],
    ["execution-proven win is preserved", shouldPreserveVerifiedWin({ won: true, hasOkVerdict: true }) === true],
    ["unproven win is not preserved", shouldPreserveVerifiedWin({ won: true, hasOkVerdict: false }) === false],
    ["early certification defers until ready", shouldDeferEarlyCertificationUntilReady({ earlyCertification: true, singlePassCertification: true, hasNewCandidate: true, requireReadyCandidate: true, hasReadyCandidate: false }) === true],
    ["early certification proceeds when ready", shouldDeferEarlyCertificationUntilReady({ earlyCertification: true, singlePassCertification: true, hasNewCandidate: true, requireReadyCandidate: true, hasReadyCandidate: true }) === false],
    ["normal final certification is not deferred", shouldDeferEarlyCertificationUntilReady({ earlyCertification: false, singlePassCertification: true, hasNewCandidate: true, requireReadyCandidate: true, hasReadyCandidate: false }) === false],
    ["non-final verification defers until ready", shouldDeferSinglePassVerificationUntilReady({ finalCertification: false, singlePassCertification: true, requireReadyCandidate: true, hasReadyCandidate: false }) === true],
    ["final verification is allowed without ready candidate", shouldDeferSinglePassVerificationUntilReady({ finalCertification: true, singlePassCertification: true, requireReadyCandidate: true, hasReadyCandidate: false }) === false],
    ["ready candidate allows non-final verification", shouldDeferSinglePassVerificationUntilReady({ finalCertification: false, singlePassCertification: true, requireReadyCandidate: true, hasReadyCandidate: true }) === false],
    ["non-arc timing keeps budget", societyCertificationTimingPolicy({ benchmark: "gaia", singlePassOneWave: true, budgetMs: 1234 }).perSubtaskMs === 1234],
    ["non-arc timing wall keeps budget", societyCertificationTimingPolicy({ benchmark: "gaia", singlePassOneWave: true, budgetMs: 1234 }).maxWallClockMs === 1234],
    ["arc timing derives delegate margin", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: { OMEGA_ORG_ARC_DELEGATE_MS: "40000" } }).perSubtaskMs === 55000],
    ["arc timing has floor", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: { OMEGA_ORG_ARC_DELEGATE_MS: "1" } }).perSubtaskMs === 30000],
    ["arc timing override wins", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: { OMEGA_ORG_ARC_SINGLE_PASS_PER_SUBTASK_MS: "77777" } }).perSubtaskMs === 77777],
    ["arc default delegate matches runtime", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: {} }).delegateMs === 180000],
    ["arc wall covers nested roles", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: { OMEGA_ORG_ARC_DELEGATE_MS: "40000" } }).maxWallClockMs >= 180000],
    ["arc explicit wall override wins", societyCertificationTimingPolicy({ benchmark: "arc", singlePassOneWave: true, budgetMs: 180000, env: { OMEGA_ORG_ARC_SINGLE_PASS_WALL_MS: "222222" } }).maxWallClockMs === 222222],
  ];
  const pass = cases.filter(([, ok]) => ok).length;
  const fail = cases.length - pass;
  console.log(`[certification-policy-selftest] ${pass} pass / ${fail} fail`);
  for (const [name, ok] of cases) if (!ok) console.log(`  FAIL ${name}`);
  return fail === 0;
}

if (process.argv[1] && process.argv[1].endsWith("certification-policy.mjs") && process.argv.includes("--selftest")) {
  process.exitCode = runCertificationPolicySelftest() ? 0 : 1;
}
