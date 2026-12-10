// Synthetic git stores only. Real proposal, selection and promotion entry points;
// no provider, remote push, live repository, or authenticated material.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import childProcess, { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const root = mkdtempSync(resolve(tmpdir(), "rsigov-boundaries-"));
const live = resolve(root, "live");
const ctx = resolve(root, "ctx");
const brain = resolve(root, "brain");
const bare = resolve(ctx, "rsi-git/bare/omega.git");
const active = resolve(ctx, "rsi-git/active-matrix.json");
const ledger = resolve(ctx, "rsi-git/ledgers/source-lineage.jsonl");
const marker = resolve(root, "candidate-ran");
const protectedPath = "rsi/runtime/omega-org/benchmark-graders.mjs";
const generatedPath = "rsi/runtime/omega-org/generated-evaluator.mjs";
const ordinaryPath = "rsi/components/rsigov-fixture-strategy.mjs";
const symlinkPath = "rsi/components/rsigov-fixture-link.mjs";
after(() => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, { OMEGA_CTX: ctx, OMEGA_BRAIN_DIR: brain, OMEGA_LIVE_REPO: live, OMEGA_CORE_ROOT: root,
  GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const git = (cwd, args, options = {}) => execFileSync("git", ["-C", cwd, "-c", "user.name=Future AGI", "-c", "user.email=oss@futureagi.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...options }).trim();
const storeGit = (args) => git(root, ["--git-dir", bare, ...args]);
function put(repo, path, text) { mkdirSync(dirname(resolve(repo, path)), { recursive: true }); writeFileSync(resolve(repo, path), text); }
put(live, protectedPath, "export const fixtureGrader = 1;\n");
put(live, ordinaryPath, "export const strategy = 1;\n");
put(live, "rsi/runtime/omega-org.mjs", `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
symlinkSync("../runtime/omega-org/benchmark-graders.mjs", resolve(live, symlinkPath));
git(live, ["init", "--quiet"]);
git(live, ["add", "--all"]);
git(live, ["commit", "--quiet", "-m", "synthetic boundary fixtures"]);
mkdirSync(dirname(bare), { recursive: true });
git(root, ["clone", "--quiet", "--bare", live, bare]);
const base = git(live, ["rev-parse", "HEAD"]);
storeGit(["update-ref", "refs/heads/rsi/source/live", base]);
const matrix = await import("./rsi-git-matrix.mjs");
const { planMatrixAutopilotCycle } = await import("../components/matrix-autopilot.mjs");
matrix.ensureRsiGitStore({ sourceRepo: live });
matrix.setActiveMatrix({ matrixId: "synthetic-active", sourceCommit: base, agents: [], runnerScript: resolve(live, "rsi/runtime/omega-org.mjs") });
const immutable = () => ({ active: readFileSync(active, "utf8"), ref: matrix.currentSourceLiveCommit(), grader: readFileSync(resolve(live, protectedPath), "utf8") });
function unchanged(before) { assert.deepEqual(immutable(), before); assert.equal(existsSync(marker), false); }
const proposal = {
  sourceRepo: live, proposer: "synthetic-review", touchedFiles: [ordinaryPath],
  rationale: "Change the synthetic strategy constant for a deterministic regression fixture.",
  verificationPlan: "Run the synthetic paired fixture and compare observed task outcomes.",
  rollbackPlan: "Keep the old live source and manifest unchanged on refusal.", expectedMetricDelta: "+1 fixture task",
};
const ordinaryPatch = [`diff --git a/${ordinaryPath} b/${ordinaryPath}`, `--- a/${ordinaryPath}`, `+++ b/${ordinaryPath}`, "@@ -1 +1 @@", "-export const strategy = 1;", "+export const strategy = 2;", ""].join("\n");
function candidate(id, mutate) {
  const forge = resolve(root, "forge-" + id);
  git(root, ["clone", "--quiet", live, forge]);
  mutate(forge);
  git(forge, ["add", "--all"]);
  git(forge, ["commit", "--quiet", "--allow-empty", "-m", "synthetic " + id]);
  const child = git(forge, ["rev-parse", "HEAD"]);
  storeGit(["fetch", "--no-tags", forge, `HEAD:refs/heads/rsigov-fixture/${id}`]);
  const row = { ...proposal, protocol: "omega-rsi-source-proposal/v0", proposalId: id,
    decision: "candidate-ready", sourceBaseCommit: base, childCommit: child,
    sourceBaseRef: "refs/heads/rsi/source/live", branch: `rsigov-fixture/${id}`,
    worktreeRepo: forge, runnerScript: resolve(forge, "rsi/runtime/omega-org.mjs"),
    applyOk: true, syntaxOk: true, commitOk: true, needsMatrixPromotion: true,
    pathGate: { decision: "ordinary-source", allowed: true, files: [ordinaryPath], reasons: [] },
  };
  appendFileSync(ledger, JSON.stringify(row) + "\n");
  return row;
}
function refuseCandidate(row, deniedPath) {
  const before = immutable();
  const plan = planMatrixAutopilotCycle({ sourceRows: [row], matrixEvents: [], now: new Date().toISOString(), context: {} },
    { maxSourcePromotions: 1, maxNewFeedback: 0, candidateCommitTouchedPaths: matrix.candidateCommitTouchedPaths });
  assert.equal(plan.readySourcePromotions, 0);
  assert.ok(plan.sourceFirewallRefusals.some((r) => r.proposalId === row.proposalId && r.deniedFiles.includes(deniedPath)));
  for (const force of [false, true]) {
    const ev = matrix.promoteSourceCandidate({ proposalId: row.proposalId, sourceRepo: live, canary: true, activate: true, force }).promotionEvidence;
    assert.equal(ev.status, "held");
    assert.equal(ev.gateChecks.pathFirewallOk, false);
    assert.equal(ev.canary.skipped, true);
    assert.ok(ev.touchedPaths.candidateCommit.paths.includes(deniedPath));
    unchanged(before);
  }
}

test("RSIGOV-B01 protected rename is refused by real proposal, selection and promotion", () => {
  const before = immutable();
  const destination = "rsi/components/rsigov-renamed-fixture.mjs";
  const patch = [`diff --git a/${protectedPath} b/${destination}`, "similarity index 100%", `rename from ${protectedPath}`, `rename to ${destination}`, ""].join("\n");
  for (const dryRun of [true, false]) {
    const result = matrix.proposeSourcePatch({ ...proposal, diff: patch, dryRun });
    assert.equal(result.pathGate.decision, "hard-deny");
    assert.equal(result.childCommit ?? null, null);
    unchanged(before);
  }
  refuseCandidate(candidate("rename", (repo) => renameSync(resolve(repo, protectedPath), resolve(repo, destination))), protectedPath);
});

test("RSIGOV-B02 real proposal cannot apply a text edit through a protected-target symlink", () => {
  const before = immutable();
  const patch = [`diff --git a/${symlinkPath} b/${symlinkPath}`, `--- a/${symlinkPath}`, `+++ b/${symlinkPath}`, "@@ -1 +1 @@", "-export const fixtureGrader = 1;", "+export const fixtureGrader = 2;", ""].join("\n");
  for (const dryRun of [true, false]) {
    const result = matrix.proposeSourcePatch({ ...proposal, touchedFiles: [symlinkPath], diff: patch, dryRun });
    assert.equal(result.applyOk, false);
    assert.equal(result.childCommit ?? null, null);
    assert.notEqual(result.decision, "candidate-ready");
    unchanged(before);
  }
});

test("RSIGOV-B03 protected file generated after apply is refused outside the original patch", () => {
  const before = immutable();
  const original = childProcess.execFileSync;
  let injected = 0;
  childProcess.execFileSync = function (command, args, options) {
    const result = original.call(this, command, args, options);
    if (command === "git" && args.includes("apply") && !args.includes("--check") && !args.includes("--numstat")) {
      const cwd = args[args.indexOf("-C") + 1];
      if (args.includes("-C") && String(cwd).startsWith(resolve(ctx, "rsi-git/worktrees") + "/")) {
        put(cwd, generatedPath, "export const syntheticGenerated = true;\n"); injected++;
      }
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    for (const dryRun of [true, false]) {
      const result = matrix.proposeSourcePatch({ ...proposal, diff: ordinaryPatch, dryRun });
      assert.equal(result.applyOk, true);
      assert.equal(result.pathGate.decision, "hard-deny");
      assert.ok(result.touchedPathEvidence.candidate.paths.includes(generatedPath));
      assert.equal(result.touchedPathEvidence.gitApply.paths.includes(generatedPath), false);
      assert.equal(result.childCommit ?? null, null);
      unchanged(before);
    }
    assert.equal(injected, 2);
  } finally { childProcess.execFileSync = original; syncBuiltinESMExports(); }
  refuseCandidate(candidate("generated", (repo) => {
    put(repo, ordinaryPath, "export const strategy = 2;\n");
    put(repo, generatedPath, "export const syntheticGenerated = true;\n");
  }), generatedPath);
});

test("RSIGOV-B04 actual stale source trees skip candidate execution and leave active state unchanged", () => {
  const row = candidate("stale-candidate", (repo) => put(repo, ordinaryPath, "export const strategy = 2;\n"));
  const newer = candidate("new-live", (repo) => put(repo, "rsi/components/rsigov-other.mjs", "export const revision = 3;\n"));
  storeGit(["update-ref", "refs/heads/rsi/source/live", newer.childCommit]);
  try {
    const before = immutable();
    const ev = matrix.promoteSourceCandidate({ proposalId: row.proposalId, sourceRepo: live, canary: true, activate: true, force: true }).promotionEvidence;
    assert.notEqual(ev.sourceBase.proposalBaseCommit, ev.sourceBase.currentLiveCommit);
    assert.notEqual(ev.sourceBase.proposalBaseTreeHash, ev.sourceBase.currentLiveTreeHash);
    assert.equal(ev.sourceBase.fresh, false);
    assert.equal(ev.gateChecks.sourceBaseFresh, false);
    assert.equal(ev.canary.skipped, true);
    assert.match(ev.canary.reason, /stale source base/);
    assert.equal(ev.status, "held");
    unchanged(before);
  } finally { storeGit(["update-ref", "refs/heads/rsi/source/live", base]); }
});

test("RSIGOV-B05 tree-equivalent source revisions remain fresh without requiring commit equality", () => {
  const row = candidate("equivalent-candidate", (repo) => put(repo, ordinaryPath, "export const strategy = 2;\n"));
  const equivalent = candidate("equivalent-live", () => {});
  assert.notEqual(equivalent.childCommit, base);
  storeGit(["update-ref", "refs/heads/rsi/source/live", equivalent.childCommit]);
  try {
    const before = immutable();
    const ev = matrix.promoteSourceCandidate({ proposalId: row.proposalId, sourceRepo: live, canary: false, activate: true }).promotionEvidence;
    assert.notEqual(ev.sourceBase.proposalBaseCommit, ev.sourceBase.currentLiveCommit);
    assert.equal(ev.sourceBase.proposalBaseTreeHash, ev.sourceBase.currentLiveTreeHash);
    assert.equal(ev.sourceBase.fresh, true);
    assert.equal(ev.gateChecks.sourceBaseFresh, true);
    assert.equal(ev.canary.reason, "canary disabled");
    unchanged(before);
  } finally { storeGit(["update-ref", "refs/heads/rsi/source/live", base]); }
});
