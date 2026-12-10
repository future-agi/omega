// The release dry-run (E17's second test): every Breaking entry bumps the major, the built version
// is the planned one, the API since the last release is covered, and a stable removal had a
// released deprecation. Each test builds a repository with a recorded release at its base commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fencedLines } from "./lib/changelog.mjs";
import { validatePolicy, releaseLines } from "./lib/release-history.mjs";
import { planRelease } from "./release-plan.mjs";
import { DEMO_ROOT_REPORT, changeset, commit, demoRepoFiles, fixtureRepo, writeFiles } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "release-plan.mjs");
const policyWith = (releases) => ({
  schemaVersion: 1,
  semver: { majorZeroException: false },
  deprecation: { minimumMinorReleases: 1, removal: "major" },
  securityFixes: { previousMajorMonths: 12 },
  firstPublicRelease: { version: "1.0.0" },
  releases
});

/** A repository whose base commit is release 1.2.0 (recorded in the policy by a second commit). */
function released(t, { rootReport = DEMO_ROOT_REPORT } = {}) {
  const repo = fixtureRepo(demoRepoFiles({ rootReport }));
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": policyWith([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }, { version: "1.1.0", date: "2026-12-01", commit: repo.base }, { version: "1.2.0", date: "2027-01-10", commit: repo.base }]) });
  commit(repo.dir, "record the releases");
  return repo;
}

const plan = (dir, options = {}) => planRelease({ root: dir, date: "2027-03-01", ...options });
const failures = (result) => result.problems.join("\n");
const check = (result, name) => result.checks.find((c) => c.check === name);

test("before the first publish the plan is firstPublicRelease.version and the release checks do not apply", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  const result = plan(repo.dir);
  assert.equal(result.kind, "first");
  assert.equal(result.version, "1.0.0");
  assert.equal(check(result, "breaking-bumps-major").result, "not applicable");
  assert.deepEqual(result.problems, []);
  assert.match(failures(plan(repo.dir, { version: "0.1.0" })), /built as 0\.1\.0, but the plan is 1\.0\.0/);
});

