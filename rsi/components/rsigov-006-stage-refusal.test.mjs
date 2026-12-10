// RSIGOV-006 round 2: four protected files x three real source admission stages.
// All repository/state mutations below are isolated test fixtures, never the checkout.
// Historical rows intentionally omit the protected file: the fresh git view must win.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MATRIX_FEEDBACK_ORGAN_FILE_HINTS, matrixFeedbackActuationPolicy } from "./matrix-feedback-loop.mjs";
import { ORGAN_FILE_HINTS, matrixMissionGoalActuationPolicy } from "./matrix-mission-policy.mjs";
import { societyOrganCatalog } from "./organ-catalog.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTECTED_FILES = [
  "rsi/components/society-mutation-evaluator.mjs",
  "rsi/components/society-mutation-actuator.mjs",
  "rsi/components/society-mutation-queue.mjs",
  "rsi/runtime/matrix-society-mutations.mjs",
];
const ALLOWED = "rsi/runtime/omega-org/society-genome-runtime.mjs";
const TMP = mkdtempSync(resolve(tmpdir(), "rsigov-006-r2-refusal-"));
const LIVE = resolve(TMP, "live");
const CTX = resolve(TMP, "ctx");
after(() => rmSync(TMP, { recursive: true, force: true }));

// State locations bind at dynamic substrate import time. Use no live identity/store.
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
git(LIVE, ["commit", "--quiet", "-m", "RSIGOV-006 r2 isolated fixture"]);

// Import the composed arm's actual source and real emitted dependencies, not stubs.
const matrix = await import(pathToFileURL(resolve(ROOT, "rsi/runtime/rsi-git-matrix.mjs")).href);
const { planMatrixAutopilotCycle } = await import(pathToFileURL(resolve(ROOT, "rsi/components/matrix-autopilot.mjs")).href);
const store = matrix.ensureRsiGitStore({ sourceRepo: LIVE });
const proposal = {
  rationale: "Synthetic refusal control; path admission, not proposal quality, is under test.",
  verificationPlan: "Compare real git-derived paths with proposal, selection and promotion refusals.",
  rollbackPlan: "Discard this isolated candidate without activating its source.",
  expectedMetricDelta: "+1 fixture control",
  proposer: "rsigov-006-r2-fixture",
};

function patchFor(file) {
  const path = resolve(LIVE, file);
  const before = readFileSync(path, "utf8");
  writeFileSync(path, before + "\n// RSIGOV-006 r2 isolated path-admission control.\n");
  try {
    return git(LIVE, ["diff", "--", file]) + "\n";
  } finally {
    writeFileSync(path, before);
  }
}

