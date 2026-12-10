// T0 RSIGOV: per-file manifest atomicity, revision binding and rollback in a disposable store.
// No production repository/store is referenced. Temporary fixture commits exercise git semantics only.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
// Controlled filesystem boundaries guarantee observations while publication is in progress.

const root = mkdtempSync(resolve(tmpdir(), "rsigov-manifest-"));
const live = resolve(root, "live");
const ctx = resolve(root, "ctx");
const brain = resolve(root, "brain");
const bare = resolve(ctx, "rsi-git/bare/omega.git");
const canonical = resolve(ctx, "rsi-git/active-matrix.json");
after(() => rmSync(root, { recursive: true, force: true }));
process.env.OMEGA_CTX = ctx;
process.env.OMEGA_BRAIN_DIR = brain;
process.env.OMEGA_LIVE_REPO = live;
process.env.OMEGA_CORE_ROOT = root;
process.env.GIT_NO_LAZY_FETCH = "1";
const git = (cwd, args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Future AGI", "-c", "user.email=oss@futureagi.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const bareGit = (args) => execFileSync("git", ["--git-dir", bare, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
mkdirSync(resolve(live, "rsi/runtime"), { recursive: true });
git(live, ["init", "--quiet"]);
const runner = resolve(live, "rsi/runtime/omega-org.mjs");
writeFileSync(runner, "export const syntheticRevision = 1;\n");
git(live, ["add", "--all"]);
git(live, ["commit", "--quiet", "-m", "synthetic parent"]);
const parentCommit = git(live, ["rev-parse", "HEAD"]);
writeFileSync(runner, "export const syntheticRevision = 2;\n");
git(live, ["add", "--all"]);
git(live, ["commit", "--quiet", "-m", "synthetic child"]);
const childCommit = git(live, ["rev-parse", "HEAD"]);
mkdirSync(resolve(ctx, "rsi-git/bare"), { recursive: true });
git(root, ["clone", "--quiet", "--bare", live, bare]);
bareGit(["update-ref", "refs/heads/rsi/source/live", childCommit]);
const matrix = await import("./rsi-git-matrix.mjs");

function value(id) {
  return { matrixId: id, sourceCommit: childCommit, runnerScript: `synthetic-${id}`, agents: [], check: Array(128).fill(id), promotionEvidence: { status: "created" } };
}

test("RSIGOV-M01 active canonical and brain mirrors contain the same complete manifest", () => {
  const result = matrix.setActiveMatrix(value("first"));
  assert.deepEqual(JSON.parse(readFileSync(canonical, "utf8")), result);
  assert.deepEqual(JSON.parse(readFileSync(resolve(brain, "active-matrix.json"), "utf8")), result);
});

function observePublication(publish) {
  const originalWrite = fs.writeFileSync;
  const originalRename = fs.renameSync;
  const observations = [];
  function observe(phase) {
    try {
      const doc = JSON.parse(readFileSync(canonical, "utf8"));
      assert.equal(doc.runnerScript, `synthetic-${doc.matrixId}`);
      assert.ok(doc.check.every((x) => x === doc.matrixId));
      observations.push({ phase, matrixId: doc.matrixId });
    } catch (error) { observations.push({ phase, error: error.name }); }
  }
  fs.writeFileSync = function (file, ...args) {
    const tracked = String(file) === canonical || String(file).startsWith(canonical + ".tmp-");
    if (tracked) observe("before-write");
    const result = originalWrite.call(this, file, ...args);
    if (tracked) observe("after-write-before-publish");
    return result;
  };
  fs.renameSync = function (from, to) {
    if (String(to) === canonical) observe("before-rename");
    const result = originalRename.call(this, from, to);
    if (String(to) === canonical) observe("after-rename");
    return result;
  };
  syncBuiltinESMExports();
  try { publish(); } finally {
    fs.writeFileSync = originalWrite;
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
  return observations;
}

test("RSIGOV-M02 canonical reads at each write and rename boundary see complete documents", () => {
  matrix.setActiveMatrix(value("before"));
  for (let i = 0; i < 16; i++) {
    const old = i === 0 ? "before" : `revision-${i - 1}`;
    const next = `revision-${i}`;
    const observations = observePublication(() => matrix.setActiveMatrix(value(next)));
    assert.deepEqual(observations, [
      { phase: "before-write", matrixId: old },
      { phase: "after-write-before-publish", matrixId: old },
      { phase: "before-rename", matrixId: old },
      { phase: "after-rename", matrixId: next },
    ], "observations must occur inside every update, not only before the writer starts");
  }
});

test("RSIGOV-M02b non-atomic negative control is deterministically rejected by the same observer", () => {
  matrix.setActiveMatrix(value("control-before"));
  const observations = observePublication(() => {
    writeFileSync(canonical, '{"matrixId":');
    writeFileSync(canonical, JSON.stringify(value("control-after")));
  });
  assert.ok(observations.some((x) => x.phase === "after-write-before-publish" && x.error === "SyntaxError"));
  matrix.setActiveMatrix(value("control-restored"));
});

test("RSIGOV-M03 KNOWN LIMIT secondary mirror failure is not a cross-file transaction", () => {
  matrix.setActiveMatrix(value("old"));
  const backup = resolve(root, "brain-backup");
  renameSync(brain, backup);
  writeFileSync(brain, "synthetic non-directory\n");
  try {
    assert.throws(() => matrix.setActiveMatrix(value("new")));
    assert.equal(JSON.parse(readFileSync(canonical, "utf8")).matrixId, "new");
    assert.equal(JSON.parse(readFileSync(resolve(backup, "active-matrix.json"), "utf8")).matrixId, "old");
    assert.equal(matrix.readActiveMatrix().matrixId, "new");
  } finally {
    rmSync(brain);
    renameSync(backup, brain);
  }
});

test("RSIGOV-M04 captured worker manifest does not hot-mutate when active pointer changes", () => {
  matrix.setActiveMatrix(value("captured"));
  const captured = matrix.readActiveMatrix();
  matrix.setActiveMatrix(value("next"));
  assert.equal(captured.matrixId, "captured");
  assert.equal(matrix.readActiveMatrix().matrixId, "next");
});

test("RSIGOV-M05 manifest-level recombination retains executable selected genomes", () => {
  const a = { agentId: "parent-a", role: "arc", variant: "deep", commit: childCommit, runnerScript: runner, worktreeRepo: live, policy: { env: { OMEGA_ORG_DEPTH: "4" } }, fitness: { successes: 90, trials: 100 }, populationQuota: 1 };
  const b = { ...a, agentId: "parent-b", fitness: { successes: 10, trials: 100 } };
  const first = matrix.createMatrixManifest({ sourceRepo: live, reason: "synthetic parent a", agents: [a] });
  const second = matrix.createMatrixManifest({ sourceRepo: live, reason: "synthetic parent b", agents: [b] });
  matrix.setActiveMatrix(value("before-recombination"));
  const result = matrix.recombineMatrices(first.matrixId, second.matrixId);
  assert.equal(result.ok, true);
  assert.equal(matrix.readActiveMatrix().matrixId, "before-recombination", "proposal does not implicitly activate");
  assert.deepEqual(result.manifest.parentMatrixIds, [first.matrixId, second.matrixId]);
  assert.equal(result.manifest.agents[0].commit, childCommit);
  assert.equal(result.manifest.agents[0].runnerScript, runner);
  assert.equal(matrix.freshAgentsForMatrix(result.manifest).length, 1, "chosen lineage must remain bindable by the fleet");
});

test("RSIGOV-M06 stale rollback expectedFrom cannot move source live ref", () => {
  bareGit(["update-ref", "refs/heads/rsi/source/live", childCommit]);
  const result = matrix.restoreSourceLive(parentCommit, { expectedFrom: parentCommit });
  assert.equal(result.ok, false);
  assert.match(result.reason, /stale fallback/);
  assert.equal(matrix.currentSourceLiveCommit(), childCommit);
});

test("RSIGOV-M07 valid rollback moves exactly to ancestor and can advance back", () => {
  const result = matrix.restoreSourceLive(parentCommit, { expectedFrom: childCommit });
  assert.equal(result.ok, true);
  assert.equal(matrix.currentSourceLiveCommit(), parentCommit);
  assert.equal(matrix.advanceSourceLive(childCommit).ok, true);
  assert.equal(matrix.currentSourceLiveCommit(), childCommit);
});

test("RSIGOV-M08 unknown rollback revision is refused without ref movement", () => {
  const result = matrix.restoreSourceLive("0".repeat(40), { expectedFrom: childCommit });
  assert.equal(result.ok, false);
  assert.equal(matrix.currentSourceLiveCommit(), childCommit);
});

test("RSIGOV-M09 stale source revision holds even an otherwise green source gate", () => {
  const result = matrix.evaluateSourceGate({ decision: "candidate-ready", applyOk: true, syntaxOk: true, runnerOk: true, sourceBaseFresh: false, canaryOk: true, deltaOk: true, executedProofOk: true, touchedFiles: ["rsi/components/population.mjs"], touchedPathView: { ok: true }, force: true });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.includes("sourceBaseFresh"));
});

test("RSIGOV-M10 unknown touched paths hold even an otherwise green source gate", () => {
  const result = matrix.evaluateSourceGate({ decision: "candidate-ready", applyOk: true, syntaxOk: true, runnerOk: true, sourceBaseFresh: true, canaryOk: true, deltaOk: true, executedProofOk: true, touchedPathView: { ok: false, reason: "missing revision" }, force: true });
  assert.equal(result.ok, false);
  assert.equal(result.checks.pathFirewallOk, false);
});