test("a minor changeset plans the next minor, and nothing pending plans no release", (t) => {
  const repo = released(t);
  assert.equal(plan(repo.dir).version, null);
  writeFiles(repo.dir, { ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing.") });
  const result = plan(repo.dir, { version: "1.3.0" });
  assert.equal(result.version, "1.3.0");
  assert.deepEqual(result.problems, []);
  assert.equal(check(result, "built-version").result, "pass");
  assert.match(result.notes, /^# 1\.3\.0 \(2027-03-01\)\n\n## Added\n\n- a thing\. \(@future-agi\/omega-demo\)/);
});

test("a Breaking changeset plans the next major and starts the previous line's security window", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, { ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: createThing is renamed.\n\nUpgrade: call makeThing.") });
  const result = plan(repo.dir);
  assert.equal(result.version, "2.0.0");
  assert.equal(check(result, "breaking-bumps-major").result, "pass");
  assert.deepEqual(result.previousLine, { major: 1, securityFixesUntil: "2028-03-01" });
  assert.match(failures(plan(repo.dir, { version: "1.3.0" })), /built as 1\.3\.0 \(minor from 1\.2\.0\), but the plan is 2\.0\.0/);
});

test("a Breaking entry under Unreleased in CHANGELOG.md fails a release that does not bump the major", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` throws on an empty label.\n\n### Added\n\n- x\n",
    ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing.")
  });
  const result = plan(repo.dir);
  assert.equal(check(result, "breaking-bumps-major").result, "fail");
  assert.match(failures(result), /a Breaking entry would ship in 1\.3\.0 \(minor from 1\.2\.0\), which does not bump the major: CHANGELOG\.md Unreleased Breaking: `createThing` throws/);
});

test("API changes since the release are summed: changesets that bump too little fail the dry-run", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("    run(input: string): Promise<string>;\n", "    run(input: string, signal: AbortSignal): Promise<string>;\n"),
    ".changeset/fix.md": changeset({ "@omega/demo": "patch" }, "Fixed: run honours aborts.")
  });
  const result = plan(repo.dir);
  assert.equal(check(result, "api-since-last-release").result, "fail");
  assert.match(failures(result), /the API changed since 1\.2\.0 in ways that need a major release; the pending changesets bump patch\. For example: changed @omega\/demo Thing\.run/);
});

test("deprecation window: a stable removal passes only when the last release had it deprecated", (t) => {
  const withoutLegacy = DEMO_ROOT_REPORT.replace("    // @deprecated (undocumented)\n    readonly legacyName?: string;\n", "");
  const breaking = changeset({ "@omega/demo": "major" }, "Breaking: legacyName and id are removed.\n\nUpgrade: use name.");
  // legacyName was @deprecated in 1.2.0's report, so removing it in 2.0.0 is allowed.
  const deprecated = released(t);
  writeFiles(deprecated.dir, { "api-reports/demo/index.api.md": withoutLegacy, ".changeset/drop.md": breaking });
  const ok = plan(deprecated.dir);
  assert.deepEqual(ok.problems, []);
  assert.equal(check(ok, "deprecation-window").result, "pass");
  // id was never deprecated, so removing it, even in a major, is refused.
  const notDeprecated = released(t);
  writeFiles(notDeprecated.dir, { "api-reports/demo/index.api.md": withoutLegacy.replace("    // (undocumented)\n    readonly id: string;\n", ""), ".changeset/drop.md": breaking });
  const refused = plan(notDeprecated.dir);
  assert.equal(check(refused, "deprecation-window").result, "fail");
  assert.match(failures(refused), /@omega\/demo \. Thing\.id is stable and removed, but was not @deprecated in 1\.2\.0/);
  assert.doesNotMatch(failures(refused), /legacyName/);
});

test("a release that cannot be read, or that has no reports, fails instead of passing blind", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": policyWith([{ version: "1.0.0", date: "2026-11-01", commit: "0".repeat(40) }]), ".changeset/a.md": changeset({ "@omega/demo": "minor" }, "Added: a.") });
  assert.match(failures(plan(repo.dir)), /names commit 0{40}, which this clone cannot read/);
});

test("the policy file is validated: history order, single bumps, dates, commits and the rules", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(validatePolicy(policyWith([{ version: "1.0.0", date: "2026-11-01", commit: sha }, { version: "1.1.0", date: "2026-12-01", commit: sha }, { version: "1.2.0", date: "2026-12-02", commit: sha }])), []);
  // A patch of the same line after a newer minor is not a release the policy makes.
  assert.deepEqual(validatePolicy(policyWith([{ version: "1.0.0", date: "2026-11-01", commit: sha }, { version: "1.1.0", date: "2026-12-01", commit: sha }, { version: "1.0.1", date: "2026-12-02", commit: sha }])), [
    "releases[2] (1.0.1) is not newer than 1.1.0; after a newer release only the next patch release of an older major line (a security fix) may be recorded"
  ]);
  const problems = validatePolicy({ ...policyWith([{ version: "1.0.0", date: "2026-11-01", commit: sha }, { version: "1.2.0", date: "2026-10-01", commit: "abc" }]), semver: { majorZeroException: true }, securityFixes: { previousMajorMonths: 6 } });
  assert.match(problems.join("\n"), /majorZeroException must be false/);
  assert.match(problems.join("\n"), /previousMajorMonths must be at least 12/);
  assert.match(problems.join("\n"), /skips a version after 1\.0\.0/);
  assert.match(problems.join("\n"), /commit must be a full 40-character/);
  assert.match(problems.join("\n"), /date is before 1\.0\.0's/);
  assert.match(validatePolicy(policyWith([{ version: "0.1.0", date: "2026-11-01", commit: sha }])).join(), /firstPublicRelease\.version says 1\.0\.0/);
});

test("release lines: the previous major gets 12 months of security fixes from the next major's first release", () => {
  const sha = "b".repeat(40);
  const policy = policyWith([
    { version: "1.0.0", date: "2026-11-01", commit: sha },
    { version: "1.1.0", date: "2027-02-01", commit: sha },
    { version: "2.0.0", date: "2027-03-31", commit: sha },
    { version: "1.1.1", date: "2027-04-02", commit: sha }
  ]);
  assert.deepEqual(validatePolicy(policy), [], "the history is one the policy allows");
  assert.deepEqual(releaseLines(policy, "2027-05-01"), [
    { major: 1, firstRelease: "1.0.0", latest: "1.1.1", status: "security fixes", securityFixesUntil: "2028-03-31" },
    { major: 2, firstRelease: "2.0.0", latest: "2.0.0", status: "current", securityFixesUntil: null }
  ]);
  assert.equal(releaseLines(policy, "2028-04-01")[0].status, "ended");
});

test("the command line exits 1 when a check fails and 0 when the plan holds", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, { ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: createThing is renamed.\n\nUpgrade: call makeThing.") });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--date", "2027-03-01", ...args], { encoding: "utf8" });
  const pass = run("--version", "2.0.0");
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /release-plan \[next\]: last 1\.2\.0 -> 2\.0\.0 \(major\)/);
  assert.match(pass.stdout, /security-window: info \(1\.x gets security fixes until 2028-03-01/);
  const fail = run("--version", "1.3.0");
  assert.equal(fail.status, 1);
});

test("a tier lowered since the release still holds the release to the old tier", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    "release/export-stability.json": { schemaVersion: 1, tiers: {}, cli: { package: "@omega/cli" }, packages: { "@omega/demo": { entries: { ".": { tier: "evolving" }, "./lab": { tier: "experimental" } } } } },
    "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("    run(input: string): Promise<string>;\n", ""),
    ".changeset/lower.md": changeset({ "@omega/demo": "minor" }, "Changed: the root entry is evolving, and Thing.run is gone.")
  });
  const result = plan(repo.dir);
  assert.equal(check(result, "api-since-last-release").result, "fail");
  assert.match(failures(result), /need a major release; the pending changesets bump minor\. For example: tier-lowered @omega\/demo tier of \./);
});

test("a tier lowered since the release keeps a removed item stable for the deprecation window", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    "release/export-stability.json": { schemaVersion: 1, tiers: {}, cli: { package: "@omega/cli" }, packages: { "@omega/demo": { entries: { ".": { tier: "evolving" }, "./lab": { tier: "experimental" } } } } },
    "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("    // (undocumented)\n    readonly id: string;\n", ""),
    ".changeset/lower.md": changeset({ "@omega/demo": "major" }, "Breaking: the root entry is evolving, and Thing.id is gone.\n\nUpgrade: read the id from the run.")
  });
  const result = plan(repo.dir);
  assert.equal(result.version, "2.0.0");
  assert.equal(check(result, "deprecation-window").result, "fail");
  assert.match(failures(result), /@omega\/demo \. Thing\.id is stable and removed, but was not @deprecated in 1\.2\.0/);
});

test("A1b: a deprecated stable member removed under an api-compatible note still needs a major", (t) => {
  const withoutLegacy = DEMO_ROOT_REPORT.replace("    // @deprecated (undocumented)\n    readonly legacyName?: string;\n", "");
  const note = "\n\n<!-- api-compatible: @omega/demo#Thing.legacyName - it was deprecated in 1.0.0 and returns undefined already -->";
  const waived = released(t);
  writeFiles(waived.dir, { "api-reports/demo/index.api.md": withoutLegacy, ".changeset/drop.md": changeset({ "@omega/demo": "minor" }, `Changed: Thing.legacyName is removed.\n\nUpgrade: read id instead.${note}`) });
  const minor = plan(waived.dir, { version: "1.3.0" });
  assert.equal(check(minor, "api-since-last-release").result, "fail");
  assert.match(failures(minor), /need a major release; the pending changesets bump minor\. For example: removed @omega\/demo Thing\.legacyName/);
  const major = released(t);
  writeFiles(major.dir, { "api-reports/demo/index.api.md": withoutLegacy, ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: Thing.legacyName is removed.\n\nUpgrade: read id instead.") });
  assert.deepEqual(plan(major.dir, { version: "2.0.0" }).problems, []);
});

// The notes also list every Breaking entry under Unreleased in CHANGELOG.md and in each package's
// CHANGELOG.md, word for word and by changelog. A package the release does not ship may have no
// changeset, so its own changelog is the only record of its breaks.
const STUDIO_CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Breaking",
  "- `studio serve` binds to loopback only. Pass `--host` for another address.",
  "- The run store keeps 30 days of runs, not every run. Set `retentionDays` to keep",
  "  more; an old run is deleted on the next start.",
  "",
  "### Fixed",
  "- A run with no title shows its id.",
  "",
  "## [0.9.0] - 2027-01-02",
  "",
  "### Breaking",
  "- The studio port moved to 4310.",
  ""
].join("\n");
const STUDIO_FILES = { "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true }, "packages/studio/CHANGELOG.md": STUDIO_CHANGELOG };
const RENAME = changeset({ "@omega/demo": "major" }, "Breaking: `createThing` is renamed to `makeThing`.\n\nUpgrade: Call `makeThing` instead.");
const RENAMED = "- `createThing` is renamed to `makeThing`. (@future-agi/omega-demo) Upgrade: Call `makeThing` instead.";

test("the notes list each changelog's Unreleased Breaking entries word for word, a private package's too, and a changeset's change once", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    ...STUDIO_FILES,
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` is renamed to `makeThing`. Call `makeThing` instead. <!-- id: doc:1 -->\n- `Thing.run` rejects an empty input.\n\n### Added\n\n- x\n\n## 2027-01-05\n\n### Breaking\n\n- `THING_VERSION` is `thing/1`.\n",
    ".changeset/rename.md": RENAME
  });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, []);
  assert.equal(`${result.bump} ${result.version}`, "major 2.0.0");
  const expected = [
    "# 2.0.0 (2027-03-01)",
    "",
    "## Breaking",
    "",
    RENAMED,
    "",
    "### CHANGELOG.md",
    "",
    "- `Thing.run` rejects an empty input.",
    "",
    "### @future-agi/omega-studio (packages/studio/CHANGELOG.md)",
    "",
    "- `studio serve` binds to loopback only. Pass `--host` for another address.",
    "- The run store keeps 30 days of runs, not every run. Set `retentionDays` to keep",
    "  more; an old run is deleted on the next start.",
    ""
  ].join("\n");
  assert.equal(result.notes, expected);
  assert.equal(result.notes.split("`createThing` is renamed").length - 1, 1, "the change the changeset and CHANGELOG.md both describe is listed once");
  // The file --notes writes, which the version-policy workflow keeps as release-notes.md.
  const out = mkdtempSync(path.join(os.tmpdir(), "omega-release-notes-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--date", "2027-03-01", "--notes", path.join(out, "release-notes.md")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(readFileSync(path.join(out, "release-notes.md"), "utf8"), expected);
  // The policy refuses a changeset for the private package, so its changelog is its only record.
  writeFiles(repo.dir, { ".changeset/studio.md": changeset({ "@omega/studio": "major" }, "Breaking: `studio serve` binds to loopback only.\n\nUpgrade: pass `--host`.") });
  assert.match(failures(plan(repo.dir)), /\.changeset\/studio\.md: @omega\/studio is not a package the release ships/);
});

test("a changelog with no Unreleased Breaking entries, and a released section's Breaking entries, change nothing", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, { ".changeset/rename.md": RENAME });
  const before = plan(repo.dir).notes;
  assert.equal(before, `# 2.0.0 (2027-03-01)\n\n## Breaking\n\n${RENAMED}\n`);
  writeFiles(repo.dir, {
    ...STUDIO_FILES,
    "packages/studio/CHANGELOG.md": STUDIO_CHANGELOG.replace(/### Breaking\n- `studio serve`[^\n]*\n- The run store[^\n]*\n[^\n]*\n\n/, ""),
    "packages/hub/package.json": { name: "@omega/hub", version: "0.0.1", private: true },
    "packages/hub/CHANGELOG.md": "# Changelog\n\n## 2027-01-02\n\n### Breaking\n\n- Hub entries need a `version`.\n",
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Added\n\n- x\n\n## 2027-01-05\n\n### Breaking\n\n- `THING_VERSION` is `thing/1`.\n"
  });
  assert.doesNotMatch(readFileSync(path.join(repo.dir, "packages/studio/CHANGELOG.md"), "utf8"), /loopback/);
  assert.equal(plan(repo.dir).notes, before);
});

