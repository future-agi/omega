// A removed or renamed entry point (a package.json `exports` subpath), in the pull-request gate and
// in the release dry-run. Both compare over every entry point the stability file lists at either
// commit, so an entry dropped from today's file is still compared, at its earlier tier. Each test
// removes the entry consistently (exports, tier and report), so check-export-stability passes and
// only the version gates can catch it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { checkExportStability } from "./check-export-stability.mjs";
import { planRelease } from "./release-plan.mjs";
import { DEMO_LAB_REPORT, apiReport, changeset, commit, demoManifest, demoRepoFiles, demoStability, fixtureRepo, git, writeFiles } from "./test-fixtures.mjs";

const failures = (result) => result.problems.join("\n");
const check = (result, name) => result.checks.find((c) => c.check === name);
const tiers = (lab) => demoStability({ ".": "stable", "./lab": lab });
const breaking = changeset({ "@omega/demo": "major" }, "Breaking: the lab entry point is gone.\n\nUpgrade: import tryIdea from @omega/demo instead.");
const minor = (body = "Changed: the lab entry point is gone.") => changeset({ "@omega/demo": "minor" }, body);
const removeLab = { "packages/demo/package.json": demoManifest(["."]), "release/export-stability.json": demoStability({ ".": "stable" }), "api-reports/demo/lab.api.md": null };
const renameLab = (tier) => ({ "packages/demo/package.json": demoManifest([".", "./lab2"]), "release/export-stability.json": demoStability({ ".": "stable", "./lab2": tier }), "api-reports/demo/lab.api.md": null, "api-reports/demo/lab2.api.md": DEMO_LAB_REPORT });

/** The gate on a feature branch that applies `change` over a base with `./lab` at `labTier`. */
function gate(t, change, { labTier = "stable", labReport } = {}) {
  // This gate-only fixture tests export removal, not a configured npm shipment.
  const repo = fixtureRepo({ ...demoRepoFiles({ stability: tiers(labTier), ...(labReport ? { labReport } : {}) }), "release/distribution.json": null });
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, change);
  commit(repo.dir, "feature");
  return { summary: checkApiChanges({ root: repo.dir, base: "main" }), stability: checkExportStability(repo.dir) };
}

/** The dry-run after `change`, with release 1.0.0 recorded at a base where `./lab` is stable. */
function dryRun(t, change, { labReport, version = "1.1.0" } = {}) {
  const repo = fixtureRepo(demoRepoFiles({ stability: tiers("stable"), ...(labReport ? { labReport } : {}) }));
  t.after(repo.cleanup);
  const policy = JSON.parse(git(repo.dir, "show", "HEAD:release/version-policy.json"));
  policy.releases = [{ version: "1.0.0", date: "2026-11-01", commit: repo.base }];
  writeFiles(repo.dir, { "release/version-policy.json": policy, ...change });
  commit(repo.dir, "after the release");
  return planRelease({ root: repo.dir, version, date: "2027-01-15" });
}

test("gate: removing a stable entry point needs a major, though check-export-stability passes", (t) => {
  const none = gate(t, removeLab);
  assert.deepEqual(none.stability.problems, []);
  const entry = none.summary.findings.find((f) => f.entryPoint);
  assert.deepEqual([entry.item, entry.change, entry.tier, entry.bump], ["entry point @omega/demo/lab", "removed", "stable", "major"]);
  assert.ok(none.summary.findings.some((f) => f.item === "tryIdea" && f.change === "removed" && f.bump === "major"));
  assert.match(failures(none.summary), /@omega\/demo: its API reports changed and no changeset added here names it; add one that bumps major or more .* removed entry point @omega\/demo\/lab \(\.\/lab, stable\)/);
  const tooSmall = gate(t, { ...removeLab, ".changeset/lab.md": minor() });
  assert.match(failures(tooSmall.summary), /@omega\/demo: the API changes need major, the added changesets bump only minor/);
  const major = gate(t, { ...removeLab, ".changeset/lab.md": breaking });
  assert.deepEqual(major.summary.problems, []);
  assert.deepEqual(major.stability.problems, []);
});

