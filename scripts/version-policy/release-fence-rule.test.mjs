import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogEntries, changelogEntryRecords, changelogFormatProblems } from "./lib/changelog.mjs";
import { planRelease } from "./release-plan.mjs";
import { commitTree } from "./lib/tree.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, versionPolicy, writeFiles } from "./test-fixtures.mjs";
import { document, latest } from "./fixtures/fence-cases.mjs";
const DATE = "2027-03-01";
const sources = [
  { file: "CHANGELOG.md", heading: "Unreleased", title: "CHANGELOG.md" },
  { file: "packages/studio/CHANGELOG.md", heading: "[Unreleased]", title: "@future-agi/omega-studio (packages/studio/CHANGELOG.md)" }
];
const notes = (source, entries, version = "1.0.0", security = false) => [
  `# ${version} (${DATE})`, "", "## Breaking", "", `### ${source.title}`, "", "#### Configuration", "",
  ...entries.map((e) => `- ${e}`), "", ...(security ? ["## Security", "", "- validate the session before use. (@future-agi/omega-demo)", ""] : [])
].join("\n");
function repoFor(t, source, text) {
  const repo = fixtureRepo({ ...demoRepoFiles(), ...(source.file === "CHANGELOG.md" ? {} : {
    "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true }
  }), [source.file]: text });
  t.after(repo.cleanup);
  return repo;
}
function counts(result, source, entries) {
  assert.deepEqual(result.changelogEntries, source.file === "CHANGELOG.md" ? entries : []);
  assert.equal(result.changelogBreakingEntries, source.file === "CHANGELOG.md" ? entries.length : 0);
  assert.equal(result.packageChangelogBreakingEntries, source.file === "CHANGELOG.md" ? 0 : entries.length);
}
for (const row of latest) for (const source of sources) {
  test(`${row.id}: ${source.file} exact planning and maintenance through working and commit trees`, (t) => {
    const entries = [row.body, "Change B."];
    const text = document(entries, source.heading);
    const repo = repoFor(t, source, document([row.body], source.heading));
    writeFiles(repo.dir, { [source.file]: text });
    const head = commit(repo.dir, "append after the mixed-indentation fence");
    for (const result of [planRelease({ root: repo.dir, date: DATE }), planRelease({ tree: commitTree(repo.dir, head), date: DATE })]) {
      assert.deepEqual(result.problems, []);
      counts(result, source, entries);
      assert.equal(result.notes, notes(source, entries));
    }
    assert.deepEqual(changelogEntries(text, { section: source.heading }).entries, entries);
    assert.deepEqual(changelogEntryRecords(text, { headings: [source.heading], label: "Added" }).entries.map((e) => e.body), ["Unrelated addition."]);
    writeFiles(repo.dir, {
      "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }, { version: "2.0.0", date: "2027-01-01", commit: repo.base }]),
      ".changeset/security.md": changeset({ "@omega/demo": "patch" }, "Security: validate the session before use."),
      [source.file]: text.replace(/\n/g, "\r\n")
    });
    const maintenanceHead = commit(repo.dir, "maintenance with CRLF fence fixture");
    for (const result of [planRelease({ root: repo.dir, line: "1", date: DATE }), planRelease({ root: repo.dir, tree: commitTree(repo.dir, maintenanceHead), line: "1", date: DATE })]) {
      counts(result, source, ["Change B."]);
      assert.equal(result.version, "1.0.1");
      assert.equal(result.checks.find((c) => c.check === "breaking-bumps-major").result, "fail");
      assert.equal(result.problems.length, 1);
      assert.equal(result.notes, notes(source, ["Change B."], "1.0.1", true));
    }
  });
}
for (const marker of ["```", "~~~"]) for (const source of sources) {
  test(`${source.file}: unterminated indented ${marker} is a format failure even before Unreleased`, (t) => {
    const text = `# Changelog\n\n* * *\n\n    ${marker}text\n    literal example\n\n${document(["Actual API break."], source.heading)}`;
    assert.deepEqual(changelogEntries(text, { section: source.heading }), { found: false, entries: [] });
    const problem = `${source.file}:5: "${marker}text" opens an unterminated fence; subsequent headings and entries may be hidden`;
    assert.deepEqual(changelogFormatProblems(text, { file: source.file, headings: [source.heading] }), [problem]);
    const repo = repoFor(t, source, text);
    for (const result of [planRelease({ root: repo.dir, date: DATE }), planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE })]) assert.ok(result.problems.includes(problem));
  });
  test(`${source.file}: diagnostics honor ${marker} length, kind and suffix like the reader`, () => {
    const char = marker[0], other = char === "`" ? "~~~" : "```";
    const body = ["Change A.", `\t${marker}${char}text`, "## Unreleased", "### Breaking changes", "* example only",
      marker, other, `${marker}${char}not-a-close`, "### Added", "- example only", `  ${marker}${char} \t`].join("\n");
    const text = document([body, "Change B."], source.heading);
    assert.deepEqual(changelogFormatProblems(text, { headings: [source.heading] }), []);
    // The body API trims terminal whitespace; keep it in the fixture to exercise closure.
    assert.deepEqual(changelogEntries(text, { section: source.heading }).entries, [body.trimEnd(), "Change B."]);
    const unclosed = text.replace(`  ${marker}${char} \t`, "not a closer");
    assert.equal(changelogFormatProblems(unclosed, { headings: [source.heading] }).filter((p) => p.includes("unterminated")).length, 1);
  });
}
