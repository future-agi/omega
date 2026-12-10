// Fix round 3, finding 3: a pull request that edits a base changeset in place cannot take back what
// the change it describes was judged with (a package, a bump, an `Upgrade:` paragraph), and the
// release dry-run asks every pending changeset for the Upgrade paragraph an evolving break needs, so
// an edit that slipped past the gate still cannot ship without one. The scenario is the round-3
// probe: an evolving root, released as 1.0.0; PR1 breaks createThing with a minor + Upgrade
// changeset; PR2 edits that changeset.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { planRelease } from "./release-plan.mjs";
import { DEMO_ROOT_REPORT, changeset, commit, demoRepoFiles, demoStability, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const BROKEN = DEMO_ROOT_REPORT.replace("createThing(options: ThingOptions)", "createThing(options: ThingOptions, mode: number)");
const PR1 = changeset({ "@omega/demo": "minor" }, "Changed: createThing takes a mode.\n\nUpgrade: pass mode 0 for the old behaviour.");

/** main: 1.0.0 recorded at the first commit, then PR1 merged. Returns the repo on branch pr2, edited with `text`. */
function editedOnPr2(t, text) {
  const repo = fixtureRepo(demoRepoFiles({ stability: demoStability({ ".": "evolving", "./lab": "experimental" }) }));
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]) });
  commit(repo.dir, "record 1.0.0");
  writeFiles(repo.dir, { "api-reports/demo/index.api.md": BROKEN, ".changeset/break.md": PR1 });
  commit(repo.dir, "PR1: an evolving break, with its Upgrade paragraph");
  git(repo.dir, "checkout", "-q", "-b", "pr2");
  writeFiles(repo.dir, { ".changeset/break.md": text });
  commit(repo.dir, "PR2 edits PR1's changeset in place");
  return repo;
}

const failures = (result) => result.problems.join("\n");
const check = (plan, name) => plan.checks.find((c) => c.check === name);

test("the gate fails an edit that drops a base changeset's Upgrade paragraph, lowers its bump or drops its package", (t) => {
  const dropped = editedOnPr2(t, changeset({ "@omega/demo": "minor" }, "Changed: createThing changed."));
  assert.match(failures(checkApiChanges({ root: dropped.dir, base: "main" })), /\.changeset\/break\.md is on the base and this change edits it so that it drops its Upgrade: paragraph/);
  const lowered = editedOnPr2(t, changeset({ "@omega/demo": "patch" }, "Fixed: nothing to see.\n\nUpgrade: pass mode 0."));
  assert.match(failures(checkApiChanges({ root: lowered.dir, base: "main" })), /edits it so that it lowers @omega\/demo from minor to patch/);
  const renamed = editedOnPr2(t, changeset({ "@omega/other": "minor" }, "Changed: createThing takes a mode.\n\nUpgrade: pass mode 0."));
  const summary = checkApiChanges({ root: renamed.dir, base: "main" });
  assert.match(failures(summary), /edits it so that it no longer names @omega\/demo/);
  assert.match(failures(summary), /\.changeset\/break\.md: @omega\/other is not a package the release ships/);
});

test("the gate lets an edit reword a base changeset or raise its bump", (t) => {
  const reworded = editedOnPr2(t, changeset({ "@omega/demo": "minor" }, "Changed: createThing takes a `mode` number.\n\nUpgrade: pass `0` as the mode to keep the old behaviour."));
  assert.deepEqual(checkApiChanges({ root: reworded.dir, base: "main" }).problems, []);
  const raised = editedOnPr2(t, changeset({ "@omega/demo": "major" }, "Breaking: createThing takes a mode.\n\nUpgrade: pass mode 0 for the old behaviour."));
  assert.deepEqual(checkApiChanges({ root: raised.dir, base: "main" }).problems, []);
});

test("the dry-run asks the pending changesets for the Upgrade paragraph an evolving break needs", (t) => {
  // The probe's PR2b, merged anyway (for example by an admin): the release still fails.
  const repo = editedOnPr2(t, changeset({ "@omega/demo": "minor" }, "Changed: createThing changed."));
  const plan = planRelease({ root: repo.dir, version: "1.1.0", date: "2027-01-10" });
  assert.equal(check(plan, "evolving-upgrade-notes").result, "fail");
  assert.match(failures(plan), /@omega\/demo: changed createThing \(\.\) breaks an evolving item since 1\.0\.0, and no pending changeset that names @omega\/demo has an "Upgrade:" paragraph/);
  // With PR1's changeset as merged, the release passes and its notes carry the upgrade text.
  const intact = editedOnPr2(t, PR1.replace("Changed: createThing takes a mode.", "Changed: createThing takes a mode argument."));
  const ok = planRelease({ root: intact.dir, version: "1.1.0", date: "2027-01-10" });
  assert.deepEqual(ok.problems, []);
  assert.equal(check(ok, "evolving-upgrade-notes").detail, "0 package(s) with an evolving break and no Upgrade: paragraph");
  assert.match(ok.notes, /Upgrade: pass mode 0 for the old behaviour\./);
});