test("the first public release's notes hold CHANGELOG.md's Unreleased Breaking entries under their topics", (t) => {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` throws on an empty label.\n\n#### Tracing\n\n- Chat spans name the vendor. <!-- id: doc:584 -->\n\n#### Memory\n\n- `search()` throws for a query without `text`. Pass one:\n\n  ```ts\n  await store.search({ text: \"x\", scopes: [\"user\"] });\n  ```\n\n### Added\n\n- x\n"
  });
  t.after(repo.cleanup);
  const result = plan(repo.dir);
  assert.equal(`${result.kind} ${result.version} ${result.changelogBreakingEntries}`, "first 1.0.0 3");
  assert.equal(result.notes, "# 1.0.0 (2027-03-01)\n\n## Breaking\n\n### CHANGELOG.md\n\n- `createThing` throws on an empty label.\n\n#### Tracing\n\n- Chat spans name the vendor. <!-- id: doc:584 -->\n\n#### Memory\n\n- `search()` throws for a query without `text`. Pass one:\n\n  ```ts\n  await store.search({ text: \"x\", scopes: [\"user\"] });\n  ```\n");
});

test("a security release of an older line leaves out a package's Breaking entries its line's release already shipped", (t) => {
  const repo = fixtureRepo({ ...demoRepoFiles(), ...STUDIO_FILES });
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": policyWith([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }, { version: "2.0.0", date: "2027-01-01", commit: repo.base }]) });
  commit(repo.dir, "record the releases");
  writeFiles(repo.dir, { ".changeset/fix.md": changeset({ "@omega/demo": "patch" }, "Security: the session token is compared in constant time.") });
  const result = planRelease({ root: repo.dir, line: "1", date: "2027-02-01" });
  assert.deepEqual(result.problems, []);
  assert.equal(result.notes, "# 1.0.1 (2027-02-01)\n\n## Security\n\n- the session token is compared in constant time. (@future-agi/omega-demo)\n");
});

