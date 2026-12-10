// UP-03, in git: an API report change without a matching changeset fails; one with a strong enough
// changeset passes. Each test builds a throwaway repository (test-fixtures.mjs) and runs the gate's
// function and, once, its command line, the way CI does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkApiChanges } from "./check-api-changes.mjs";
import { DEMO_LAB_REPORT, DEMO_ROOT_REPORT, apiReport, changeset, commit, demoRepoFiles, demoStability, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-api-changes.mjs");
const removeThingVersion = DEMO_ROOT_REPORT.replace('// @public (undocumented)\nexport const THING_VERSION: "thing/1";\n\n', "");
const addFunction = DEMO_ROOT_REPORT.replace("// (No @packageDocumentation", "// @public\nexport function describeThing(thing: Thing): string;\n\n// (No @packageDocumentation");

function scenario(t, change, files = {}) {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { ...change, ...files });
  commit(repo.dir, "feature");
  return { ...repo, run: () => checkApiChanges({ root: repo.dir, base: "main" }) };
}

const failures = (summary) => summary.problems.join("\n");

test("no API change and no changeset passes", (t) => {
  const summary = scenario(t, { "README.md": "docs only\n" }).run();
  assert.equal(summary.mode, "compare");
  assert.deepEqual(summary.findings, []);
  assert.deepEqual(summary.problems, []);
});

test("bootstrap: a base without api-reports/ is named, and needs no changeset", (t) => {
  const files = demoRepoFiles();
  const withoutReports = Object.fromEntries(Object.entries(files).filter(([file]) => !file.startsWith("api-reports/")));
  const repo = fixtureRepo(withoutReports);
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT, "api-reports/demo/lab.api.md": DEMO_LAB_REPORT });
  commit(repo.dir, "introduce reports");
  const summary = checkApiChanges({ root: repo.dir, base: "main" });
  assert.equal(summary.mode, "bootstrap");
  assert.match(summary.note, /bootstrap: .* has no api-reports\/, so the 2 reports .* are the first baseline/);
  assert.deepEqual(summary.problems, []);
});

test("removing a stable export without a changeset fails and names the item", (t) => {
  const summary = scenario(t, { "api-reports/demo/index.api.md": removeThingVersion }).run();
  assert.match(failures(summary), /@omega\/demo: its API reports changed and no changeset added here names it; add one that bumps major/);
  assert.match(failures(summary), /removed THING_VERSION \(\., stable\)/);
});

test("removing a stable export with only a minor changeset fails; a Breaking major passes", (t) => {
  const minor = scenario(t, { "api-reports/demo/index.api.md": removeThingVersion }, {
    ".changeset/drop-version.md": changeset({ "@omega/demo": "minor" }, "Changed: THING_VERSION is gone.")
  }).run();
  assert.match(failures(minor), /the API changes need major, the added changesets bump only minor/);
  const major = scenario(t, { "api-reports/demo/index.api.md": removeThingVersion }, {
    ".changeset/drop-version.md": changeset({ "@omega/demo": "major" }, "Breaking: THING_VERSION is gone.\n\nUpgrade: read the protocol id from Thing instead.")
  }).run();
  assert.deepEqual(major.problems, []);
  assert.deepEqual(major.packages["@omega/demo"], { needs: "major", offered: "major" });
});

test("an addition needs a minor: a patch changeset is not enough", (t) => {
  const patch = scenario(t, { "api-reports/demo/index.api.md": addFunction }, {
    ".changeset/describe.md": changeset({ "@omega/demo": "patch" }, "Fixed: describeThing.")
  }).run();
  assert.match(failures(patch), /need minor, the added changesets bump only patch/);
  const minor = scenario(t, { "api-reports/demo/index.api.md": addFunction }, {
    ".changeset/describe.md": changeset({ "@omega/demo": "minor" }, "Added: describeThing prints a Thing.")
  }).run();
  assert.deepEqual(minor.problems, []);
});