// Only a pre-first-release package absent from BOTH the head stability set and
// the validated distribution ship set may be dropped from a base changeset (UP-03). Removing a
// library's reports still needs a NEW changeset under the existing API-removal rules.
const BOTH = changeset({ "@omega/demo": "minor", "@omega/extra": "minor" }, "Added: a thing in both packages.");
const EXTRA_REPORT = apiReport("@omega/extra", ["// @public\nexport function extraThing(): void;"]);
const DROPPED_PACKAGE_PROBLEM = ".changeset/both.md is on the base and this change edits it so that it no longer names @omega/extra; an edit may reword a changeset or raise its bump, not lower what the change it describes was judged with";
const LOWERED_PACKAGE_PROBLEM = ".changeset/both.md is on the base and this change edits it so that it lowers @omega/demo from minor to patch; an edit may reword a changeset or raise its bump, not lower what the change it describes was judged with";
const REMOVED_API_PROBLEM = "@omega/extra: its API reports changed and no changeset added here names it; add one that bumps major or more (.changeset/README.md). For example: removed entry point @omega/extra (., stable); removed extraThing (., stable)";

/** main ships two synthetic libraries; unpublish removes extra's metadata, manifest, report and base changeset entry. */
function unpublishOnPr(t, { unship = true, demoBump = "minor", restore = false, released = false } = {}) {
  const files = demoRepoFiles();
  const stability = files["release/export-stability.json"];
  stability.packages["@omega/extra"] = { entries: { ".": { tier: "stable" } } };
  const distribution = files["release/distribution.json"];
  distribution.ship.libraries = [...distribution.ship.libraries, "@omega/extra"];
  validateDistribution(distribution);
  const manifest = { ...demoManifest(["."]), name: "@omega/extra", private: false };
  const repo = fixtureRepo({
    ...files,
    "packages/extra/package.json": manifest,
    "api-reports/extra/index.api.md": EXTRA_REPORT,
    ".changeset/both.md": BOTH
  });
  t.after(repo.cleanup);
  if (released) {
    writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]) });
    commit(repo.dir, "record the first release on main");
  }
  git(repo.dir, "checkout", "-q", "-b", "unpublish");
  const headDistribution = validateDistribution({
    ...distribution,
    ship: { ...distribution.ship, libraries: unship ? distribution.ship.libraries.filter((name) => name !== "@omega/extra") : distribution.ship.libraries }
  });
  writeFiles(repo.dir, {
    "release/export-stability.json": demoStability(),
    "release/distribution.json": headDistribution,
    "packages/extra/package.json": null,
    "api-reports/extra/index.api.md": null,
    ".changeset/both.md": changeset({ "@omega/demo": demoBump }, "Added: a thing in the demo package.")
  });
  commit(repo.dir, "remove @omega/extra and drop it from the base changeset");
  if (restore) {
    writeFiles(repo.dir, {
      "release/export-stability.json": stability,
      "release/distribution.json": distribution,
      "packages/extra/package.json": manifest,
      "api-reports/extra/index.api.md": EXTRA_REPORT
    });
    commit(repo.dir, "ship @omega/extra again");
  }
  return repo;
}

test("before any release, a genuine library unpublish may drop its base entry but still needs an API-removal changeset", (t) => {
  const repo = unpublishOnPr(t);
  const distribution = validateDistribution(JSON.parse(git(repo.dir, "cat-file", "-p", "HEAD:release/distribution.json")));
  assert.equal(distribution.ship.cli, "@omega/cli");
  assert.equal(distribution.ship.libraries.includes("@omega/extra"), false, "the removed library is absent from the validated ship list");
  assert.equal(git(repo.dir, "ls-tree", "-r", "--name-only", "HEAD", "--", "packages/extra", "api-reports/extra"), "", "the removed library's manifest and report are absent at head");
  // entriesAcross retains the removed stable entry; assessment reports its entry point and extraThing
  // as major removals. Editing a BASE changeset is not an ADDED changeset that can cover those removals.
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [REMOVED_API_PROBLEM]);
  writeFiles(repo.dir, {
    ".changeset/remove-extra.md": changeset({ "@omega/extra": "major" }, "Breaking: remove the extra library before its first release.\n\nUpgrade: remove imports of @omega/extra.")
  });
  commit(repo.dir, "cover the independent API-removal requirement");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, []);
});

