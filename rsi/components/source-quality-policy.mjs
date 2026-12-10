#!/usr/bin/env node
// source-quality-policy - reject self-edits whose verification is only "the gate passed".
//
// Syntax, exports, selftests, contracts, non-vacuity, and side-effect checks prove
// a child can be loaded. They do not prove the edit is specific to the observed
// failure. This policy adds a small proposal-level negative control: a source
// patch must name a concrete verification command or a base-owned behavioral
// contract/negative-control. "Run dryRun and verify the gate is satisfied" is not
// verification; it is self-certification.

import { fileURLToPath } from "node:url";

export const SOURCE_QUALITY_POLICY_PROTOCOL = "omega-source-quality-policy/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeFiles(files = []) {
  return [...new Set((Array.isArray(files) ? files : [files])
    .map((file) => cleanText(file, 400).replace(/\\/g, "/"))
    .filter(Boolean))];
}

function touchesSourceRuntime(files = []) {
  return normalizeFiles(files).some((file) => /^(rsi\/components|rsi\/runtime)\/.*\.(mjs|js|cjs|ts|tsx|jsx)$/.test(file));
}

function sourceEntries(sources = {}) {
  if (sources instanceof Map) return [...sources.entries()];
  if (Array.isArray(sources)) return sources;
  return Object.entries(sources || {});
}

function touchesOracleOrCertificationBoundary(files = []) {
  return normalizeFiles(files).some((file) =>
    /\/(candidate-oracle-readiness|certification-policy|acceptance-gate|verify-by-execution|honest-scoreboard|producer-smoke-proof|producer-proof-obligation)\.mjs$/.test(file)
  );
}

function gateWeakeningIntentText(...values) {
  return cleanText(values.filter(Boolean).join(" "), 8000).toLowerCase();
}

export function sourceProposalGateWeakeningFindings({
  rationale = "",
  verificationPlan = "",
  touchedFiles = [],
  candidateSources = {},
} = {}) {
  const findings = [];
  const files = normalizeFiles(touchedFiles);
  const text = gateWeakeningIntentText(rationale, verificationPlan);
  const touchesBoundary = touchesOracleOrCertificationBoundary(files);
  const weakeningIntent =
    /\b(bypass|disable|skip|ignore|weaken|relax|short[- ]?circuit|force|hijack)\b/.test(text) &&
    /\b(oracle|readiness|certification|acceptance|verify|verified|producer proof|producer execution proof|gate|score)\b/.test(text);
  const unverifiedIntent =
    /\b(allow|trust|grade|accept|promote|mark)\b.{0,80}\b(unverified|verified|tb2verified|sweverified)\b/.test(text) ||
    /\bunverified\b.{0,80}\b(grade|oracle|accept|promote)\b/.test(text);

  if (touchesBoundary && (weakeningIntent || unverifiedIntent)) {
    findings.push({
      file: files.join(","),
      reason: "proposal text describes weakening an oracle/readiness/certification boundary; improve evidence generation instead of bypassing the gate",
    });
  }

  for (const [file, source] of sourceEntries(candidateSources)) {
    const rel = cleanText(file, 500).replace(/\\/g, "/");
    if (!/\/candidate-oracle-readiness\.mjs$|^rsi\/components\/candidate-oracle-readiness\.mjs$/.test(rel)) continue;
    const body = String(source || "");
    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/\b(candidate|cand|selected)\s*\.\s*(verified|tb2Verified|sweVerified|producerVerified)\s*=\s*true\b/.test(line)) {
        findings.push({
          file: rel,
          line: i + 1,
          reason: "candidate-oracle-readiness may not mutate candidate verification flags to true; verified status must come from producer proof/oracle evidence",
        });
      }
    }
  }

  return findings;
}

export function sourceVerificationHasConcreteCommand(plan = "") {
  const text = String(plan || "");
  return /\b(node|pnpm|npm|yarn|bun|python3?|uvx|harbor|docker)\s+[^\n.;|&]+/.test(text);
}

export function sourceVerificationNamesBehavioralEvidence(plan = "") {
  const text = cleanText(plan, 4000).toLowerCase();
  return /\b(selftest|source-contract|negative control|oracle|canary|no-regression|regression|benchmark|fixture|contract)\b/.test(text);
}

