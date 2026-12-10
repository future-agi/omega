// List-relative fences must not hide the next entry/section, and maintenance notes must retain
// the actual surviving occurrences (including their topics), not rematch their bare bodies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogEntries } from "./lib/changelog.mjs";
import { commitTree } from "./lib/tree.mjs";
import { planRelease } from "./release-plan.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const DATE = "2027-03-01";
const SOURCES = [
  { file: "CHANGELOG.md", heading: "Unreleased", title: "CHANGELOG.md" },
  { file: "packages/studio/CHANGELOG.md", heading: "[Unreleased]", title: "@future-agi/omega-studio (packages/studio/CHANGELOG.md)" }
];
const SECURITY = "validate the session before use.";

function document(source, entries, topic = "Configuration") {
  return [
    "# Changelog", "", `## ${source.heading}`, "", "### Breaking", "", `#### ${topic}`, "",
    ...entries.map((entry) => `- ${entry}`), "", "### Added", "", "- Unrelated addition.", "",
    "## Released", "", "### Breaking", "", "- Already released.", ""
  ].join("\n");
}

function fixture(t, source, text) {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    ...(source.file === "CHANGELOG.md" ? {} : {
      "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true }
    }),
    [source.file]: text
  });
  t.after(repo.cleanup);
  return repo;
}

function maintenance(repo) {
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "2.0.0", date: "2027-01-01", commit: repo.base }
    ]),
    ".changeset/security.md": changeset({ "@omega/demo": "patch" }, `Security: ${SECURITY}`)
  });
}

function assertCounts(result, source, entries) {
  const root = source.file === "CHANGELOG.md";
  assert.deepEqual(result.changelogEntries, root ? entries : []);
  assert.equal(result.changelogBreakingEntries, root ? entries.length : 0);
  assert.equal(result.packageChangelogBreakingEntries, root ? 0 : entries.length);
}

function expectedNotes(source, entries, { version = "1.0.0", topic = "Configuration", security = false } = {}) {
  return [
    `# ${version} (${DATE})`, "", "## Breaking", "", `### ${source.title}`, "", `#### ${topic}`, "",
    ...entries.map((entry) => `- ${entry}`), "",
    ...(security ? ["## Security", "", `- ${SECURITY} (@future-agi/omega-demo)`, ""] : [])
  ].join("\n");
}