for (const [label, invalidate, error] of [
  ["JSON null", () => null, /must be a JSON object/],
  ["an empty object", () => ({}), /schemaVersion must be 1/],
  ["a missing ship object", ({ ship, ...rest }) => rest, /ship\.cli must be the workspace name/],
  ["non-array libraries", (dist) => ({ ...dist, ship: { ...dist.ship, libraries: {} } }), /ship\.libraries must list workspace names/],
  ["a published library name in the workspace ship list", (dist) => ({ ...dist, ship: { ...dist.ship, libraries: [...dist.ship.libraries, publishedNpmName(dist, "@omega/extra")] } }), /ship\.libraries must list workspace names/],
  ["a published CLI name in the workspace ship field", (dist) => ({ ...dist, ship: { ...dist.ship, cli: dist.names.npm } }), /ship\.cli must be the workspace name/],
  ["a missing CLI", (dist) => ({ ...dist, ship: { libraries: dist.ship.libraries } }), /ship\.cli must be the workspace name/],
  ["a missing mandatory core library", (dist) => ({ ...dist, ship: { ...dist.ship, libraries: dist.ship.libraries.filter((name) => name !== "@omega/core") } }), /ship\.libraries must include @omega\/core/]
]) {
  test(`before any release, ${label} in head distribution exempts nothing and preserves other problems`, (t) => {
    const repo = unpublishOnPr(t);
    const distribution = JSON.parse(git(repo.dir, "cat-file", "-p", "HEAD:release/distribution.json"));
    const invalid = invalidate(distribution);
    assert.throws(() => validateDistribution(invalid), error);
    // A literal JSON null is distinct from writeFiles' null sentinel for deleting the file.
    writeFiles(repo.dir, { "release/distribution.json": `${JSON.stringify(invalid)}\n` });
    commit(repo.dir, "commit invalid shipping metadata");
    assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
  });
}

for (const [label, text] of [["absent", null], ["unparseable", "{\n"]]) {
  test(`before any release, ${label} head distribution exempts nothing and preserves other problems`, (t) => {
    const repo = unpublishOnPr(t);
    writeFiles(repo.dir, { "release/distribution.json": text });
    commit(repo.dir, "make shipping evidence unavailable");
    assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
  });
}

test("the exemption uses the requested committed head, not another commit or the working tree", (t) => {
  const repo = unpublishOnPr(t);
  const validHead = git(repo.dir, "rev-parse", "HEAD");
  const validDistribution = JSON.parse(git(repo.dir, "cat-file", "-p", "HEAD:release/distribution.json"));
  writeFiles(repo.dir, { "release/distribution.json": "null\n" });
  commit(repo.dir, "commit invalid shipping evidence after the requested head");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main", head: validHead }).problems, [REMOVED_API_PROBLEM]);
  writeFiles(repo.dir, { "release/distribution.json": validDistribution });
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
});

test("before any release, removing a library's stability metadata while it remains shipped exempts nothing", (t) => {
  const repo = unpublishOnPr(t, { unship: false });
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
});

test("before any release, a library retained in stability is not exempt even when it leaves the ship list", (t) => {
  const repo = unpublishOnPr(t);
  const stability = demoStability();
  stability.packages["@omega/extra"] = { entries: { ".": { tier: "stable" } } };
  writeFiles(repo.dir, { "release/export-stability.json": stability });
  commit(repo.dir, "retain the extra library in stability metadata");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
});

test("before any release, removing CLI stability metadata while the CLI remains shipped exempts nothing", (t) => {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    ".changeset/both.md": changeset({ "@omega/demo": "minor", "@omega/cli": "minor" }, "Added: a thing in both packages.")
  });
  t.after(repo.cleanup);
  const stability = demoStability();
  delete stability.cli;
  writeFiles(repo.dir, {
    "release/export-stability.json": stability,
    ".changeset/both.md": changeset({ "@omega/demo": "minor" }, "Added: a thing in the demo package.")
  });
  commit(repo.dir, "drop only CLI stability metadata and its changeset entry");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: repo.base }).problems, [
    ".changeset/both.md is on the base and this change edits it so that it no longer names @omega/cli; an edit may reword a changeset or raise its bump, not lower what the change it describes was judged with"
  ]);
});

test("before any release, an unpublish exempts only the unpublished package: lowering a retained one is still a weakening", (t) => {
  const repo = unpublishOnPr(t, { demoBump: "patch" });
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [LOWERED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
});

test("before any release, a package removed and shipped again within the change is not exempt", (t) => {
  const repo = unpublishOnPr(t, { restore: true });
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM]);
});

test("once a release is recorded, the same library drop is still a weakening", (t) => {
  const repo = unpublishOnPr(t, { released: true });
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, [DROPPED_PACKAGE_PROBLEM, REMOVED_API_PROBLEM]);
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { publishedNpmName, validateDistribution } from "../release/coordinates.mjs";
import { apiReport, demoManifest } from "./test-fixtures.mjs";