test("an experimental entry may break with a minor changeset", (t) => {
  const removed = apiReport("@omega/demo", ["// @public\nexport function tryOtherIdea(): number;"]);
  const summary = scenario(t, { "api-reports/demo/lab.api.md": removed }, {
    ".changeset/lab.md": changeset({ "@omega/demo": "minor" }, "Changed: the lab entry replaces tryIdea with tryOtherIdea.")
  }).run();
  assert.deepEqual(summary.problems, []);
  assert.ok(summary.findings.some((f) => f.item === "tryIdea" && f.change === "removed" && f.tier === "experimental" && f.bump === "minor"));
});

test("a changeset that already exists on the base does not count for a later change", (t) => {
  const files = demoRepoFiles();
  files[".changeset/old.md"] = changeset({ "@omega/demo": "major" }, "Breaking: an earlier change.\n\nUpgrade: see the earlier change.");
  const repo = fixtureRepo(files);
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { "api-reports/demo/index.api.md": removeThingVersion });
  commit(repo.dir, "feature");
  const summary = checkApiChanges({ root: repo.dir, base: "main" });
  assert.equal(summary.changesets.length, 0);
  assert.match(failures(summary), /no changeset added here names it/);
});

test("api-compatible lowers one changed stable item to a minor, and an unused one fails", (t) => {
  const optional = DEMO_ROOT_REPORT.replace("export function createThing(options: ThingOptions): Thing;", "export function createThing(options?: ThingOptions): Thing;");
  const waived = scenario(t, { "api-reports/demo/index.api.md": optional }, {
    ".changeset/optional.md": changeset({ "@omega/demo": "minor" }, "Changed: createThing's options are optional.\n\n<!-- api-compatible: @omega/demo#createThing - an optional parameter accepts every call that passed one before -->")
  }).run();
  assert.deepEqual(waived.problems, []);
  assert.equal(waived.findings.find((f) => f.item === "createThing").bump, "minor");
  const unused = scenario(t, { "api-reports/demo/index.api.md": addFunction }, {
    ".changeset/describe.md": changeset({ "@omega/demo": "minor" }, "Added: describeThing.\n\n<!-- api-compatible: @omega/demo#createThing - nothing about createThing changed here at all -->")
  }).run();
  assert.match(failures(unused), /api-compatible @omega\/demo#createThing matches no changed or newly required stable or evolving item/);
});

test("a malformed changeset fails the gate even when the API did not change", (t) => {
  const summary = scenario(t, { ".changeset/bad.md": "---\n\"@omega/demo\": minor\n---\n\nsomething changed\n" }).run();
  assert.match(failures(summary), /first paragraph must start with/);
});

test("a report for an entry point the stability file does not tier fails", (t) => {
  const summary = scenario(t, { "api-reports/demo/stray.api.md": apiReport("@omega/demo", ["// @public\nexport const X: 1;"]) }).run();
  assert.match(failures(summary), /api-reports\/demo\/stray\.api\.md .* is not the report of any entry point/);
});

test("a stable entry's floor makes a change in an experimental entry need a major", (t) => {
  const stability = demoStability({ ".": "stable", "./lab": "experimental" });
  const root = apiReport("@omega/demo", ["import { tryIdea } from '@omega/demo/lab';", "export { tryIdea }"]);
  const repo = fixtureRepo(demoRepoFiles({ stability, rootReport: root }));
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, {
    "api-reports/demo/lab.api.md": apiReport("@omega/demo", ["// @public\nexport function tryIdea(seed: string): number;"]),
    ".changeset/lab.md": changeset({ "@omega/demo": "minor" }, "Changed: tryIdea takes a string seed.")
  });
  commit(repo.dir, "feature");
  const summary = checkApiChanges({ root: repo.dir, base: "main" });
  assert.equal(summary.findings.find((f) => f.item === "tryIdea").tier, "stable");
  assert.match(failures(summary), /need major, the added changesets bump only minor/);
});