test("a Breaking entry with a Fixed or Added changeset's text stays under Breaking; only a Breaking changeset's text is listed once", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` is renamed to `makeThing`. Call `makeThing` instead.\n- `Thing.run` rejects an empty input.\n- `Thing.id` is a string.\n\n### Fixed\n\n- `Thing.run` rejects an empty input.\n",
    ".changeset/rename.md": RENAME,
    ".changeset/run.md": changeset({ "@omega/demo": "patch" }, "Fixed: `Thing.run` rejects an empty input."),
    ".changeset/id.md": changeset({ "@omega/demo": "minor" }, "Added: `Thing.id` is a string.")
  });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, []);
  assert.equal(result.notes, [
    "# 2.0.0 (2027-03-01)",
    "",
    "## Breaking",
    "",
    RENAMED,
    "",
    "### CHANGELOG.md",
    "",
    "- `Thing.run` rejects an empty input.",
    "- `Thing.id` is a string.",
    "",
    "## Added",
    "",
    "- `Thing.id` is a string. (@future-agi/omega-demo)",
    "",
    "## Fixed",
    "",
    "- `Thing.run` rejects an empty input. (@future-agi/omega-demo)",
    ""
  ].join("\n"));
});

test("a package changelog's Unreleased Breaking entry, a private package's too, fails a release that does not bump the major", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, { ...STUDIO_FILES, ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing.") });
  const result = plan(repo.dir);
  assert.deepEqual(check(result, "breaking-bumps-major"), { check: "breaking-bumps-major", result: "fail", detail: "2 Breaking entries, planned bump minor" });
  assert.equal(`${result.bump} ${result.version} ${result.changelogBreakingEntries} ${result.packageChangelogBreakingEntries}`, "minor 1.3.0 0 2");
  const ships = "a Breaking entry would ship in 1.3.0 (minor from 1.2.0), which does not bump the major: @omega/studio (packages/studio/CHANGELOG.md) Unreleased Breaking:";
  assert.deepEqual(result.problems, [
    `${ships} \`studio serve\` binds to loopback only. Pass \`--host\` for another address.`,
    `${ships} The run store keeps 30 days of runs, not every run. Set \`retentionDays\` to keep`
  ]);
  const run = spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--date", "2027-03-01"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /; 0 Breaking entries under Unreleased in CHANGELOG\.md and 2 in package changelogs\n/);
  // A major release ships them, and the first release counts them.
  writeFiles(repo.dir, { ".changeset/rename.md": RENAME });
  const major = plan(repo.dir);
  assert.deepEqual(major.problems, []);
  assert.equal(check(major, "breaking-bumps-major").detail, "3 Breaking entries, 1.2.0 -> 2.0.0 is a major");
  const first = fixtureRepo({ ...demoRepoFiles(), ...STUDIO_FILES });
  t.after(first.cleanup);
  assert.equal(check(plan(first.dir), "breaking-bumps-major").detail, "no release yet: the first public release is 1.0.0; 0 Breaking entries in CHANGELOG.md, 2 in package changelogs and 0 Breaking changesets ship in it");
});

