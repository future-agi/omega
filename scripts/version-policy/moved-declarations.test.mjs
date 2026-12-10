// A name that changes form is compared by the declaration it reaches (fix round 2, findings A3, A3r
// and A4): an exported declaration that becomes an alias (`export { createThing_2 as createThing }`)
// or a re-export of another entry point, and back. Each case runs the pull-request gate, and the
// breaking ones the release dry-run too, in throwaway repositories (test-fixtures.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { planRelease } from "./release-plan.mjs";
import { DEMO_LAB_REPORT, DEMO_ROOT_REPORT, apiReport, changeset, commit, demoRepoFiles, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const DECLARED = "// @public\nexport function createThing(options: ThingOptions): Thing;";
const root = (...statements) => DEMO_ROOT_REPORT.replace(DECLARED, statements.join("\n\n"));
const aliased = (signature) => root(`// @public\nfunction createThing_2(${signature}): Thing;`, "export { createThing_2 as createThing }");
const forwarded = root("import { createThing } from '@omega/demo/lab';", "export { createThing }");
const lab = (...statements) => apiReport("@omega/demo", ["// @public\nexport function tryIdea(seed: number): number;", ...statements]);
const labWith = (signature) => lab("import { Thing, ThingOptions } from '@omega/demo';", `// @public\nexport function createThing(${signature}): Thing;`);
const minor = (body = "Changed: createThing moved.") => ({ ".changeset/move.md": changeset({ "@omega/demo": "minor" }, body) });
const patch = { ".changeset/fix.md": changeset({ "@omega/demo": "patch" }, "Fixed: a typo.") };

function gate(t, { base = {}, change }) {
  const repo = fixtureRepo(demoRepoFiles(base));
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, change);
  commit(repo.dir, "feature");
  return checkApiChanges({ root: repo.dir, base: "main" });
}

/** The dry-run of the release after 1.0.0, which was cut at the repository's first commit. */
function dryRun(t, { base = {}, change, version }) {
  const repo = fixtureRepo(demoRepoFiles(base));
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]), ...change });
  commit(repo.dir, "after 1.0.0");
  return planRelease({ root: repo.dir, version, date: "2027-01-10" });
}

const shown = (summary) => summary.findings.map((f) => `${f.change} ${f.item} ${f.entry} ${f.tier} ${f.bump}`).sort();
const failures = (result) => result.problems.join("\n");
const apiCheck = (plan) => plan.checks.find((c) => c.check === "api-since-last-release");

test("A4: a stable declaration that becomes an alias of a changed declaration needs a major, with or without a changeset", (t) => {
  const bare = gate(t, { change: { "api-reports/demo/index.api.md": aliased("options: number") } });
  assert.deepEqual(shown(bare), ["changed createThing . stable major"]);
  assert.match(bare.findings[0].detail, /declared here, now an alias of createThing_2/);
  assert.match(failures(bare), /@omega\/demo: its API reports changed and no changeset added here names it; add one that bumps major/);
  const withMinor = gate(t, { change: { "api-reports/demo/index.api.md": aliased("options: number"), ...minor() } });
  assert.match(failures(withMinor), /need major, the added changesets bump only minor\. For example: changed createThing \(\., stable\)/);
});

test("A4 reversed: an alias that becomes a changed declaration needs a major", (t) => {
  const summary = gate(t, { base: { rootReport: aliased("options: number") }, change: { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT, ...minor() } });
  assert.deepEqual(shown(summary), ["changed createThing . stable major"]);
  assert.match(summary.findings[0].detail, /an alias of createThing_2, now declared here/);
  assert.match(failures(summary), /need major, the added changesets bump only minor/);
});

test("A4 benign: the same declaration behind an alias is no API change and needs no changeset", (t) => {
  const summary = gate(t, { change: { "api-reports/demo/index.api.md": aliased("options: ThingOptions") } });
  assert.deepEqual(summary.findings, []);
  assert.deepEqual(summary.problems, []);
});