test("the command line exits 1 on a failure, 0 on a pass, 2 when a ref does not resolve", (t) => {
  const failing = scenario(t, { "api-reports/demo/index.api.md": removeThingVersion });
  const run = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, "--root", dir, ...args], { encoding: "utf8" });
  const fail = run(failing.dir, "--base", "main");
  assert.equal(fail.status, 1, fail.stdout + fail.stderr);
  assert.match(fail.stdout, /check-api-changes \[compare\] [0-9a-f]{12}\.\.[0-9a-f]{12}: 1 API finding\(s\), 0 added changeset\(s\), 1 problem\(s\)/);
  writeFiles(failing.dir, { ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: THING_VERSION is gone.\n\nUpgrade: read it from Thing.") });
  commit(failing.dir, "add changeset");
  assert.equal(run(failing.dir, "--base", "main").status, 0);
  const missing = run(failing.dir, "--base", "no-such-branch");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /cannot resolve "no-such-branch"/);
});

test("lowering a tier is itself a break, and does not lower what a break in the same change needs", (t) => {
  const lowered = scenario(t, { "release/export-stability.json": demoStability({ ".": "evolving", "./lab": "experimental" }), "api-reports/demo/index.api.md": removeThingVersion }, {
    ".changeset/lower.md": changeset({ "@omega/demo": "minor" }, "Changed: the root entry is evolving now, and THING_VERSION is gone.")
  }).run();
  assert.equal(lowered.findings.find((f) => f.change === "tier-lowered").detail, "stable -> evolving");
  assert.equal(lowered.findings.find((f) => f.item === "THING_VERSION").tier, "stable");
  assert.match(failures(lowered), /need major, the added changesets bump only minor/);
  const raised = scenario(t, { "release/export-stability.json": demoStability({ ".": "stable", "./lab": "evolving" }) }, {
    ".changeset/raise.md": changeset({ "@omega/demo": "minor" }, "Changed: the lab entry is evolving now.")
  }).run();
  assert.deepEqual(raised.problems, []);
  assert.equal(raised.findings[0].change, "tier-raised");
  const unannounced = scenario(t, { "release/export-stability.json": demoStability({ ".": "stable", "./lab": "evolving" }) }).run();
  assert.match(failures(unannounced), /no changeset added here names it; add one that bumps minor/);
});

test("a break of an evolving item needs an Upgrade paragraph; an experimental one does not", (t) => {
  const stability = demoStability({ ".": "evolving", "./lab": "experimental" });
  const repo = (files) => {
    const r = fixtureRepo(demoRepoFiles({ stability }));
    t.after(r.cleanup);
    git(r.dir, "checkout", "-q", "-b", "feature");
    writeFiles(r.dir, { "api-reports/demo/index.api.md": removeThingVersion, ...files });
    commit(r.dir, "feature");
    return checkApiChanges({ root: r.dir, base: "main" });
  };
  const bare = repo({ ".changeset/drop.md": changeset({ "@omega/demo": "minor" }, "Changed: THING_VERSION is gone.") });
  assert.match(failures(bare), /removed THING_VERSION \(\.\) breaks an evolving item; a changeset that names @omega\/demo needs an "Upgrade:" paragraph/);
  const explained = repo({ ".changeset/drop.md": changeset({ "@omega/demo": "minor" }, "Changed: THING_VERSION is gone.\n\nUpgrade: compare with the string thing/1.") });
  assert.deepEqual(explained.problems, []);
  const compatible = repo({
    "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("export function createThing(options: ThingOptions): Thing;", "export function createThing(options?: ThingOptions): Thing;"),
    ".changeset/optional.md": changeset({ "@omega/demo": "minor" }, "Changed: createThing's options are optional.\n\n<!-- api-compatible: @omega/demo#createThing - an optional parameter accepts every call that passed one before -->")
  });
  assert.deepEqual(compatible.problems, [], "a reviewed compatible note spares an evolving change the Upgrade paragraph");
  const lab = scenario(t, { "api-reports/demo/lab.api.md": apiReport("@omega/demo", ["// @public\nexport function tryOther(): number;"]) }, {
    ".changeset/lab.md": changeset({ "@omega/demo": "minor" }, "Changed: the lab entry has tryOther.")
  }).run();
  assert.deepEqual(lab.problems, []);
});