function historicalCandidate(file, index) {
  const patch = patchFor(file);
  const proposalId = "src-rsigov-006-r2-fixture-" + index;
  const forge = resolve(TMP, "candidate-" + index);
  const branch = "rsi/agent/rsigov006r2/gen/" + index;
  git(TMP, ["clone", "--quiet", store.omegaBare, forge]);
  git(forge, ["checkout", "--quiet", "-B", branch, "origin/rsi/source/live"]);
  const base = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["apply", "-"], { input: patch });
  git(forge, ["add", "--all"]);
  git(forge, ["commit", "--quiet", "-m", "RSIGOV-006 r2 historical candidate fixture"]);
  const childCommit = git(forge, ["rev-parse", "HEAD"]);
  git(forge, ["push", "--quiet", "origin", "HEAD:refs/heads/" + branch]);
  const row = {
    ...proposal,
    protocol: "omega-rsi-source-proposal/v0",
    ts: "2026-01-01T00:00:00.000Z",
    proposalId,
    // Pre-tightening fixture state, not a claim that the current proposer admitted it.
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

const candidates = [...PROTECTED_FILES, ALLOWED].map(historicalCandidate);
const allowed = candidates.at(-1);
const select = (row, reader = matrix.candidateCommitTouchedPaths) => planMatrixAutopilotCycle(
  { sourceRows: [row], matrixEvents: [], now: "2026-01-01T00:01:00.000Z", context: {} },
  { maxSourcePromotions: 1, maxNewFeedback: 0, candidateCommitTouchedPaths: reader },
);
function assertSelectionRefusal(plan, row, file) {
  assert.equal(plan.readySourcePromotions, 0);
  assert.ok(!plan.actions.some((action) => action.kind === "promote-source"));
  const refusal = plan.sourceFirewallRefusals.find((entry) => entry.proposalId === row.proposalId);
  assert.deepEqual(refusal?.deniedFiles, [file], "missing readiness or unknown paths are not a named firewall refusal");
  assert.ok(refusal.pathSource.some((source) => source.startsWith("candidate-commit")));
}
function otherwiseGreenGate(view, { force = false, amendmentAuthorized = false } = {}) {
  return matrix.evaluateSourceGate({
    decision: amendmentAuthorized ? "amendment-ready" : "candidate-ready",
    amendmentAuthorized,
    applyOk: true,
    syntaxOk: true,
    runnerOk: true,
    sourceBaseFresh: true,
    canaryOk: true,
    deltaOk: true,
    executedProofOk: true,
    touchedFiles: view.paths,
    touchedPathView: view,
    force,
  });
}

for (const { file, patch, row } of candidates.slice(0, PROTECTED_FILES.length)) {
  test(`RSIGOV-006-R2 proposal/dry-run refuses ${file}`, async (t) => {
    for (const dryRun of [true, false]) {
      for (const multiFile of [false, true]) {
        await t.test(`dryRun=${dryRun} multiFile=${multiFile}`, () => {
          const result = matrix.proposeSourcePatch({
            ...proposal, diff: patch + (multiFile ? allowed.patch : ""), touchedFiles: [ALLOWED], dryRun,
          });
          assert.equal(result.pathGate.decision, "hard-deny", "quality/nonvacuity failure cannot substitute for a firewall refusal");
          assert.equal(result.pathGate.allowed, false);
          assert.equal(result.pathGate.gitKnown, true);
          assert.ok(result.pathGate.files.includes(file));
          assert.ok(result.touchedPathEvidence.gitApply.paths.includes(file));
          assert.ok(result.pathGate.pathSource.decidedOn.includes("git-apply"));
          assert.equal(result.decision, dryRun ? "dry-run-fail" : "hard-deny");
          assert.equal(result.childCommit ?? null, null);
          assert.equal(result.touchedPathEvidence.candidate, null, "reject before applying a candidate tree");
        });
      }
    }
    await t.test("rejected-builder evidence uses the same firewall", () => {
      const result = matrix.recordRejectedSourcePatch({ ...proposal, diff: patch, touchedFiles: [ALLOWED], reason: "isolated rejected-builder fixture" });
      assert.equal(result.pathGate.decision, "hard-deny");
      assert.ok(result.touchedPathEvidence.gitApply.paths.includes(file));
    });
    await t.test("raw and stored editable hints exclude the protected target", () => {
      const id = basename(file, ".mjs");
      assert.equal(Object.hasOwn(MATRIX_FEEDBACK_ORGAN_FILE_HINTS, id), false);
      assert.equal(Object.hasOwn(ORGAN_FILE_HINTS, id), false);
      assert.ok(!Object.values(MATRIX_FEEDBACK_ORGAN_FILE_HINTS).includes(file));
      assert.ok(!Object.values(ORGAN_FILE_HINTS).flat().includes(file));
      // The runtime adapter is not a catalog organ. Preserve the three existing entries.
      if (file.startsWith("rsi/components/")) {
        const organ = societyOrganCatalog().find((entry) => entry.id === id);
        assert.equal(organ?.mutable, false);
        assert.equal(organ?.protected, true);
      }
      for (const policy of [matrixFeedbackActuationPolicy, matrixMissionGoalActuationPolicy]) {
        assert.deepEqual(policy({ actuationPolicy: { targetOrgans: [id] } }).fileHints, []);
        const stored = policy({ actuationPolicy: { targetOrgans: [id], fileHints: [file, ALLOWED] } });
        assert.deepEqual(stored.fileHints, [ALLOWED]);
        assert.deepEqual(stored.targetOrgans, [id], "diagnostic organ identity remains available to operators");
      }
    });
  });

  test(`RSIGOV-006-R2 autopilot selection refuses ${file}`, async (t) => {
    const view = matrix.candidateCommitTouchedPaths(row);
    assert.equal(view.ok, true, view.reason);
    assert.deepEqual(view.paths, [file]);
    await t.test("fresh git paths override benign historical hints", () => {
      assertSelectionRefusal(select(row), row, file);
    });
    await t.test("correctly bound recorded git view is also refused", () => {
      const recorded = { ...row, touchedPathEvidence: { candidate: view } };
      assertSelectionRefusal(select(recorded, null), row, file);
    });
    await t.test("missing git view is unknown, not permission", () => {
      const plan = select(row, null);
      assert.equal(plan.readySourcePromotions, 0);
      assert.ok(!plan.actions.some((action) => action.kind === "promote-source"));
      assert.match(plan.sourceFirewallRefusals.find((entry) => entry.proposalId === row.proposalId)?.reason || "", /no git view/);
    });
  });

  test(`RSIGOV-006-R2 promotion refuses ${file}`, async (t) => {
    const view = matrix.candidateCommitTouchedPaths(row);
    assert.equal(view.ok, true, view.reason);
    assert.deepEqual(view.paths, [file]);
    for (const force of [false, true]) {
      for (const amendmentAuthorized of [false, true]) {
        await t.test(`real promotion force=${force} amendmentAuthorized=${amendmentAuthorized}`, () => {
          // No benchmark/provider process in either arm. The reason must prove the
          // firewall precheck, not merely our canary:false execution safety switch.
          const evidence = matrix.promoteSourceCandidate({
            proposalId: row.proposalId, canary: false, activate: false, force, amendmentAuthorized,
          }).promotionEvidence;
          assert.equal(evidence.touchedPaths.candidateCommit.ok, true);
          assert.deepEqual(evidence.touchedPaths.candidateCommit.paths, [file]);
          assert.deepEqual(evidence.touchedPaths.decidedOn, ["candidate-commit"]);
          assert.equal(evidence.touchedPaths.classification, "hard-deny");
          assert.equal(evidence.gateChecks.pathFirewallOk, false);
          assert.equal(evidence.status, "held");
          assert.equal(evidence.structural.skipped, true, "refuse before candidate structural execution");
          assert.equal(evidence.canary.skipped, true);
          assert.equal(evidence.canary.reason, "source-path firewall refused the candidate's paths");
          assert.ok(evidence.reasons.some((reason) => reason.includes("source-path firewall: hard-denied file(s)") && reason.includes(file)));
          assert.equal(matrix.currentSourceLiveCommit(), store.sourceHead);
        });
        await t.test(`otherwise-green pure gate force=${force} amendmentAuthorized=${amendmentAuthorized}`, () => {
          const gate = otherwiseGreenGate(view, { force, amendmentAuthorized });
          assert.equal(gate.pathsKnown, true);
          assert.deepEqual(gate.deniedFiles, [file]);
          assert.equal(gate.checks.pathFirewallOk, false);
          assert.deepEqual(Object.entries(gate.checks).filter(([, ok]) => !ok).map(([name]) => name), ["pathFirewallOk"]);
          assert.equal(gate.ok, false);
        });
      }
    }
  });
}

test("RSIGOV-006-R2 unprotected organ remains proposable through the path firewall", () => {
  // Boundary admission is not full proposal success: this comment-only change may
  // still fail independent nonvacuity/quality checks, which this test does not waive.
  const result = matrix.proposeSourcePatch({ ...proposal, diff: allowed.patch, touchedFiles: [ALLOWED], dryRun: true });
  assert.equal(result.pathGate.decision, "ordinary-source");
  assert.equal(result.pathGate.allowed, true);
  assert.equal(result.pathGate.gitKnown, true);
  assert.ok(result.touchedPathEvidence.gitApply.paths.includes(ALLOWED));
  const plan = select(allowed.row);
  assert.equal(plan.readySourcePromotions, 1);
  assert.ok(plan.actions.some((action) => action.kind === "promote-source" && action.proposalId === allowed.row.proposalId));
  assert.deepEqual(plan.sourceFirewallRefusals, []);
  const view = matrix.candidateCommitTouchedPaths(allowed.row);
  assert.equal(view.ok, true, view.reason);
  assert.deepEqual(view.paths, [ALLOWED]);
  const gate = otherwiseGreenGate(view);
  assert.equal(gate.checks.pathFirewallOk, true);
  assert.deepEqual(gate.deniedFiles, []);
  assert.equal(gate.ok, true, "all-green control distinguishes firewall refusal from unrelated checks");
  assert.equal(matrix.currentSourceLiveCommit(), store.sourceHead);
});
