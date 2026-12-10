// RSIGOV-006: exercise the actual proposal, selection and promotion entrypoints.
// Candidate-ready rows deliberately carry pre-tightening ordinary-source decisions
// and omit the protected path from their hints. Only git's candidate view exposes it.
// All git/state writes belong to fresh local fixtures; no provider or canary runs.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MATRIX_FEEDBACK_ORGAN_FILE_HINTS, matrixFeedbackActuationPolicy } from "./matrix-feedback-loop.mjs";
import { ORGAN_FILE_HINTS, matrixMissionGoalActuationPolicy } from "./matrix-mission-policy.mjs";
import { societyOrganCatalog } from "./organ-catalog.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DRIVERS = [
  "rsi/components/society-mutation-evaluator.mjs",
  "rsi/components/society-mutation-actuator.mjs",
];
const ALLOWED = "rsi/runtime/omega-org/society-genome-runtime.mjs";
const TMP = mkdtempSync(resolve(tmpdir(), "rsigov-006-stages-"));
const LIVE = resolve(TMP, "live");
const CTX = resolve(TMP, "ctx");
after(() => rmSync(TMP, { recursive: true, force: true }));

// The substrate binds state paths at import time. Do not inherit a live matrix,
// proposer identity, provider environment or git configuration into the fixture.
for (const key of Object.keys(process.env)) {
  if (/^(OMEGA_|GIT_)|API_KEY|_TOKEN|VERTEX|GOOGLE_APPLICATION|OPENAI|ANTHROPIC|GEMINI|OPENROUTER/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  OMEGA_CTX: CTX,
  OMEGA_BRAIN_DIR: resolve(CTX, "brain"),
  OMEGA_LIVE_REPO: LIVE,
  OMEGA_CORE_ROOT: resolve(CTX, "core"),
  HOME: resolve(TMP, "home"),
  GIT_NO_LAZY_FETCH: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "init.defaultBranch",
  GIT_CONFIG_VALUE_1: "main",
});
mkdirSync(process.env.HOME, { recursive: true });
const git = (cwd, args, options = {}) => execFileSync("git", [
  "-C", cwd, "-c", "user.name=rsigov-fixture", "-c", "user.email=rsigov-fixture@example.invalid",
  "-c", "commit.gpgsign=false", ...args,
], { encoding: "utf8", ...options }).trim();

mkdirSync(LIVE, { recursive: true });
cpSync(resolve(ROOT, "rsi"), resolve(LIVE, "rsi"), {
  recursive: true,
  filter: (path) => !/(^|\/)(node_modules|\.git|omega-brain|__pycache__|experiments\/data)(\/|$)/.test(path.slice(ROOT.length)),
});
git(LIVE, ["init", "--quiet"]);
git(LIVE, ["add", "--all"]);
git(LIVE, ["commit", "--quiet", "-m", "RSIGOV-006 isolated source fixture"]);

const matrix = await import(pathToFileURL(resolve(ROOT, "rsi/runtime/rsi-git-matrix.mjs")).href);
const { planMatrixAutopilotCycle } = await import(pathToFileURL(resolve(ROOT, "rsi/components/matrix-autopilot.mjs")).href);
const store = matrix.ensureRsiGitStore({ sourceRepo: LIVE });
const proposal = {
  rationale: "Synthetic stage fixture; source-path permission is the property under test, not proposal quality.",
  verificationPlan: "Run the isolated source-path stage controls and compare their path decisions.",
  rollbackPlan: "Discard the isolated candidate; the fixture live source is never activated.",
  expectedMetricDelta: "+1 fixture control",
  proposer: "rsigov-006-fixture",
};

function patchFor(file) {
  const abs = resolve(LIVE, file);
  const before = readFileSync(abs, "utf8");
  // A comment suffices to touch the driver. On the base, later nonvacuity
  // checks may reject it; that must not count as a firewall refusal.
  writeFileSync(abs, before + "\n// RSIGOV-006 isolated touched-path fixture.\n");
  try {
    return git(LIVE, ["diff", "--", file]) + "\n";
  } finally {
    writeFileSync(abs, before);
  }
}