for (const fence of ["```", "~~~"]) {
  const shipped = ["Change A.", "", `    ${fence}text`, "    example", `  ${fence}`].join("\n");
  const added = "Change B.";
  for (const source of SOURCES) {
    test(`${source.file}: four-space ${fence} opener pairs with two-space closer before another Breaking entry and Added`, (t) => {
      const entries = [shipped, added];
      const text = document(source, entries);
      assert.deepEqual(changelogEntries(text, { section: source.heading }).entries, entries);
      assert.deepEqual(changelogEntries(text.replace(/\n/g, "\r\n"), { section: source.heading }).entries, entries);
      const repo = fixture(t, source, text);
      for (const result of [planRelease({ root: repo.dir, date: DATE }), planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE })]) {
        assert.deepEqual(result.problems, []);
        assert.equal(result.changesets, 0);
        assert.equal(result.bump, "first");
        assertCounts(result, source, entries);
        assert.equal(result.notes, expectedNotes(source, entries));
      }
      writeFiles(repo.dir, { [source.file]: text.replace(/\n/g, "\r\n") });
      const crlf = planRelease({ root: repo.dir, date: DATE });
      assert.deepEqual(crlf.problems, []);
      assertCounts(crlf, source, entries);
      assert.equal(crlf.notes, expectedNotes(source, entries));
    });

    test(`${source.file}: maintenance does not reprint shipped list-indented ${fence} examples when a real entry is appended`, (t) => {
      const repo = fixture(t, source, document(source, [shipped]));
      maintenance(repo);
      const released = planRelease({ root: repo.dir, line: "1", date: DATE });
      assert.deepEqual(released.problems, []);
      assertCounts(released, source, []);
      assert.ok(!released.notes.includes("Change A."));
      writeFiles(repo.dir, { [source.file]: document(source, [shipped, added]) });
      const head = commit(repo.dir, "append a break after a shipped list-indented example");
      for (const result of [planRelease({ root: repo.dir, line: "1", date: DATE }), planRelease({ root: repo.dir, tree: commitTree(repo.dir, head), line: "1", date: DATE })]) {
        assertCounts(result, source, [added]);
        assert.equal(result.version, "1.0.1");
        assert.equal(result.bump, "patch");
        assert.equal(result.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
        assert.equal(result.problems.length, 1);
        assert.equal(result.notes, expectedNotes(source, [added], { version: "1.0.1", security: true }));
        assert.ok(!result.notes.includes("Change A."));
        assert.ok(!result.notes.includes("Unrelated addition."));
        assert.ok(!result.notes.includes("Already released."));
      }
    });
  }

  test(`list-relative ${fence} fences retain length, kind, closing suffix and example-boundary rules`, () => {
    const longer = `${fence}${fence[0]}`;
    const other = fence[0] === "`" ? "~~~~" : "````";
    const body = [
      "Use the updated configuration.", "", `    ${longer}text`,
      "## Example heading, not a release", "### Example heading, not a label",
      "- Example bullet, not an entry", `  ${fence}`, `  ${other}`, `  ${longer}not-a-close`,
      "#### Example topic, not a group", "- Another example bullet", `  ${longer}`, "",
      "Keep this continuation after the example."
    ].join("\n");
    assert.deepEqual(changelogEntries(document(SOURCES[0], [body, added])).entries, [body, added]);
  });

  test(`list-relative ${fence} fences follow nested list indentation and return to the parent item`, () => {
    const body = [
      "Keep both examples.", "", "  - Nested item.", "", `      ${fence}text`, "      nested example",
      `    ${fence}`, "", "  Back in the parent item.", "", `    ${fence}text`, "    parent example", `  ${fence}`
    ].join("\n");
    assert.deepEqual(changelogEntries(document(SOURCES[0], [body, added])).entries, [body, added]);
  });

  test(`${fence} markers open fences regardless of indentation or list context`, () => {
    const text = document(SOURCES[0], [added]);
    // B5 repair 4 amendment: same inputs, six superseded repair-3 expectations only.
    // EXPECTED shared-predecessor divergence: indentation no longer exempts a fence.
    assert.deepEqual(changelogEntries(`    ${fence}text\n    example\n\n${text}`).entries, []);
    const literal = ["Keep the literal code.", "", `      ${fence}text`, "      example"].join("\n");
    assert.deepEqual(changelogEntries(document(SOURCES[0], [literal, added])).entries, [
      `${literal}\n- ${added}\n\n### Added\n\n- Unrelated addition.\n\n## Released\n\n### Breaking\n\n- Already released.`
    ]);
    const endedList = `- Earlier list.\n\n# Outside that list\n\n    ${fence}text\n    example\n\n`;
    assert.deepEqual(changelogEntries(endedList + text).entries, []);
  });

  test(`historical zero-to-three-space ${fence} fences still ignore example headings and bullets`, () => {
    for (const indent of [0, 1, 2, 3]) {
      const body = [
        "Keep the existing example.", "", `${" ".repeat(indent)}${fence}text`,
        "## Example heading, not a release", "### Example heading, not a label", "- Example bullet",
        fence
      ].join("\n");
      assert.deepEqual(changelogEntries(document(SOURCES[0], [body, added])).entries, [body, added]);
    }
  });
}

for (const source of SOURCES) {
  test(`${source.file}: duplicate-body maintenance notes keep the surviving topic rather than the shipped occurrence`, (t) => {
    const body = "Require explicit scope.";
    const shipped = document(source, [body], "Socket");
    const current = shipped.replace("\n\n### Added", `\n\n#### Memory\n\n- ${body}\n\n### Added`);
    const repo = fixture(t, source, shipped);
    maintenance(repo);
    writeFiles(repo.dir, { [source.file]: current });
    const head = commit(repo.dir, "add an identical body under a different topic");
    for (const result of [planRelease({ root: repo.dir, line: "1", date: DATE }), planRelease({ root: repo.dir, tree: commitTree(repo.dir, head), line: "1", date: DATE })]) {
      assertCounts(result, source, [body]);
      assert.equal(result.version, "1.0.1");
      assert.equal(result.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
      assert.equal(result.problems.length, 1);
      assert.equal(result.notes, expectedNotes(source, [body], { version: "1.0.1", topic: "Memory", security: true }));
      assert.ok(!result.notes.includes("#### Socket"));
      assert.equal(result.notes.split(`- ${body}\n`).length - 1, 1);
    }
  });
}