test("lowering an evolving entry to experimental is a minor that says how to upgrade", (t) => {
  const repo = (body) => {
    const r = fixtureRepo(demoRepoFiles({ stability: demoStability({ ".": "stable", "./lab": "evolving" }) }));
    t.after(r.cleanup);
    git(r.dir, "checkout", "-q", "-b", "feature");
    writeFiles(r.dir, { "release/export-stability.json": demoStability({ ".": "stable", "./lab": "experimental" }), ".changeset/lower.md": changeset({ "@omega/demo": "minor" }, body) });
    commit(r.dir, "feature");
    return checkApiChanges({ root: r.dir, base: "main" });
  };
  const bare = repo("Changed: the lab entry is experimental now.");
  assert.equal(bare.findings[0].change, "tier-lowered");
  assert.match(failures(bare), /tier-lowered tier of \.\/lab \(\.\/lab\) breaks an evolving item; a changeset that names @omega\/demo needs an "Upgrade:" paragraph/);
  const explained = repo("Changed: the lab entry is experimental now.\n\nUpgrade: pin @omega/demo to the minor you test with.");
  assert.deepEqual(explained.problems, []);
});

test("an api-compatible note on a name covers that declaration's own text; each member needs its own note", (t) => {
  const members = DEMO_ROOT_REPORT.replace("    readonly label?: string;\n    readonly retries?: number;\n", "    readonly retries?: string;\n    readonly region: string;\n");
  const onName = scenario(t, { "api-reports/demo/index.api.md": members }, {
    ".changeset/options.md": changeset({ "@omega/demo": "minor" }, "Changed: ThingOptions is tidied.\n\n<!-- api-compatible: @omega/demo#ThingOptions - only our own factory ever builds the options object -->")
  }).run();
  assert.deepEqual(onName.findings.map((f) => `${f.change} ${f.item} ${f.bump}`).sort(), ["added-required ThingOptions.region major", "changed ThingOptions.retries major", "removed ThingOptions.label major"]);
  assert.match(failures(onName), /api-compatible @omega\/demo#ThingOptions matches no changed or newly required/);
  assert.match(failures(onName), /need major, the added changesets bump only minor/);
  const header = DEMO_ROOT_REPORT.replace("export interface ThingOptions {", "export interface ThingOptions extends Partial<Record<never, never>> {");
  const onHeader = scenario(t, { "api-reports/demo/index.api.md": header }, {
    ".changeset/options.md": changeset({ "@omega/demo": "minor" }, "Changed: ThingOptions extends an empty record.\n\n<!-- api-compatible: @omega/demo#ThingOptions - an empty record adds no member and accepts every object it did -->")
  }).run();
  assert.deepEqual(onHeader.problems, []);
  assert.equal(onHeader.findings.find((f) => f.item === "ThingOptions").compatible, "an empty record adds no member and accepts every object it did");
  const onMember = scenario(t, { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("    readonly retries?: number;\n", "    readonly retries?: number | string;\n") }, {
    ".changeset/options.md": changeset({ "@omega/demo": "minor" }, "Changed: retries also takes a string.\n\n<!-- api-compatible: @omega/demo#ThingOptions.retries - the type widened, so every object that set a number still compiles -->")
  }).run();
  assert.deepEqual(onMember.problems, []);
});

test("a new required field of an object a stable function takes needs a major; of one it returns, a minor", (t) => {
  const report = (fn) => DEMO_ROOT_REPORT.replace("// @public (undocumented)\nexport const THING_VERSION", `// @public\n${fn}\n\n// @public (undocumented)\nexport const THING_VERSION`);
  const run = (before, after, body, stability = demoStability()) => {
    const repo = fixtureRepo(demoRepoFiles({ stability, rootReport: report(before) }));
    t.after(repo.cleanup);
    git(repo.dir, "checkout", "-q", "-b", "feature");
    writeFiles(repo.dir, { "api-reports/demo/index.api.md": report(after), ".changeset/c.md": changeset({ "@omega/demo": "minor" }, body) });
    commit(repo.dir, "feature");
    return checkApiChanges({ root: repo.dir, base: "main" });
  };
  const takes = "export function connect(options: {\n    readonly url: string;\n}): void;";
  const takesMore = "export function connect(options: {\n    readonly url: string;\n    readonly region: string;\n}): void;";
  const param = run(takes, takesMore, "Changed: connect needs a region.");
  assert.equal(param.findings.find((f) => f.item === "connect.region").change, "added-required");
  assert.match(failures(param), /need major, the added changesets bump only minor\. For example: added-required connect\.region \(\., stable\)/);
  const optional = run(takes, takesMore.replace("readonly region: string", "readonly region?: string"), "Added: connect takes an optional region.");
  assert.deepEqual(optional.problems, []);
  const returns = "export function describe(): {\n    readonly url: string;\n}";
  const returnsMore = "export function describe(): {\n    readonly url: string;\n    readonly region: string;\n}";
  const result = run(returns, returnsMore, "Added: describe reports the region.");
  assert.equal(result.findings.find((f) => f.item === "describe.region").change, "added");
  assert.deepEqual(result.problems, []);
  const evolving = run(takes, takesMore, "Changed: connect needs a region.", demoStability({ ".": "evolving", "./lab": "experimental" }));
  assert.match(failures(evolving), /added-required connect\.region \(\.\) breaks an evolving item; a changeset that names @omega\/demo needs an "Upgrade:" paragraph/);
});

test("A1: an api-compatible note never waives a removal, of a declaration or of a member", (t) => {
  const note = (item) => `Changed: ${item} is gone.\n\nUpgrade: stop using it.\n\n<!-- api-compatible: @omega/demo#${item} - nobody reads this outside our own code -->`;
  const declaration = scenario(t, { "api-reports/demo/index.api.md": removeThingVersion }, { ".changeset/drop.md": changeset({ "@omega/demo": "minor" }, note("THING_VERSION")) }).run();
  assert.deepEqual(declaration.findings.map((f) => `${f.change} ${f.item} ${f.bump} ${f.compatible ?? "-"}`), ["removed THING_VERSION major -"]);
  assert.match(failures(declaration), /api-compatible @omega\/demo#THING_VERSION matches no changed or newly required stable or evolving item in this change \(a removal is never compatible\)/);
  assert.match(failures(declaration), /need major, the added changesets bump only minor/);
  const withoutLegacy = DEMO_ROOT_REPORT.replace("    // @deprecated (undocumented)\n    readonly legacyName?: string;\n", "");
  const member = scenario(t, { "api-reports/demo/index.api.md": withoutLegacy }, { ".changeset/drop.md": changeset({ "@omega/demo": "minor" }, note("Thing.legacyName")) }).run();
  assert.match(failures(member), /api-compatible @omega\/demo#Thing\.legacyName matches no changed or newly required/);
  assert.match(failures(member), /need major, the added changesets bump only minor\. For example: removed Thing\.legacyName/);
});

test("A2: a new abstract member of a stable abstract class needs a major", (t) => {
  const withBase = (members) => DEMO_ROOT_REPORT.replace("// (No @packageDocumentation", `// @public\nexport abstract class Base {\n${members}}\n\n// (No @packageDocumentation`);
  const repo = fixtureRepo(demoRepoFiles({ rootReport: withBase("    abstract run(): void;\n") }));
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { "api-reports/demo/index.api.md": withBase("    abstract run(): void;\n    abstract stop(): void;\n"), ".changeset/stop.md": changeset({ "@omega/demo": "minor" }, "Added: Base.stop.") });
  commit(repo.dir, "feature");
  const summary = checkApiChanges({ root: repo.dir, base: "main" });
  assert.deepEqual(summary.findings.map((f) => `${f.change} ${f.item} ${f.bump}`), ["added-required Base.stop major"]);
  assert.match(failures(summary), /need major, the added changesets bump only minor\. For example: added-required Base\.stop/);
});

test("a base changeset renamed, copied or deleted outside a release fails; a release may delete what it shipped", (t) => {
  const earlier = changeset({ "@omega/demo": "major" }, "Breaking: an earlier change removed Thing.run.\n\nUpgrade: call execute instead.");
  const withEarlier = (extra = {}) => {
    const repo = fixtureRepo({ ...demoRepoFiles(), ".changeset/earlier-change.md": earlier, ...extra });
    t.after(repo.cleanup);
    git(repo.dir, "checkout", "-q", "-b", "feature");
    return repo;
  };
  const changedSignature = { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("createThing(options: ThingOptions)", "createThing(options: number)") };
  const renamed = withEarlier();
  git(renamed.dir, "mv", ".changeset/earlier-change.md", ".changeset/renamed.md");
  writeFiles(renamed.dir, changedSignature);
  commit(renamed.dir, "rename the earlier changeset");
  const rename = checkApiChanges({ root: renamed.dir, base: "main" });
  assert.deepEqual(rename.changesets, []);
  assert.match(failures(rename), /\.changeset\/earlier-change\.md is on the base and this change deletes or renames it/);
  assert.match(failures(rename), /\.changeset\/renamed\.md repeats \.changeset\/earlier-change\.md/);
  assert.match(failures(rename), /no changeset added here names it; add one that bumps major/);
  const copied = withEarlier();
  writeFiles(copied.dir, { ...changedSignature, ".changeset/copy.md": earlier });
  commit(copied.dir, "copy the earlier changeset");
  assert.match(failures(checkApiChanges({ root: copied.dir, base: "main" })), /\.changeset\/copy\.md repeats \.changeset\/earlier-change\.md/);
  const shipped = withEarlier();
  writeFiles(shipped.dir, { ".changeset/earlier-change.md": null, "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: shipped.base }]) });
  commit(shipped.dir, "record 1.0.0 and delete the changesets it shipped");
  assert.deepEqual(checkApiChanges({ root: shipped.dir, base: "main" }).problems, []);
});

test("the release record is only appended to: a change that edits or drops a recorded release fails", (t) => {
  // Restated in round 5 (finding W4): the releases are recorded at real commits, since an appended
  // release must name a commit the repository has; every assertion is the one it was. Restated in
  // round 6 (finding 1): an appended release must pass the dry-run at its commit, so the commit 1.1.0
  // is built from holds the minor changeset a 1.1.0 ships (recorded-plans.test.mjs covers refusals).
  const recorded = (commitId) => versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: commitId }]);
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  const released = repo.base;
  writeFiles(repo.dir, { "release/version-policy.json": recorded(released) });
  commit(repo.dir, "record 1.0.0");
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, { "release/version-policy.json": recorded("b".repeat(40)) });
  commit(repo.dir, "move the release forward");
  assert.match(failures(checkApiChanges({ root: repo.dir, base: "main" })), new RegExp(`release\\/version-policy\\.json: releases\\[0\\] was 1\\.0\\.0 2026-11-01 ${released} and this change makes it 1\\.0\\.0 2026-11-01 b{40}; a recorded release is never edited`));
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([]), ".changeset/added.md": changeset({ "@omega/demo": "minor" }, "Added: a flag.") });
  const built = commit(repo.dir, "drop the release");
  assert.match(failures(checkApiChanges({ root: repo.dir, base: "main" })), /releases\[0\] \(1\.0\.0\) is recorded on the base and gone here/);
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: released }, { version: "1.1.0", date: "2026-12-01", commit: built }]) });
  commit(repo.dir, "append 1.1.0");
  assert.deepEqual(checkApiChanges({ root: repo.dir, base: "main" }).problems, []);
});