function historicalCandidate(file, index) {
  const patch = patchFor(file);
  const proposalId = "src-rsigov-006-fixture-" + index;
  const forge = resolve(TMP, "candidate-" + index);
  const branch = "rsi/agent/rsigov006/gen/" + index;
  git(TMP, ["clone", "--quiet", store.omegaBare, forge]);
  git(forge, ["checkout", "--quiet", "-B", branch, "origin/rsi/source/live"]);
  const base = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["apply", "-"], { input: patch });
  git(forge, ["add", "--all"]);
  git(forge, ["commit", "--quiet", "-m", "RSIGOV-006 isolated candidate fixture"]);
  const childCommit = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["push", "--quiet", "origin", "HEAD:refs/heads/" + branch]);
  const row = {
    ...proposal,
    protocol: "omega-rsi-source-proposal/v0",
    ts: "2026-01-01T00:00:00.000Z",
    proposalId,
    // Synthetic historical record: not an assertion that today's gate admitted it.
    touchedFiles: [ALLOWED],
    pathGate: { decision: "ordinary-source", allowed: true, files: [ALLOWED], reasons: [] },
    sourceBaseRef: "refs/heads/rsi/source/live",
    sourceBaseCommit: base,
    decision: "candidate-ready",
    branch,
    worktreeRepo: forge,
    runnerScript: resolve(forge, "rsi/runtime/omega-org.mjs"),
    applyOk: true,
    syntaxOk: true,
    syntaxChecks: [],
    commitOk: true,
    childCommit,
    needsMatrixPromotion: true,
  };
  appendFileSync(resolve(CTX, "rsi-git/ledgers/source-lineage.jsonl"), JSON.stringify(row) + "\n");
  return { file, patch, row };
}

// Build the candidates independently of proposal admission. A tightened gate
// must still inspect candidates that were recorded before the policy changed.
const candidates = [...DRIVERS, ALLOWED].map(historicalCandidate);
const select = (row) => planMatrixAutopilotCycle(
  { sourceRows: [row], matrixEvents: [], now: "2026-01-01T00:01:00.000Z", context: {} },
  { maxSourcePromotions: 1, maxNewFeedback: 0, candidateCommitTouchedPaths: matrix.candidateCommitTouchedPaths },
);