test("a changelog whose Unreleased or Breaking heading or entry marker the dry-run does not read fails it, naming the line", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    ".changeset/rename.md": RENAME,
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking changes\n\n- `Thing.id` is a string.\n\n### Breaking\n\n- `Thing.run` rejects an empty input.\n\n### Breaking\n\n- `Thing.name` is required.\n",
    "packages/hub/package.json": { name: "@omega/hub", version: "0.0.1", private: true },
    "packages/hub/CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- Hub entries need a `version`.\n* Hub ids are lower case.\n\n```md\n* not an entry: fenced code\n```\n",
    "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true },
    "packages/studio/CHANGELOG.md": "# Changelog\n\n## [Unreleased] - 2027-02-01\n\n### Breaking\n\n- The studio port moved to 4310.\n"
  });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, [
    "CHANGELOG.md:5: \"### Breaking changes\" is not read as the Breaking section, so no entry under it is counted or listed; the heading is \"### Breaking\"",
    "CHANGELOG.md:13: \"### Breaking\" is a second Breaking section under Unreleased; only the first one is read",
    "packages/hub/CHANGELOG.md:8: \"* Hub ids are lower case.\" is not a \"- \" item, so it is neither counted nor listed",
    "packages/studio/CHANGELOG.md:3: \"## [Unreleased] - 2027-02-01\" is not read as the Unreleased section, so no Breaking entry under it is counted or listed; the heading is \"## Unreleased\" or \"## [Unreleased]\""
  ]);
  // The forms the dry-run reads raise nothing: test 14's changelogs pass with both headings.
  writeFiles(repo.dir, {
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `Thing.id` is a string.\n",
    "packages/hub/CHANGELOG.md": null,
    "packages/studio/CHANGELOG.md": STUDIO_CHANGELOG
  });
  assert.deepEqual(plan(repo.dir).problems, []);
});

test("a relative link in the notes points into the public repository at the release tag; absolute links, anchors and code stay as written", (t) => {
  const repo = released(t);
  const changelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "### Breaking",
    "",
    "- `Thing.run` rejects an empty input: [Upgrading](docs/public-docs/help/upgrading.md#breaking-changes-and-what-to-change), [the spec](https://example.com/spec#run), [above](#breaking) and `[code](docs/x.md)`.",
    "- Configs move to [the help folder](docs/public-docs/help/). Before:",
    "",
    "  ~~~md",
    "  [kept](docs/public-docs/help/upgrading.md)",
    "  ~~~",
    ""
  ].join("\n");
  writeFiles(repo.dir, {
    "docs/public-docs/help/upgrading.md": "# Upgrading\n\n## Breaking changes and what to change\n",
    "CHANGELOG.md": changelog,
    ".changeset/rename.md": changeset({ "@omega/demo": "major" }, "Breaking: `createThing` is renamed to `makeThing`.\n\nUpgrade: read [Upgrading](docs/public-docs/help/upgrading.md#breaking-changes-and-what-to-change)."),
    "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true },
    "packages/studio/CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n\n### Breaking\n- The store moved, see [the demo manifest](../demo/package.json) and [elsewhere](../../../outside.md).\n"
  });
  const notes = (link) => [
    "# 2.0.0 (2027-03-01)",
    "",
    "## Breaking",
    "",
    `- \`createThing\` is renamed to \`makeThing\`. (@future-agi/omega-demo) Upgrade: read [Upgrading](${link("blob", "docs/public-docs/help/upgrading.md")}#breaking-changes-and-what-to-change).`,
    "",
    "### CHANGELOG.md",
    "",
    `- \`Thing.run\` rejects an empty input: [Upgrading](${link("blob", "docs/public-docs/help/upgrading.md")}#breaking-changes-and-what-to-change), [the spec](https://example.com/spec#run), [above](#breaking) and \`[code](docs/x.md)\`.`,
    `- Configs move to [the help folder](${link("tree", "docs/public-docs/help/")}). Before:`,
    "",
    "  ~~~md",
    "  [kept](docs/public-docs/help/upgrading.md)",
    "  ~~~",
    "",
    "### @future-agi/omega-studio (packages/studio/CHANGELOG.md)",
    "",
    `- The store moved, see [the demo manifest](${link("blob", "../demo/package.json", "packages/demo/package.json")}) and [elsewhere](../../../outside.md).`,
    ""
  ].join("\n");
  // No public repository named yet (the real repository today): every link as written, and the plan says so.
  const unset = plan(repo.dir);
  assert.deepEqual(unset.problems, []);
  assert.equal(unset.notes, notes((kind, written) => written));
  writeFiles(repo.dir, { ".github/workflow-policy.json": { schemaVersion: 1, publish: { workflow: "publish.yml", repository: "example-org/omega", tagPattern: "v*" } } });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, []);
  const url = (kind, written, file = written.replace(/\/$/, "")) => `https://github.com/example-org/omega/${kind}/v2.0.0/${file}`;
  assert.equal(result.notes, notes(url));
  assert.equal(check(unset, "notes-links").detail, "5 relative links are left as written: .github/workflow-policy.json names no publish.repository, the public repository the release is tagged in");
  assert.equal(check(result, "notes-links").detail, "4 relative links point into https://github.com/example-org/omega at the tag v2.0.0; 1 leaves the repository and is left as written");
  assert.equal(readFileSync(path.join(repo.dir, "CHANGELOG.md"), "utf8"), changelog, "the changelog itself is not rewritten");
});