test("A3: a stable declaration replaced by a re-export of another entry's different declaration needs a major", (t) => {
  const summary = gate(t, { change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": labWith("options: number"), ...minor("Added: lab exports createThing.") } });
  assert.deepEqual(shown(summary), ["added createThing ./lab stable minor", "changed createThing . stable major"]);
  assert.match(summary.findings.find((f) => f.entry === ".").detail, /declared here, now re-exported from @omega\/demo\/lab/);
  assert.match(failures(summary), /need major, the added changesets bump only minor\. For example: changed createThing \(\., stable\)/);
});

test("A3 reversed: a re-export replaced by a different own declaration needs a major, and the source's removal stays stable", (t) => {
  const summary = gate(t, {
    base: { rootReport: forwarded, labReport: labWith("options: number") },
    change: { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT, "api-reports/demo/lab.api.md": DEMO_LAB_REPORT, ...minor() }
  });
  assert.deepEqual(shown(summary), ["changed createThing . stable major", "removed createThing ./lab stable major"]);
  assert.match(failures(summary), /need major, the added changesets bump only minor/);
});

test("A3 benign: a declaration moved to another entry unchanged and re-exported is no change where it was", (t) => {
  const summary = gate(t, { change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": labWith("options: ThingOptions"), ...minor("Added: lab exports createThing.") } });
  assert.deepEqual(shown(summary), ["added createThing ./lab stable minor"]);
  assert.deepEqual(summary.problems, []);
});

test("a moved declaration that reads the same is changed when a type it names changed on the way", (t) => {
  const own = (label) => `// @public (undocumented)\ninterface Opts {\n    readonly label: ${label};\n}`;
  const before = root("// @public\nexport function createThing(options: Opts): Thing;", own("string"));
  const movedLab = (label) => lab("import { Thing } from '@omega/demo';", "// @public\nexport function createThing(options: Opts): Thing;", own(label));
  const changed = gate(t, { base: { rootReport: before }, change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": movedLab("number"), ...minor("Added: lab exports createThing.") } });
  const finding = changed.findings.find((f) => f.entry === "." && f.item === "createThing");
  assert.equal(`${finding.change} ${finding.tier} ${finding.bump}`, "changed stable major");
  assert.match(finding.detail, /Opts, a type its declaration names, is not the same/);
  const same = gate(t, { base: { rootReport: before }, change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": movedLab("string"), ...minor("Added: lab exports createThing.") } });
  assert.deepEqual(same.findings.filter((f) => f.entry === "."), []);
  assert.deepEqual(same.problems, []);
});

test("a name reached through export * that gets its own different declaration is changed", (t) => {
  const starred = `${DEMO_ROOT_REPORT.replace("// (No @packageDocumentation", "export * from '@omega/demo/lab';\n\n// (No @packageDocumentation")}`;
  const summary = gate(t, {
    base: { rootReport: starred },
    change: { "api-reports/demo/index.api.md": starred.replace("export * from", "// @public\nexport function tryIdea(seed: string): number;\n\nexport * from"), ...minor() }
  });
  assert.deepEqual(shown(summary), ["changed tryIdea . stable major"]);
  assert.match(summary.findings[0].detail, /reached through export \* from @omega\/demo\/lab, now declared here/);
});

test("dry-run: an alias of a changed declaration cannot ship in a patch or a minor, either way round", (t) => {
  const inPatch = dryRun(t, { change: { "api-reports/demo/index.api.md": aliased("options: number"), ...patch }, version: "1.0.1" });
  assert.equal(apiCheck(inPatch).result, "fail");
  assert.match(failures(inPatch), /the API changed since 1\.0\.0 in ways that need a major release; the pending changesets bump patch\. For example: changed @omega\/demo createThing/);
  const reversed = dryRun(t, { base: { rootReport: aliased("options: number") }, change: { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT, ...minor() }, version: "1.1.0" });
  assert.equal(apiCheck(reversed).result, "fail");
  assert.match(failures(reversed), /need a major release; the pending changesets bump minor/);
});

test("dry-run: a declaration swapped for a changed re-export, or back, cannot ship in a minor", (t) => {
  const toForward = dryRun(t, { change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": labWith("options: number"), ...minor() }, version: "1.1.0" });
  assert.match(failures(toForward), /need a major release; the pending changesets bump minor\. For example: changed @omega\/demo createThing/);
  const fromForward = dryRun(t, {
    base: { rootReport: forwarded, labReport: labWith("options: number") },
    change: { "api-reports/demo/index.api.md": DEMO_ROOT_REPORT, "api-reports/demo/lab.api.md": DEMO_LAB_REPORT, ...minor() },
    version: "1.1.0"
  });
  assert.equal(apiCheck(fromForward).result, "fail");
  const breaking = { ".changeset/move.md": changeset({ "@omega/demo": "major" }, "Breaking: createThing takes ThingOptions.\n\nUpgrade: pass an options object.") };
  const asMajor = dryRun(t, { change: { "api-reports/demo/index.api.md": forwarded, "api-reports/demo/lab.api.md": labWith("options: number"), ...breaking }, version: "2.0.0" });
  assert.equal(apiCheck(asMajor).result, "pass");
});