// Several changes in one range can each note the same changed item (two changesets that each made
// OmegaRuntimeOptions gain one optional option). Every note that matches the item on its own, under
// the usual rules (same package, entry and item; a changed or newly required stable or evolving
// item), is used; every other note is still reported, and what each finding needs is unchanged.
const notedChangeset = (summary, item, reason, extra = "") => changeset({ "@omega/demo": "minor" }, `Changed: ${summary}\n\n<!-- api-compatible: @omega/demo#${item} - ${reason} -->${extra}`);
const twoOptional = DEMO_ROOT_REPORT.replace("export function createThing(options: ThingOptions): Thing;", "export function createThing(options?: ThingOptions, mode?: \"fast\"): Thing;");
const OPTIONS_REASON = "the options parameter became optional, so every call that passed options still type-checks";
const MODE_REASON = "the new trailing mode parameter is optional, so every existing call still type-checks";
const unusedNote = (file, name) => `${file}: api-compatible ${name} matches no changed or newly required stable or evolving item in this change (a removal is never compatible); remove it`;
const twoCreateThingNotes = () => ({
  ".changeset/a-optional-options.md": notedChangeset("createThing's options are optional.", "createThing", OPTIONS_REASON),
  ".changeset/b-mode.md": notedChangeset("createThing takes an optional mode.", "createThing", MODE_REASON)
});

