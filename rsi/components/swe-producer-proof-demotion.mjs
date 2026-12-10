#!/usr/bin/env node
// swe-producer-proof-demotion - demote SWE candidates proven invalid by producer proof.
//
// Candidate admission checks clean task-base apply status, but producer proof is
// the runtime path that actually applies the selected patch inside the SWE image.
// If producer proof reports patchApplied=false, the candidate is not gradeable
// progress; it should become rejected repair evidence instead of blocking repair
// as a nonempty patch.

import { fileURLToPath } from "node:url";

export const SWE_PRODUCER_PROOF_DEMOTION_PROTOCOL = "omega-swe-producer-proof-demotion/v0";

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("swe")) return "swe";
  return s || "general";
}

export function sweProducerProofDemotionDecision({
  benchmark = "",
  candidate = null,
  candidateIndex = -1,
  result = null,
  source = "",
} = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const r = result && typeof result === "object" ? result : {};
  const patch = String(c.patch || "");
  const base = {
    protocol: SWE_PRODUCER_PROOF_DEMOTION_PROTOCOL,
    benchmark: normBenchmark(benchmark),
    candidateIndex: Number.isInteger(candidateIndex) ? candidateIndex : Number(candidateIndex),
    source: clean(source, 120),
    shouldDemote: false,
    reason: "",
  };

  if (base.benchmark !== "swe") return { ...base, reason: "not-swe" };
  if (!patch.trim()) return { ...base, reason: "no-patch-candidate" };
  if (c.sweVerified === true) return { ...base, reason: "already-verified" };
  if (r.patchApplied !== false) return { ...base, reason: "producer-proof-did-not-prove-apply-failure" };

  const detail = clean([r.stderr, r.stdout, r.reason, r.next].filter(Boolean).join("\n"), 1400);
  const reason = "swe producer proof patch apply failed";
  return {
    ...base,
    shouldDemote: true,
    reason,
    detail,
    admission: {
      accepted: false,
      reason: reason + ": patch did not apply in producer proof",
      applyStatus: {
        ok: false,
        reason: "patch did not apply in producer proof",
        detail,
      },
    },
  };
}

export function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("[swe-producer-proof-demotion] FAIL " + name); } };

  const bad = sweProducerProofDemotionDecision({
    benchmark: "swe",
    candidateIndex: 2,
    candidate: { patch: "diff --git a/x b/x\n" },
    result: { patchApplied: false, stderr: "error: corrupt patch at line 12" },
    source: "auto-swe-smoke-first",
  });
  ok("demotes unverified patch apply failure", bad.shouldDemote && /producer proof/.test(bad.reason) && bad.admission.applyStatus.ok === false);
  ok("carries stderr detail", /corrupt patch/.test(bad.detail));

  const verified = sweProducerProofDemotionDecision({
    benchmark: "swe",
    candidate: { patch: "diff", sweVerified: true },
    result: { patchApplied: false },
  });
  ok("does not demote verified candidate", !verified.shouldDemote && verified.reason === "already-verified");

  const tb2 = sweProducerProofDemotionDecision({
    benchmark: "tb2",
    candidate: { patch: "diff" },
    result: { patchApplied: false },
  });
  ok("ignores non-swe", !tb2.shouldDemote && tb2.reason === "not-swe");

  const noFailure = sweProducerProofDemotionDecision({
    benchmark: "swe",
    candidate: { patch: "diff" },
    result: { patchApplied: true },
  });
  ok("requires explicit apply failure", !noFailure.shouldDemote);

  console.log("[swe-producer-proof-demotion-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
