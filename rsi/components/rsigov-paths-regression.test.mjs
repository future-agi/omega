// T0 RSIGOV path evidence. All filesystem/git activity is confined to fresh fixtures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { hardDeniedSourceFiles, isHardDeniedSourceFile } from "./source-path-firewall.mjs";
import { candidateRowFirewallPaths, firewallPathSet, gitPatchTouchedPaths, nonCanonicalPathReason } from "./source-touched-paths.mjs";

const protectedPath = "rsi/runtime/omega-org/benchmark-graders.mjs";
const ordinaryPath = "rsi/components/rsigov-fixture-strategy.mjs";
function repository(t) {
  const root = mkdtempSync(resolve(tmpdir(), "rsigov-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "pipe" });
  return root;
}
function added(path) {
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+export const synthetic = true;", ""].join("\n");
}

test("RSIGOV-P01 rename out of protected directory retains its protected pre-image", (t) => {
  const patch = [`diff --git a/${protectedPath} b/${ordinaryPath}`, "similarity index 100%", `rename from ${protectedPath}`, `rename to ${ordinaryPath}`, ""].join("\n");
  const view = gitPatchTouchedPaths({ patch, cwd: repository(t) });
  assert.equal(view.ok, true, view.reason);
  assert.ok(view.paths.includes(protectedPath));
  assert.ok(view.paths.includes(ordinaryPath));
  assert.deepEqual(hardDeniedSourceFiles(view.paths), [protectedPath]);
});

test("RSIGOV-P02 rename into a protected path retains the protected post-image", (t) => {
  const patch = [`diff --git a/${ordinaryPath} b/${protectedPath}`, "similarity index 100%", `rename from ${ordinaryPath}`, `rename to ${protectedPath}`, ""].join("\n");
  const view = gitPatchTouchedPaths({ patch, cwd: repository(t) });
  assert.equal(view.ok, true, view.reason);
  assert.ok(view.paths.includes(protectedPath));
  assert.deepEqual(hardDeniedSourceFiles(view.paths), [protectedPath]);
});

test("RSIGOV-P03 generated protected files cannot be hidden by an ordinary touched-files hint", (t) => {
  const view = gitPatchTouchedPaths({ patch: added(protectedPath), cwd: repository(t) });
  const set = firewallPathSet({ views: [view], hint: [ordinaryPath] });
  assert.equal(set.ok, true);
  assert.ok(set.paths.includes(protectedPath));
  assert.ok(hardDeniedSourceFiles(set.paths).includes(protectedPath));
});

test("RSIGOV-P04 git apply refuses a text edit through a symlink to a protected fixture", (t) => {
  const root = repository(t);
  mkdirSync(dirname(resolve(root, protectedPath)), { recursive: true });
  mkdirSync(dirname(resolve(root, ordinaryPath)), { recursive: true });
  writeFileSync(resolve(root, protectedPath), "export const synthetic = 1;\n");
  symlinkSync("../runtime/omega-org/benchmark-graders.mjs", resolve(root, ordinaryPath));
  execFileSync("git", ["-C", root, "add", "--all"], { stdio: "pipe" });
  const patch = [`diff --git a/${ordinaryPath} b/${ordinaryPath}`, `--- a/${ordinaryPath}`, `+++ b/${ordinaryPath}`, "@@ -1 +1 @@", "-export const synthetic = 1;", "+export const synthetic = 2;", ""].join("\n");
  // Same check/apply form used by proposeSourcePatch, without touching real repository files.
  const result = spawnSync("git", ["-C", root, "apply", "--check", "--whitespace=nowarn", "-"], { input: patch, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(resolve(root, protectedPath), "utf8"), "export const synthetic = 1;\n");
});

for (const path of ["rsi/components/society-mutation-evaluator.mjs", "rsi/components/society-mutation-actuator.mjs"]) {
  test(`RSIGOV-P05 mutation success-criterion driver is protected: ${path}`, () => {
    assert.equal(isHardDeniedSourceFile(path), true, "a candidate cannot edit the evaluator or promotion-evidence decision");
  });
}

test("RSIGOV-P06 empty patch and no git path view both fail closed", (t) => {
  assert.equal(gitPatchTouchedPaths({ patch: "", cwd: repository(t) }).ok, false);
  assert.equal(firewallPathSet({ hint: [ordinaryPath] }).ok, false);
});

test("RSIGOV-P07 one failed git view taints a successful sibling view", () => {
  const result = firewallPathSet({ views: [{ source: "patch", ok: true, paths: [ordinaryPath] }, { source: "commit", ok: false, reason: "unreadable" }] });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((r) => r.includes("unreadable")));
});

for (const path of ["../outside.mjs", "/absolute.mjs", "rsi//x.mjs", "rsi/./x.mjs", "rsi/../x.mjs", "rsi\\x.mjs", " rsi/x.mjs", "rsi/x\nmjs"]) {
  test(`RSIGOV-P08 canonical path refuses ${JSON.stringify(path)}`, () => {
    assert.notEqual(nonCanonicalPathReason(path), null);
  });
}

// These are synthetic identities, not claimed repository SHAs.
function row() {
  return {
    childCommit: "fixture-child", sourceBaseCommit: "fixture-base", touchedFiles: [],
    touchedPathEvidence: { candidate: { source: "candidate-commit", ok: true, base: "fixture-base", commit: "fixture-child", paths: [ordinaryPath] } },
  };
}

test("RSIGOV-P09 matching stored base and child identities admit ordinary path evidence", () => {
  const result = candidateRowFirewallPaths(row());
  assert.equal(result.ok, true);
  assert.deepEqual(result.paths, [ordinaryPath]);
});

test("RSIGOV-P10 a different child revision cannot replay stored path evidence", () => {
  const candidate = row();
  candidate.childCommit = "different-child";
  assert.equal(candidateRowFirewallPaths(candidate).ok, false);
});

test("RSIGOV-P11 a different base revision cannot replay stored path evidence", () => {
  const candidate = row();
  candidate.sourceBaseCommit = "different-base";
  assert.equal(candidateRowFirewallPaths(candidate).ok, false, "path evidence binds the entire base..child comparison");
});

test("RSIGOV-P12 missing base binding refuses historical path evidence", () => {
  const candidate = row();
  delete candidate.touchedPathEvidence.candidate.base;
  assert.equal(candidateRowFirewallPaths(candidate).ok, false);
});

test("RSIGOV-P13 live git reader failure cannot fall back to stale stored evidence", () => {
  const result = candidateRowFirewallPaths(row(), { commitTouchedPaths() { throw new Error("fixture missing object"); } });
  assert.equal(result.ok, false);
});