test("two notes from two changes, each matching the same changed item alone, are both used", (t) => {
  const notes = twoCreateThingNotes();
  for (const file of Object.keys(notes)) {
    const alone = scenario(t, { "api-reports/demo/index.api.md": twoOptional }, { [file]: notes[file] }).run();
    assert.deepEqual(alone.problems, [], `${file} alone`);
    assert.equal(alone.findings.find((f) => f.item === "createThing").bump, "minor");
  }
  const both = scenario(t, { "api-reports/demo/index.api.md": twoOptional }, notes).run();
  assert.deepEqual(both.problems, []);
  assert.deepEqual(both.findings.map((f) => `${f.change} ${f.item} ${f.tier} ${f.bump}`), ["changed createThing stable minor"]);
  assert.deepEqual(both.packages["@omega/demo"], { needs: "minor", offered: "minor" });
});

test("beside two used notes, a note on an unchanged item or on a name no report has is still unused", (t) => {
  const extra = "\n<!-- api-compatible: @omega/demo#Thing - Thing keeps every member it had before -->\n<!-- api-compatible: @omega/demo#ThingFactory - the factory keeps every call it accepted -->";
  const summary = scenario(t, { "api-reports/demo/index.api.md": twoOptional }, {
    ...twoCreateThingNotes(),
    ".changeset/b-mode.md": notedChangeset("createThing takes an optional mode.", "createThing", MODE_REASON, extra)
  }).run();
  assert.deepEqual(summary.problems, [unusedNote(".changeset/b-mode.md", "@omega/demo#Thing"), unusedNote(".changeset/b-mode.md", "@omega/demo#ThingFactory")]);
  assert.equal(summary.findings.find((f) => f.item === "createThing").bump, "minor");
});