test("gate: renaming a stable entry point is a removal plus an addition, so it needs a major, not a minor", (t) => {
  const renamed = gate(t, { ...renameLab("stable"), ".changeset/lab.md": minor("Changed: the lab entry point is now lab2.") });
  assert.deepEqual(renamed.stability.problems, []);
  const entries = renamed.summary.findings.filter((f) => f.entryPoint).map((f) => `${f.change} ${f.item} ${f.bump}`).sort();
  assert.deepEqual(entries, ["added entry point @omega/demo/lab2 minor", "removed entry point @omega/demo/lab major"]);
  assert.deepEqual(renamed.summary.packages["@omega/demo"], { needs: "major", offered: "minor" });
  assert.match(failures(renamed.summary), /need major, the added changesets bump only minor/);
});

test("gate: an empty stable entry point removed still needs a major, and no note can waive it", (t) => {
  const empty = apiReport("@omega/demo", []);
  const result = gate(t, { ...removeLab, ".changeset/lab.md": minor("Changed: the empty lab entry point is gone.\n\n<!-- api-compatible: @omega/demo/lab#lab - nothing imported from it ever had a value -->") }, { labReport: empty });
  assert.deepEqual(result.summary.findings.map((f) => `${f.change} ${f.item} ${f.bump}`), ["removed entry point @omega/demo/lab major"]);
  assert.match(failures(result.summary), /api-compatible @omega\/demo\/lab#lab matches no changed or newly required/);
  assert.match(failures(result.summary), /need major, the added changesets bump only minor/);
});

test("gate: removing an evolving entry point is a minor that says how to upgrade", (t) => {
  const bare = gate(t, { ...removeLab, ".changeset/lab.md": minor() }, { labTier: "evolving" });
  assert.match(failures(bare.summary), /removed entry point @omega\/demo\/lab \(\.\/lab\) breaks an evolving item; a changeset that names @omega\/demo needs an "Upgrade:" paragraph/);
  const explained = gate(t, { ...removeLab, ".changeset/lab.md": minor("Changed: the lab entry point is gone.\n\nUpgrade: import tryIdea from @omega/demo.") }, { labTier: "evolving" });
  assert.deepEqual(explained.summary.problems, []);
  assert.equal(explained.summary.packages["@omega/demo"].needs, "minor");
});

test("gate: dropping a whole package needs a major, and the changeset may name the dropped package", (t) => {
  const other = { "packages/other/package.json": { ...demoManifest(["."]), name: "@omega/other" }, "api-reports/other/index.api.md": apiReport("@omega/other", ["// @public\nexport const OTHER: 1;"]) };
  const both = { ...demoStability({ ".": "stable", "./lab": "experimental" }) };
  both.packages = { ...both.packages, "@omega/other": { entries: { ".": { tier: "evolving" } } } };
  const run = (extra) => {
    const repo = fixtureRepo({ ...demoRepoFiles({ stability: both }), ...other, "release/distribution.json": null });
    t.after(repo.cleanup);
    git(repo.dir, "checkout", "-q", "-b", "feature");
    writeFiles(repo.dir, { "packages/demo/package.json": null, "api-reports/demo/index.api.md": null, "api-reports/demo/lab.api.md": null, "release/export-stability.json": { ...both, packages: { "@omega/other": both.packages["@omega/other"] } }, ...extra });
    commit(repo.dir, "drop demo");
    return { summary: checkApiChanges({ root: repo.dir, base: "main" }), stability: checkExportStability(repo.dir) };
  };
  const silent = run({});
  assert.deepEqual(silent.stability.problems, []);
  assert.match(failures(silent.summary), /@omega\/demo: its API reports changed and no changeset added here names it; add one that bumps major/);
  const announced = run({ ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: @omega/demo is no longer published.\n\nUpgrade: use @omega/other.") });
  assert.deepEqual(announced.summary.problems, []);
});

test("gate: a report left behind for an entry point the head no longer lists fails, and the removal still counts", (t) => {
  const result = gate(t, { "packages/demo/package.json": demoManifest(["."]), "release/export-stability.json": demoStability({ ".": "stable" }), ".changeset/lab.md": minor() });
  assert.match(failures(result.summary), /api-reports\/demo\/lab\.api\.md \(at [0-9a-f]{12}\) is not the report of any entry point/);
  assert.match(failures(result.summary), /need major, the added changesets bump only minor/);
});

test("dry-run: a stable entry point removed since the release fails a minor release and the deprecation window", (t) => {
  const result = dryRun(t, { ...removeLab, ".changeset/lab.md": minor() });
  assert.equal(result.apiNeeds, "major");
  assert.equal(check(result, "api-since-last-release").result, "fail");
  assert.equal(check(result, "deprecation-window").result, "fail");
  assert.match(failures(result), /need a major release; the pending changesets bump minor\. For example: removed @omega\/demo entry point @omega\/demo\/lab/);
  assert.match(failures(result), /entry point @omega\/demo\/lab is stable and removed, but not every item it exported was @deprecated in 1\.0\.0/);
  assert.match(failures(result), /@omega\/demo \.\/lab tryIdea is stable and removed, but was not @deprecated in 1\.0\.0/);
});

test("dry-run: a stable entry point renamed since the release needs a major, not a minor", (t) => {
  const result = dryRun(t, { ...renameLab("stable"), ".changeset/lab.md": minor("Changed: the lab entry point is now lab2.") });
  assert.equal(result.apiNeeds, "major");
  assert.equal(check(result, "api-since-last-release").result, "fail");
});

test("dry-run: an entry point whose every item was deprecated in the release may go in a major", (t) => {
  const deprecated = apiReport("@omega/demo", ["// @public @deprecated\nexport function tryIdea(seed: number): number;"]);
  const result = dryRun(t, { ...removeLab, ".changeset/lab.md": breaking }, { labReport: deprecated, version: "2.0.0" });
  assert.deepEqual(result.problems, []);
  assert.equal(check(result, "deprecation-window").result, "pass");
  assert.match(check(result, "deprecation-window").detail, /^2 stable removals, 0 without a released deprecation$/);
});

test("dry-run: a release whose reports no stability file tiers fails closed", (t) => {
  const files = demoRepoFiles({ stability: tiers("stable") });
  delete files["release/export-stability.json"];
  const repo = fixtureRepo({ ...files, "api-reports/demo/stray.api.md": apiReport("@omega/demo", ["// @public\nexport const X: 1;"]) });
  t.after(repo.cleanup);
  const policy = JSON.parse(git(repo.dir, "show", "HEAD:release/version-policy.json"));
  policy.releases = [{ version: "1.0.0", date: "2026-11-01", commit: repo.base }];
  writeFiles(repo.dir, { "release/version-policy.json": policy, "release/export-stability.json": tiers("stable"), ".changeset/a.md": minor("Added: a thing.") });
  commit(repo.dir, "after the release");
  assert.match(failures(planRelease({ root: repo.dir, date: "2027-01-15" })), /the last release 1\.0\.0 \([0-9a-f]{12}\) has api-reports\/ but no release\/export-stability\.json/);
  writeFiles(repo.dir, { "release/version-policy.json": { ...policy, releases: [] } });
  commit(repo.dir, "forget the release");
  const strayRelease = commit(repo.dir, "release with a stray report");
  writeFiles(repo.dir, { "release/version-policy.json": { ...policy, releases: [{ version: "1.0.0", date: "2026-11-01", commit: strayRelease }] }, "api-reports/demo/stray.api.md": null });
  commit(repo.dir, "record it");
  assert.match(failures(planRelease({ root: repo.dir, date: "2027-01-15" })), /api-reports\/demo\/stray\.api\.md at the last release 1\.0\.0 is the report of no entry point in release\/export-stability\.json then or now/);
});