// Lead ruling 274: while publish.repository is unset, the dry-run warns by name that the notes keep
// relative links, and still passes; the publish refuses such notes (scripts/ci/publish/publish.test.mjs).
const STAND_IN_REPOSITORY = { ".github/workflow-policy.json": { schemaVersion: 1, publish: { workflow: "publish.yml", repository: "example-org/omega", tagPattern: "v*" } } };
const runPlan = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, "--root", dir, "--date", "2027-03-01", ...args], { encoding: "utf8" });

test("while publish.repository is unset the dry-run warns, with or without --version, that the notes keep relative links, and still passes", (t) => {
  const repo = released(t);
  const changelog = "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `Thing.run` rejects an empty input: [Upgrading](docs/upgrading.md#run), [the spec](https://example.com/spec) and [the help folder](docs/).\n- `Thing.id` is a string; see [Upgrading](docs/upgrading.md#id).\n";
  writeFiles(repo.dir, {
    "docs/upgrading.md": "# Upgrading\n",
    "CHANGELOG.md": changelog,
    ".changeset/rename.md": changeset({ "@omega/demo": "major" }, "Breaking: `createThing` is renamed.\n\nUpgrade: read [Upgrading](docs/upgrading.md).")
  });
  const targets = ["docs/upgrading.md", "docs/upgrading.md#run", "docs/", "docs/upgrading.md#id"];
  const warning = "notes-links: the notes keep 4 relative links because publish.repository is unset in .github/workflow-policy.json, and the publish refuses notes that hold one (scripts/ci/publish/guard.mjs): docs/upgrading.md, docs/upgrading.md#run, docs/ and 1 more";
  for (const version of [undefined, "2.0.0"]) {
    const result = plan(repo.dir, { version });
    assert.deepEqual(result.problems, [], "a warning, not a failure");
    assert.deepEqual(check(result, "notes-links"), { check: "notes-links", result: "warn", detail: "4 relative links are left as written: .github/workflow-policy.json names no publish.repository, the public repository the release is tagged in" });
    assert.deepEqual(result.warnings, [warning]);
    assert.deepEqual(result.notesRelativeLinks, targets);
    const run = runPlan(repo.dir, ...(version ? ["--version", version] : []));
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /\n {2}notes-links: warn \(4 relative links are left as written: /);
    assert.ok(run.stdout.endsWith(`\nWARN ${warning}\n`), run.stdout);
  }
  // Control: a stand-in public repository makes every link absolute, and nothing is kept or warned.
  writeFiles(repo.dir, STAND_IN_REPOSITORY);
  const set = plan(repo.dir, { version: "2.0.0" });
  assert.deepEqual(set.problems, []);
  assert.deepEqual(check(set, "notes-links"), { check: "notes-links", result: "info", detail: "4 relative links point into https://github.com/example-org/omega at the tag v2.0.0" });
  assert.deepEqual([set.warnings, set.notesRelativeLinks], [[], []]);
  assert.ok(set.notes.includes("[Upgrading](https://github.com/example-org/omega/blob/v2.0.0/docs/upgrading.md#run)") && set.notes.includes("[the help folder](https://github.com/example-org/omega/tree/v2.0.0/docs)"), set.notes);
  const setRun = runPlan(repo.dir, "--version", "2.0.0");
  assert.equal(setRun.status, 0, setRun.stdout + setRun.stderr);
  assert.doesNotMatch(setRun.stdout, /^WARN /m);
  // A link that leaves the repository stays relative even then, and is warned about.
  writeFiles(repo.dir, { "CHANGELOG.md": changelog.replace("[the help folder](docs/)", "[elsewhere](../outside.md)") });
  assert.deepEqual(plan(repo.dir).warnings, ["notes-links: the notes keep 1 relative link because it leaves the repository, and the publish refuses notes that hold one (scripts/ci/publish/guard.mjs): ../outside.md"]);
  writeFiles(repo.dir, { ".github/workflow-policy.json": null });
  assert.deepEqual(plan(repo.dir).warnings, ["notes-links: the notes keep 4 relative links because publish.repository is unset in .github/workflow-policy.json (1 of them also leaves the repository), and the publish refuses notes that hold one (scripts/ci/publish/guard.mjs): docs/upgrading.md, docs/upgrading.md#run, ../outside.md and 1 more"]);
  writeFiles(repo.dir, { ".github/workflow-policy.json": "{" });
  assert.match(plan(repo.dir).warnings.join("\n"), /^notes-links: the notes keep 4 relative links because \.github\/workflow-policy\.json cannot be read for publish\.repository \(.+\) \(1 of them also leaves the repository\), and the publish refuses/);
  // Control: notes with no relative link warn of nothing while publish.repository is unset.
  writeFiles(repo.dir, {
    ".github/workflow-policy.json": null,
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `Thing.run` rejects an empty input: [the spec](https://example.com/spec) and [above](#breaking).\n",
    ".changeset/rename.md": RENAME
  });
  const none = plan(repo.dir, { version: "2.0.0" });
  assert.deepEqual([none.problems, none.warnings, none.notesRelativeLinks], [[], [], []]);
  assert.deepEqual(check(none, "notes-links"), { check: "notes-links", result: "info", detail: "the notes hold no relative link" });
  assert.doesNotMatch(runPlan(repo.dir, "--version", "2.0.0").stdout, /^WARN /m);
});

test("an image's link goes to raw/, an <angle> target keeps its brackets, a reference definition is rewritten, and an HTML comment is left alone", (t) => {
  const repo = released(t);
  writeFiles(repo.dir, {
    ...STAND_IN_REPOSITORY,
    "docs/a.png": "png\n",
    "docs/x y.md": "# x\n",
    "docs/x.md": "# x\n",
    ".changeset/rename.md": RENAME,
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- Image ![img](docs/a.png), angle [a](<docs/x y.md>), comment <!-- [c](docs/x.md) --> end.\n\n  [r]: docs/x.md\n"
  });
  const entry = (link) => `- Image ![img](${link("raw", "docs/a.png")}), angle [a](<${link("blob", "docs/x%20y.md", "docs/x y.md")}>), comment <!-- [c](docs/x.md) --> end.\n\n  [r]: ${link("blob", "docs/x.md")}\n`;
  const notes = (link) => `# 2.0.0 (2027-03-01)\n\n## Breaking\n\n${RENAMED}\n\n### CHANGELOG.md\n\n${entry(link)}`;
  const set = plan(repo.dir);
  assert.deepEqual(set.problems, []);
  assert.equal(set.notes, notes((kind, file) => `https://github.com/example-org/omega/${kind}/v2.0.0/${file}`));
  writeFiles(repo.dir, { ".github/workflow-policy.json": null });
  const unset = plan(repo.dir);
  assert.equal(unset.notes, notes((kind, file, written = file) => written));
  assert.deepEqual(unset.notesRelativeLinks, ["docs/a.png", "docs/x y.md", "docs/x.md"], "the link in the comment is not one");
});

test("fenced code, ``` or ~~~, is example text: its headings and items are neither read nor named; + and numbered items and a second Unreleased are", (t) => {
  const repo = released(t);
  const changelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "### Breaking",
    "",
    "- `Thing.id` is a string. Before:",
    "",
    "~~~md",
    "* not an entry",
    "- not an entry either",
    "### Breaking",
    "## Unreleased",
    "~~~",
    "",
    "- `Thing.run` rejects an empty input.",
    "",
    "## 2027-01-05",
    "",
    "### Added",
    "",
    "- How a changelog starts:",
    "",
    "  ```md",
    "  ## Unreleased",
    "  ```",
    ""
  ].join("\n");
  writeFiles(repo.dir, { ".changeset/rename.md": RENAME, "CHANGELOG.md": changelog });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, []);
  assert.equal(result.changelogBreakingEntries, 2);
  assert.equal(result.notes, `# 2.0.0 (2027-03-01)\n\n## Breaking\n\n${RENAMED}\n\n### CHANGELOG.md\n\n${changelog.split("\n").slice(6, 14).join("\n")}\n- \`Thing.run\` rejects an empty input.\n`);
  // Outside fenced code the format check still names each form the dry-run does not read.
  writeFiles(repo.dir, { "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- a\n+ plus item\n1. numbered item\n2) numbered paren\n\n## Unreleased\n\n### Breaking\n\n- second\n" });
  assert.deepEqual(plan(repo.dir).problems, [
    "CHANGELOG.md:8: \"+ plus item\" is not a \"- \" item, so it is neither counted nor listed",
    "CHANGELOG.md:9: \"1. numbered item\" is not a \"- \" item, so it is neither counted nor listed",
    "CHANGELOG.md:10: \"2) numbered paren\" is not a \"- \" item, so it is neither counted nor listed",
    "CHANGELOG.md:12: \"## Unreleased\" is a second Unreleased section; only the first one is read"
  ]);
});