test("beside two used notes, an unrelated note and a same-name note on another entry are unused", (t) => {
  const stability = demoStability({ ".": "stable", "./lab": "evolving" });
  const lab = (seed) => apiReport("@omega/demo", ["// @public\nexport function tryIdea(seed: number): number;", `// @public\nexport function createThing(seed${seed}): number;`]);
  const withDescribe = twoOptional.replace("// (No @packageDocumentation", "// @public\nexport function describeThing(thing: Thing): string;\n\n// (No @packageDocumentation");
  const extra = "\n<!-- api-compatible: @omega/demo/lab#createThing - the lab factory keeps every call it accepted -->\n<!-- api-compatible: @omega/demo#describeThing - describeThing is new, so no caller can break -->";
  const run = (labAfter) => {
    const repo = fixtureRepo(demoRepoFiles({ stability, labReport: lab(": number") }));
    t.after(repo.cleanup);
    git(repo.dir, "checkout", "-q", "-b", "feature");
    writeFiles(repo.dir, {
      "api-reports/demo/index.api.md": withDescribe,
      "api-reports/demo/lab.api.md": lab(labAfter),
      ...twoCreateThingNotes(),
      ".changeset/b-mode.md": notedChangeset("createThing takes an optional mode; describeThing prints a Thing.", "createThing", MODE_REASON, extra)
    });
    commit(repo.dir, "feature");
    return checkApiChanges({ root: repo.dir, base: "main" });
  };
  const unchangedLab = run(": number");
  assert.deepEqual(unchangedLab.findings.map((f) => `${f.change} ${f.entry} ${f.item} ${f.bump}`).sort(), ["added . describeThing minor", "changed . createThing minor"]);
  assert.deepEqual(unchangedLab.problems, [unusedNote(".changeset/b-mode.md", "@omega/demo/lab#createThing"), unusedNote(".changeset/b-mode.md", "@omega/demo#describeThing")]);
  // Control: when the lab entry's createThing changes too, its own note is used, for that entry's finding.
  const changedLab = run("?: number");
  assert.deepEqual(changedLab.problems, [unusedNote(".changeset/b-mode.md", "@omega/demo#describeThing")]);
  assert.equal(changedLab.findings.find((f) => f.entry === "./lab" && f.item === "createThing").compatible, "the lab factory keeps every call it accepted");
  assert.equal(changedLab.findings.find((f) => f.entry === "." && f.item === "createThing").compatible, OPTIONS_REASON);
});