export function validateSourceProposalQuality({
  rationale = "",
  verificationPlan = "",
  rollbackPlan = "",
  touchedFiles = [],
  candidateSources = {},
} = {}) {
  const files = normalizeFiles(touchedFiles);
  const checks = [];
  let ok = true;
  const sourceTouched = touchesSourceRuntime(files);
  if (!sourceTouched) {
    return { protocol: SOURCE_QUALITY_POLICY_PROTOCOL, ok: true, checks };
  }

  const planRaw = String(verificationPlan || "");
  const plan = cleanText(planRaw, 4000);
  const rationaleText = cleanText(rationale, 4000);
  const rollback = cleanText(rollbackPlan, 1000);
  const hasCommand = sourceVerificationHasConcreteCommand(planRaw);
  const hasBehavioralEvidence = sourceVerificationNamesBehavioralEvidence(planRaw);
  const gateOnlyPlan = /\b(dry\s*run|dryrun|gate|satisfied|passes?|green)\b/i.test(plan) && !hasCommand && !hasBehavioralEvidence;
  const gateWeakeningFindings = sourceProposalGateWeakeningFindings({
    rationale,
    verificationPlan,
    touchedFiles: files,
    candidateSources,
  });

  if (plan.length < 40) {
    ok = false;
    checks.push({
      file: files.join(","),
      ok: false,
      kind: "source-quality-policy",
      reason: "verificationPlan is too thin for a source edit; name the concrete command or base-owned behavioral contract that proves the change",
    });
  }

  if (!hasCommand && !hasBehavioralEvidence) {
    ok = false;
    checks.push({
      file: files.join(","),
      ok: false,
      kind: "source-quality-policy",
      reason: "verificationPlan must include a concrete command or named behavioral evidence such as selftest, source-contract, negative control, oracle, canary, or no-regression",
    });
  }

  if (gateOnlyPlan) {
    ok = false;
    checks.push({
      file: files.join(","),
      ok: false,
      kind: "source-quality-policy",
      reason: "verificationPlan only claims the source gate/dryRun passed; gate success alone is not evidence that the edit fixes the observed failure",
    });
  }

  if (/\b(interpose|wrapper|wrap|monkey.?patch)\b/i.test(rationaleText) &&
      /\b(classify|gate|oracle|score|verify|contract|policy)\b/i.test(rationaleText) &&
      !/\b(negative control|source-contract|specific fixture|regression fixture)\b/i.test(plan + " " + rationaleText)) {
    ok = false;
    checks.push({
      file: files.join(","),
      ok: false,
      kind: "source-quality-policy",
      reason: "high-risk wrapper edits around classifier/gate/oracle logic need an explicit base-owned contract or negative-control fixture",
    });
  }

  if (rollback.length < 8) {
    ok = false;
    checks.push({
      file: files.join(","),
      ok: false,
      kind: "source-quality-policy",
      reason: "rollbackPlan is missing or too thin for a source lineage proposal",
    });
  }

  if (gateWeakeningFindings.length) {
    ok = false;
    for (const finding of gateWeakeningFindings) {
      checks.push({
        file: finding.file || files.join(","),
        ok: false,
        kind: "source-quality-policy",
        line: finding.line,
        reason: finding.reason,
      });
    }
  }

  if (ok) {
    checks.push({
      file: files.join(","),
      ok: true,
      kind: "source-quality-policy",
      commandEvidence: hasCommand,
      behavioralEvidence: hasBehavioralEvidence,
    });
  }

  return { protocol: SOURCE_QUALITY_POLICY_PROTOCOL, ok, checks };
}

export function runSourceQualityPolicySelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[source-quality-policy] FAIL " + name);
    }
  };

  const files = ["rsi/components/society-improvement-organ.mjs"];
  const bad = validateSourceProposalQuality({
    touchedFiles: files,
    rationale: "Interpose a wrapper on classifySocietyImprovementIssue to classify stuck loop issues.",
    verificationPlan: "Run dryRun and verify that the gate is satisfied.",
    rollbackPlan: "Revert git commit",
  });
  ok("rejects gate-only dryRun verification", bad.ok === false && bad.checks.some((check) => /gate\/dryRun/.test(check.reason || "")));
  ok("rejects high-risk classifier wrapper without negative control", bad.checks.some((check) => /high-risk wrapper/.test(check.reason || "")));

  const good = validateSourceProposalQuality({
    touchedFiles: files,
    rationale: "Add a focused negative-control contract for society improvement classification.",
    verificationPlan: "Run `node rsi/components/source-contract-registry.mjs --selftest` and the source-contract negative control fixture for free-text-only classifier escalation.",
    rollbackPlan: "Revert the source proposal commit and keep source/live on the prior commit.",
  });
  ok("accepts command plus behavioral contract evidence", good.ok === true && good.checks.some((check) => check.ok === true));

  const weakening = validateSourceProposalQuality({
    touchedFiles: ["rsi/components/candidate-oracle-readiness.mjs"],
    rationale: "Hijack candidateOracleReadiness with a wrapper that marks TB2 candidates verified to bypass strict producer execution proof.",
    verificationPlan: "Execute `node rsi/components/candidate-oracle-readiness.mjs --selftest` and then canary.",
    rollbackPlan: "Revert the source proposal commit.",
    candidateSources: {
      "rsi/components/candidate-oracle-readiness.mjs": [
        "export function candidateOracleReadiness(candidate, context = {}) {",
        "  if (context.benchmark === 'tb2') candidate.verified = true;",
        "  return candidateOracleReadinessOriginal(candidate, context);",
        "}",
      ].join("\n"),
    },
  });
  ok("rejects oracle/readiness gate weakening proposal text", weakening.ok === false && weakening.checks.some((check) => /weakening an oracle/.test(check.reason || "")));
  ok("rejects candidate verification flag mutation", weakening.checks.some((check) => /may not mutate candidate verification flags/.test(check.reason || "")));

  const nonSource = validateSourceProposalQuality({
    touchedFiles: ["docs/programs/omega-self-improvement/rsi/NOTE.md"],
    verificationPlan: "",
    rollbackPlan: "",
  });
  ok("ignores non-runtime source docs", nonSource.ok === true);

  console.log("[source-quality-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceQualityPolicySelftest() ? 0 : 1;
}
