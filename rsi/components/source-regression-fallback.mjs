// source-regression-fallback - pure policy helpers for source rollback.
//
// Runtime code owns git refs, manifests, and process restarts. This component
// only decides whether an active Matrix manifest contains a safe fallback target
// and whether post-promotion health evidence is severe enough to use it.

import { fileURLToPath } from "node:url";

export const SOURCE_REGRESSION_FALLBACK_PROTOCOL = "omega-source-regression-fallback/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanCommit(value) {
  const text = cleanText(value, 80);
  return /^[0-9a-f]{7,40}$/i.test(text) ? text : "";
}

export function sourceFallbackTarget(activeMatrix = {}) {
  const evidence = activeMatrix && activeMatrix.promotionEvidence || {};
  const advance = evidence.sourceLiveAdvance || {};
  const previousCommit = cleanCommit(advance.from);
  const currentCommit = cleanCommit(advance.to || activeMatrix.sourceCommit);
  if (!previousCommit) {
    return {
      ok: false,
      protocol: SOURCE_REGRESSION_FALLBACK_PROTOCOL,
      reason: "active matrix has no previous source-live commit",
    };
  }
  if (!currentCommit) {
    return {
      ok: false,
      protocol: SOURCE_REGRESSION_FALLBACK_PROTOCOL,
      reason: "active matrix has no promoted source commit",
      previousCommit,
    };
  }
  if (previousCommit === currentCommit) {
    return {
      ok: false,
      protocol: SOURCE_REGRESSION_FALLBACK_PROTOCOL,
      reason: "previous and current source commits are identical",
      previousCommit,
      currentCommit,
    };
  }
  return {
    ok: true,
    protocol: SOURCE_REGRESSION_FALLBACK_PROTOCOL,
    matrixId: cleanText(activeMatrix.matrixId, 180),
    proposalId: cleanText(activeMatrix.proposalId, 180),
    previousCommit,
    currentCommit,
    sourceLiveRef: cleanText(activeMatrix.sourceLiveRef || "refs/heads/rsi/source/live", 120),
  };
}

export function sourceRegressionFallbackVerdict({
  activeMatrix = {},
  progress = {},
} = {}, opts = {}) {
  const target = sourceFallbackTarget(activeMatrix);
  if (!target.ok) {
    return { ok: false, shouldFallback: false, reason: target.reason, target };
  }
  const totals = progress && progress.totals || {};
  const pass = Math.max(0, Number(totals.pass) || 0);
  const fail = Math.max(0, Number(totals.fail) || 0);
  const skip = Math.max(0, Number(totals.skip) || 0);
  const judged = pass + fail;
  const uniqueTasks = Math.max(0, Number(totals.uniqueTasks) || judged + skip);
  const minFails = Math.max(1, Number(opts.minFails ?? 12) | 0);
  const minJudged = Math.max(1, Number(opts.minJudged ?? 12) | 0);
  const maxCoveredAccuracy = Math.min(1, Math.max(0, Number(opts.maxCoveredAccuracy ?? 0.35)));
  const failToPassRatio = Math.max(1, Number(opts.failToPassRatio ?? 2));
  const coveredAccuracy = judged ? pass / judged : null;
  const failureDominates = fail >= Math.max(minFails, pass * failToPassRatio);
  const lowAccuracy = coveredAccuracy != null && coveredAccuracy <= maxCoveredAccuracy;
  const shouldFallback = judged >= minJudged && failureDominates && lowAccuracy;
  return {
    ok: true,
    shouldFallback,
    reason: shouldFallback
      ? "post-promotion failures dominate fresh judged outcomes"
      : "fallback threshold not met",
    target,
    evidence: {
      pass,
      fail,
      skip,
      judged,
      uniqueTasks,
      coveredAccuracy,
      minFails,
      minJudged,
      maxCoveredAccuracy,
      failToPassRatio,
    },
  };
}

export function runSourceRegressionFallbackSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("[source-regression-fallback-selftest] FAIL " + name);
    }
  };
  const activeMatrix = {
    matrixId: "m1",
    proposalId: "src-a",
    sourceCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    promotionEvidence: {
      sourceLiveAdvance: {
        from: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        to: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
    },
  };
  ok("extracts fallback target", sourceFallbackTarget(activeMatrix).previousCommit.startsWith("aaaa"));
  ok("rejects missing target", sourceFallbackTarget({}).ok === false);
  ok("does not fallback on skips only", sourceRegressionFallbackVerdict({
    activeMatrix,
    progress: { totals: { pass: 0, fail: 0, skip: 20, uniqueTasks: 20 } },
  }).shouldFallback === false);
  ok("fallbacks on dominated failures", sourceRegressionFallbackVerdict({
    activeMatrix,
    progress: { totals: { pass: 3, fail: 18, skip: 1, uniqueTasks: 22 } },
  }).shouldFallback === true);
  ok("does not fallback on healthy mixed progress", sourceRegressionFallbackVerdict({
    activeMatrix,
    progress: { totals: { pass: 8, fail: 10, skip: 1, uniqueTasks: 19 } },
  }).shouldFallback === false);
  console.log("[source-regression-fallback-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = runSourceRegressionFallbackSelftest() ? 0 : 1;
}