test("a fence that never closes fails the dry-run, naming the file and the line it opens on, where it hid every heading and entry after it", (t) => {
  const repo = released(t);
  const never = (at, fence) => `${at}: "${fence}" opens an unterminated fence; subsequent headings and entries may be hidden`;
  const ships = "a Breaking entry would ship in 1.3.0 (minor from 1.2.0), which does not bump the major: CHANGELOG.md Unreleased Breaking:";
  const breaking = ["### Breaking", "", "- `Thing.id` is a string.", "- `Thing.run` rejects an empty input.", ""];
  // A stray fence in the Unreleased intro, before ### Breaking. The closed fence above it still masks its "## Unreleased".
  const intro = ["# Changelog", "", "How a section starts:", "", "~~~md", "## Unreleased", "~~~", "", "## Unreleased", "", "The next release.", "```", "", ...breaking];
  writeFiles(repo.dir, { ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing."), "CHANGELOG.md": intro.join("\n") });
  const result = plan(repo.dir);
  assert.equal(`${result.version} ${result.changelogBreakingEntries}`, "1.3.0 0", "the fence still hides the entries after it");
  assert.deepEqual(result.problems, [never("CHANGELOG.md:12", "```")]);
  const run = runPlan(repo.dir);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(run.stdout.includes(`\nFAIL ${never("CHANGELOG.md:12", "```")}\n`), run.stdout);
  // Before ## Unreleased, and in a package's changelog (indented, with an info string): the line as written, trimmed.
  writeFiles(repo.dir, {
    "CHANGELOG.md": ["# Changelog", "", "````", "", "## Unreleased", "", ...breaking].join("\n"),
    "packages/hub/package.json": { name: "@omega/hub", version: "0.0.1", private: true },
    "packages/hub/CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n\n  ~~~json\n\n### Breaking\n\n- Hub ids are lower case.\n"
  });
  const both = plan(repo.dir);
  assert.equal(`${both.changelogBreakingEntries} ${both.packageChangelogBreakingEntries}`, "0 0");
  assert.deepEqual(both.problems, [never("CHANGELOG.md:3", "````"), never("packages/hub/CHANGELOG.md:5", "~~~json")]);
  // Controls: with the fence closed, or with no fence, the entries are read and count toward the major.
  writeFiles(repo.dir, { "CHANGELOG.md": [...intro.slice(0, 12), "```", ...intro.slice(12)].join("\n"), "packages/hub/CHANGELOG.md": null, "packages/hub/package.json": null });
  const closed = plan(repo.dir);
  assert.equal(closed.changelogBreakingEntries, 2);
  assert.deepEqual(closed.problems, [`${ships} \`Thing.id\` is a string.`, `${ships} \`Thing.run\` rejects an empty input.`]);
  writeFiles(repo.dir, { "CHANGELOG.md": ["# Changelog", "", "## Unreleased", "", ...breaking].join("\n") });
  assert.deepEqual(plan(repo.dir).problems, closed.problems);
  // Anywhere in the file: inside Breaking after the first entry (that entry is still read), and in a dated section.
  writeFiles(repo.dir, { "CHANGELOG.md": ["# Changelog", "", "## Unreleased", "", ...breaking.slice(0, 3), "```", ...breaking.slice(3)].join("\n") });
  const inside = plan(repo.dir);
  assert.equal(inside.changelogBreakingEntries, 1);
  assert.deepEqual(inside.problems, [never("CHANGELOG.md:8", "```"), `${ships} \`Thing.id\` is a string.`]);
  writeFiles(repo.dir, { "CHANGELOG.md": ["# Changelog", "", "## Unreleased", "", ...breaking, "## 2027-01-10", "", "```", "- old", ""].join("\n") });
  assert.deepEqual(plan(repo.dir).problems, [never("CHANGELOG.md:12", "```"), ...closed.problems]);
});

test("a fence closes only on a line of its own character, at least as long, with nothing after it", (t) => {
  const flags = (...lines) => fencedLines(lines).map(Number).join("");
  assert.equal(flags("~~~", "```", "x", "~~~", "y"), "11110", "a backtick line does not close a tilde fence");
  assert.equal(flags("```", "~~~", "x", "```", "y"), "11110", "nor a tilde line a backtick fence");
  assert.equal(flags("````", "```", "x", "````", "y"), "11110", "a shorter line does not close");
  assert.equal(flags("```", "`````", "y"), "110", "a longer one does");
  assert.equal(flags("```", "```js", "x", "```", "y"), "11110", "a line with an info string does not close");
  assert.equal(flags("  ~~~md", "x", "    ~~~  ", "y"), "1110", "indentation and trailing spaces aside");
  assert.equal(flags("a", "```", "x"), "011", "a fence that never closes runs to the end");
  // In a changelog: none of the three lines closes the ~~~~ fence, so no "- " line inside it is an entry.
  const repo = released(t);
  const changelog = ["# Changelog", "", "## Unreleased", "", "### Breaking", "", "- `Thing.id` is a string. Before:", "", "~~~~md", "````", "- not an entry", "~~~", "- not an entry either", "~~~~md", "- nor this", "~~~~", "", "- `Thing.run` rejects an empty input.", ""].join("\n");
  writeFiles(repo.dir, { ".changeset/rename.md": RENAME, "CHANGELOG.md": changelog });
  const result = plan(repo.dir);
  assert.deepEqual(result.problems, []);
  assert.equal(result.changelogBreakingEntries, 2);
  assert.equal(result.notes, `# 2.0.0 (2027-03-01)\n\n## Breaking\n\n${RENAMED}\n\n### CHANGELOG.md\n\n${changelog.split("\n").slice(6, 16).join("\n")}\n- \`Thing.run\` rejects an empty input.\n`);
});