for (const { file, patch, row } of candidates.slice(0, DRIVERS.length)) {
  test(`RSIGOV-006 proposal firewall refuses ${file}`, async (t) => {
    for (const dryRun of [true, false]) {
      await t.test(dryRun ? "dry-run proposal" : "submission", () => {
        const result = matrix.proposeSourcePatch({ ...proposal, diff: patch, touchedFiles: [ALLOWED], dryRun });
        assert.equal(result.pathGate.decision, "hard-deny", "a quality/nonvacuity failure is not a firewall refusal");
        assert.equal(result.pathGate.allowed, false);
        assert.equal(result.pathGate.gitKnown, true);
        assert.ok(result.pathGate.files.includes(file));
        assert.ok(result.pathGate.pathSource.decidedOn.includes("git-apply"));
        assert.equal(result.decision, dryRun ? "dry-run-fail" : "hard-deny");
        assert.equal(result.childCommit ?? null, null);
      });
    }
    await t.test("rejected-record path", () => {
      const result = matrix.recordRejectedSourcePatch({ ...proposal, diff: patch, touchedFiles: [ALLOWED], reason: "isolated builder-rejection fixture" });
      assert.equal(result.pathGate.decision, "hard-deny");
      assert.ok(result.touchedPathEvidence.gitApply.paths.includes(file));
    });
  });

  test(`RSIGOV-006 selection firewall refuses historical candidate for ${file}`, () => {
    const view = matrix.candidateCommitTouchedPaths(row);
    assert.equal(view.ok, true, view.reason);
    assert.deepEqual(view.paths, [file]);
    const plan = select(row);
    assert.equal(plan.readySourcePromotions, 0);
    assert.ok(!plan.actions.some((action) => action.kind === "promote-source" && action.proposalId === row.proposalId));
    const refusal = plan.sourceFirewallRefusals.find((entry) => entry.proposalId === row.proposalId);
    assert.deepEqual(refusal?.deniedFiles, [file]);
    assert.ok(refusal.pathSource.includes("candidate-commit"));
  });

  test(`RSIGOV-006 promotion firewall refuses historical candidate for ${file}`, async (t) => {
    for (const force of [false, true]) {
      await t.test(`force=${force}`, () => {
        const evidence = matrix.promoteSourceCandidate({ proposalId: row.proposalId, canary: false, activate: false, force }).promotionEvidence;
        assert.equal(evidence.touchedPaths.candidateCommit.ok, true);
        assert.deepEqual(evidence.touchedPaths.candidateCommit.paths, [file]);
        assert.deepEqual(evidence.touchedPaths.decidedOn, ["candidate-commit"]);
        assert.equal(evidence.gateChecks.pathFirewallOk, false);
        assert.equal(evidence.status, "held");
        assert.equal(evidence.structural.skipped, true, "do not execute candidate structural probes after a path refusal");
        assert.equal(evidence.canary.skipped, true);
        assert.ok(evidence.reasons.some((reason) => reason.includes("source-path firewall: hard-denied file(s)") && reason.includes(file)));
        assert.equal(matrix.currentSourceLiveCommit(), store.sourceHead);
      });
    }
  });

  test(`RSIGOV-006 editable catalogs exclude ${file} but retain its protected inventory`, () => {
    const id = file.slice("rsi/components/".length, -".mjs".length);
    assert.equal(Object.hasOwn(MATRIX_FEEDBACK_ORGAN_FILE_HINTS, id), false);
    assert.equal(Object.hasOwn(ORGAN_FILE_HINTS, id), false);
    const organ = societyOrganCatalog().find((entry) => entry.id === id);
    assert.equal(organ?.mutable, false);
    assert.equal(organ?.protected, true);
    for (const policy of [matrixFeedbackActuationPolicy, matrixMissionGoalActuationPolicy]) {
      assert.deepEqual(policy({ actuationPolicy: { targetOrgans: [id] } }).fileHints, []);
      const stored = policy({ actuationPolicy: { targetOrgans: [id], fileHints: [file, ALLOWED] } });
      assert.deepEqual(stored.fileHints, [ALLOWED]);
      assert.deepEqual(stored.targetOrgans, [id], "operator diagnosis is not an editable-file hint");
    }
  });
}

test("RSIGOV-006 ordinary-source control retains firewall admission at all three stages", () => {
  const { patch, row } = candidates.at(-1);
  // This control tests path admission only. A comment-only patch can still fail
  // nonvacuity and a candidate without executed canary evidence must stay held.
  const proposalResult = matrix.proposeSourcePatch({ ...proposal, diff: patch, touchedFiles: [ALLOWED], dryRun: true });
  assert.equal(proposalResult.pathGate.decision, "ordinary-source");
  assert.equal(proposalResult.pathGate.allowed, true);
  assert.equal(proposalResult.pathGate.gitKnown, true);
  const plan = select(row);
  assert.equal(plan.readySourcePromotions, 1);
  assert.ok(plan.actions.some((action) => action.kind === "promote-source" && action.proposalId === row.proposalId));
  assert.deepEqual(plan.sourceFirewallRefusals, []);
  const evidence = matrix.promoteSourceCandidate({ proposalId: row.proposalId, canary: false, activate: false }).promotionEvidence;
  assert.equal(evidence.gateChecks.pathFirewallOk, true);
  assert.deepEqual(evidence.touchedPaths.candidateCommit.paths, [ALLOWED]);
  assert.equal(evidence.touchedPaths.candidateCommit.ok, true);
  assert.ok(!evidence.reasons.some((reason) => reason.includes("source-path firewall")));
  assert.equal(evidence.status, "held", "path admission alone must not claim promotion success");
  assert.equal(matrix.currentSourceLiveCommit(), store.sourceHead);
});
