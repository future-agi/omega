// Fix round 3, finding 1, end to end: a stable declaration that changes form (an interface that
// becomes a type alias or a class, a class that becomes abstract, a namespace merged in) and loses
// members needs a major in the pull-request gate whatever note its changeset carries, and the release
// dry-run holds those removals to the deprecation window. Throwaway repositories (test-fixtures.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { planRelease } from "./release-plan.mjs";
import { DEMO_ROOT_REPORT, changeset, commit, demoRepoFiles, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

// The demo's Thing: id, legacyName (@deprecated) and run (never deprecated).
const THING = "// @public (undocumented)\nexport interface Thing {\n    // (undocumented)\n    readonly id: string;\n    // @deprecated (undocumented)\n    readonly legacyName?: string;\n    run(input: string): Promise<string>;\n}";
const withThing = (...statements) => {
  assert.ok(DEMO_ROOT_REPORT.includes(THING), "the fixture's Thing is the one this test edits");
  return DEMO_ROOT_REPORT.replace(THING, statements.join("\n\n"));
};
const asTypeAlias = (...members) => withThing(`// @public (undocumented)\nexport type Thing = {\n${members.map((m) => `    ${m}`).join("\n")}\n};`);
const asClass = (keyword, ...members) => withThing(`// @public (undocumented)\nexport ${keyword} Thing {\n${members.map((m) => `    ${m}`).join("\n")}\n}`);
const withNamespace = withThing("// @public (undocumented)\nexport interface Thing {\n    readonly id: string;\n}", "// @public (undocumented)\nexport namespace Thing {\n    const kind: \"thing\";\n}");
const ID = "readonly id: string;";
const LEGACY = "readonly legacyName?: string;";
const RUN = "run(input: string): Promise<string>;";
const NOTE = (item) => `\n\n<!-- api-compatible: @omega/demo#${item} - reviewed: every caller only reads id -->`;
const minorWithNotes = (...items) => ({ ".changeset/form.md": changeset({ "@omega/demo": "minor" }, `Changed: Thing changed form.${items.map(NOTE).join("")}`) });
const major = { ".changeset/form.md": changeset({ "@omega/demo": "major" }, "Breaking: Thing changed form.\n\nUpgrade: build a Thing with createThing.") };

function gate(t, change) {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "feature");
  writeFiles(repo.dir, change);
  commit(repo.dir, "feature");
  return checkApiChanges({ root: repo.dir, base: "main" });
}

function dryRun(t, change, version) {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]), ...change });
  commit(repo.dir, "after 1.0.0");
  return planRelease({ root: repo.dir, version, date: "2027-01-10" });
}

const shown = (summary) => summary.findings.map((f) => `${f.change} ${f.item} ${f.bump}${f.compatible ? " waived" : ""}`).sort();
const failures = (result) => result.problems.join("\n");
const check = (plan, name) => plan.checks.find((c) => c.check === name);