test("conflicting reasons in two notes on one changed item: both are used, and the finding keeps the first note's reason", (t) => {
  // The gate does not judge a reason (a reviewer does): every note that names a changed item it can
  // waive is used, and the finding records the reason of the first one, in changeset file-name order.
  const only = (what) => `it gains only the optional ${what}, and nothing else about createThing changed`;
  const run = (first, second) => scenario(t, { "api-reports/demo/index.api.md": twoOptional }, {
    ".changeset/a-first.md": notedChangeset("createThing changed.", "createThing", only(first)),
    ".changeset/b-second.md": notedChangeset("createThing changed.", "createThing", only(second))
  }).run();
  for (const [first, second] of [["options", "mode"], ["mode", "options"]]) {
    const summary = run(first, second);
    assert.deepEqual(summary.problems, []);
    const finding = summary.findings.find((f) => f.item === "createThing");
    assert.equal(finding.bump, "minor");
    assert.equal(finding.compatible, only(first));
  }
});

test("two used notes on one item do not waive a real break of another item, nor a removal they name", (t) => {
  const narrowed = twoOptional.replace("    readonly retries?: number;\n", "    readonly retries?: string;\n");
  const broken = scenario(t, { "api-reports/demo/index.api.md": narrowed }, twoCreateThingNotes()).run();
  assert.deepEqual(broken.findings.map((f) => `${f.change} ${f.item} ${f.bump}`).sort(), ["changed ThingOptions.retries major", "changed createThing minor"]);
  assert.deepEqual(broken.problems, ["@omega/demo: the API changes need major, the added changesets bump only minor. For example: changed ThingOptions.retries (., stable)"]);
  const withoutVersion = twoOptional.replace('// @public (undocumented)\nexport const THING_VERSION: "thing/1";\n\n', "");
  const dropNote = notedChangeset("THING_VERSION is gone.\n\nUpgrade: read the protocol id from Thing instead.", "THING_VERSION", "nobody reads this outside our own code");
  const removed = scenario(t, { "api-reports/demo/index.api.md": withoutVersion }, { ...twoCreateThingNotes(), ".changeset/c-drop.md": dropNote, ".changeset/d-drop-again.md": dropNote.replace("our own code", "our own code at all") }).run();
  assert.deepEqual(removed.findings.map((f) => `${f.change} ${f.item} ${f.bump}`).sort(), ["changed createThing minor", "removed THING_VERSION major"]);
  assert.deepEqual(removed.problems, [
    unusedNote(".changeset/c-drop.md", "@omega/demo#THING_VERSION"),
    unusedNote(".changeset/d-drop-again.md", "@omega/demo#THING_VERSION"),
    "@omega/demo: the API changes need major, the added changesets bump only minor. For example: removed THING_VERSION (., stable)"
  ]);
});