test("P1a: interface to type alias with members dropped needs a major, even with a note on every item", (t) => {
  const summary = gate(t, { "api-reports/demo/index.api.md": asTypeAlias(ID), ...minorWithNotes("Thing", "Thing.run", "Thing.legacyName") });
  assert.deepEqual(shown(summary), ["changed Thing minor waived", "removed Thing.legacyName major", "removed Thing.run major"]);
  assert.match(summary.findings.find((f) => f.change === "changed").detail, /^interface -> type$/);
  assert.match(failures(summary), /the API changes need major, the added changesets bump only minor\. For example: removed Thing\.legacyName/);
  // The members' notes match nothing they can waive (a removal is never compatible), so they fail too.
  assert.match(failures(summary), /api-compatible @omega\/demo#Thing\.run matches no changed or newly required stable or evolving item/);
});

test("P1b and P1c: a namespace merged in, or an interface turned class, still removes the members it drops", (t) => {
  assert.deepEqual(shown(gate(t, { "api-reports/demo/index.api.md": withNamespace, ...minorWithNotes("Thing") })), ["added Thing.kind minor", "changed Thing minor waived", "removed Thing.legacyName major", "removed Thing.run major"]);
  assert.deepEqual(shown(gate(t, { "api-reports/demo/index.api.md": asClass("class", ID), ...minorWithNotes("Thing") })), ["changed Thing minor waived", "removed Thing.legacyName major", "removed Thing.run major"]);
  assert.deepEqual(shown(gate(t, { "api-reports/demo/index.api.md": asClass("abstract class", ID, "// @deprecated", LEGACY), ...minorWithNotes("Thing") })), ["changed Thing minor waived", "removed Thing.run major"]);
  // A member that keeps its name but loses its deprecation across the form change is still seen.
  assert.deepEqual(shown(gate(t, { "api-reports/demo/index.api.md": asClass("abstract class", ID, LEGACY, RUN), ...minorWithNotes("Thing") })), ["changed Thing minor waived", "undeprecated Thing.legacyName minor"]);
});

test("a form change that keeps every member is a change of the name only, and a reviewed note can waive it", (t) => {
  const summary = gate(t, { "api-reports/demo/index.api.md": asTypeAlias(ID, "// @deprecated", LEGACY, RUN), ...minorWithNotes("Thing") });
  assert.deepEqual(shown(summary), ["changed Thing minor waived"]);
  assert.deepEqual(summary.problems, []);
});

test("dry-run: the release after a form change holds its removals to the bump and the deprecation window", (t) => {
  const inMinor = dryRun(t, { "api-reports/demo/index.api.md": asTypeAlias(ID), ...minorWithNotes("Thing") }, "1.1.0");
  assert.equal(check(inMinor, "api-since-last-release").result, "fail");
  assert.match(failures(inMinor), /need a major release; the pending changesets bump minor\. For example: removed @omega\/demo Thing\.legacyName; removed @omega\/demo Thing\.run/);
  // In a major: legacyName was @deprecated in 1.0.0, run never was.
  const inMajor = dryRun(t, { "api-reports/demo/index.api.md": asTypeAlias(ID), ...major }, "2.0.0");
  assert.equal(check(inMajor, "api-since-last-release").result, "pass");
  assert.equal(check(inMajor, "deprecation-window").result, "fail");
  assert.equal(check(inMajor, "deprecation-window").detail, "2 stable removals, 1 without a released deprecation");
  assert.match(failures(inMajor), /Thing\.run is stable and removed, but was not @deprecated in 1\.0\.0: deprecate it in a minor release first/);
  assert.doesNotMatch(failures(inMajor), /Thing\.legacyName/);
  // Dropping only the deprecated member through a form change ships in a major.
  const clean = dryRun(t, { "api-reports/demo/index.api.md": asTypeAlias(ID, RUN), ...major }, "2.0.0");
  assert.deepEqual(clean.problems, []);
  assert.equal(check(clean, "deprecation-window").detail, "1 stable removals, 0 without a released deprecation");
});

// A name of several statements (overloads, merged interfaces) is deprecated when every statement
// says so, as TypeScript reads it; the diff and the deprecation window read it the same way, so a
// tag on one overload is neither reported as a deprecation nor accepted as one by the window.
const OVERLOADS = (first, second) => DEMO_ROOT_REPORT.replace("// @public\nexport function createThing(options: ThingOptions): Thing;", `// @public${first ? " @deprecated" : ""}\nexport function createThing(options: ThingOptions): Thing;\n\n// @public${second ? " @deprecated" : ""}\nexport function createThing(label: string): Thing;`);
const MERGED = (first, second) => withThing(`// @public\nexport interface Thing {\n${first ? "    // @deprecated\n" : ""}    readonly id: string;\n}`, `// @public\nexport interface Thing {\n${second ? "    // @deprecated\n" : ""}    readonly id: string;\n    run(input: string): Promise<string>;\n}`);
const added = { ".changeset/deprecate.md": changeset({ "@omega/demo": "minor" }, "Deprecated: createThing and Thing.id.") };

test("a tag on one statement of a merged name is not a deprecation; on every statement it is", (t) => {
  const deprecations = (base, change) => {
    const repo = fixtureRepo(demoRepoFiles({ rootReport: base }));
    t.after(repo.cleanup);
    git(repo.dir, "checkout", "-q", "-b", "feature");
    writeFiles(repo.dir, { "api-reports/demo/index.api.md": change, ...added });
    commit(repo.dir, "feature");
    return checkApiChanges({ root: repo.dir, base: "main" }).findings.filter((f) => f.change === "deprecated").map((f) => f.item);
  };
  assert.deepEqual(deprecations(OVERLOADS(false, false), OVERLOADS(true, false)), []);
  assert.deepEqual(deprecations(OVERLOADS(false, false), OVERLOADS(true, true)), ["createThing"]);
  assert.deepEqual(deprecations(MERGED(false, false), MERGED(true, false)), []);
  assert.deepEqual(deprecations(MERGED(false, false), MERGED(true, true)), ["Thing.id"]);
});

test("dry-run: a merged name removed in a major was deprecated only if every statement was", (t) => {
  const removedInMajor = (released) => {
    const repo = fixtureRepo(demoRepoFiles({ rootReport: released }));
    t.after(repo.cleanup);
    writeFiles(repo.dir, {
      "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]),
      "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("// @public\nexport function createThing(options: ThingOptions): Thing;\n\n", ""),
      ".changeset/drop.md": changeset({ "@omega/demo": "major" }, "Breaking: createThing is gone.\n\nUpgrade: build a Thing yourself.")
    });
    commit(repo.dir, "after 1.0.0");
    return planRelease({ root: repo.dir, version: "2.0.0", date: "2027-01-10" });
  };
  const half = removedInMajor(OVERLOADS(true, false));
  assert.equal(check(half, "deprecation-window").result, "fail");
  assert.match(failures(half), /@omega\/demo \. createThing is stable and removed, but was not @deprecated in 1\.0\.0/);
  assert.deepEqual(removedInMajor(OVERLOADS(true, true)).problems, []);
});
