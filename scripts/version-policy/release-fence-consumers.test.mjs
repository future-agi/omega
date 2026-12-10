import assert from "node:assert/strict";
import { test } from "node:test";
import { planRelease } from "./release-plan.mjs";
import { commitTree } from "./lib/tree.mjs";
import { reportBody } from "./lib/api-report-model.mjs";
import { structuralLines } from "./lib/changelog.mjs";
import { commit, demoRepoFiles, fixtureRepo, writeFiles } from "./test-fixtures.mjs";
import { document, linkMaskCases } from "./fixtures/fence-cases.mjs";

const DATE = "2027-03-01";
for (const row of linkMaskCases) for (const source of [
  { file: "CHANGELOG.md", heading: "Unreleased", title: "CHANGELOG.md", dir: "" },
  { file: "packages/studio/CHANGELOG.md", heading: "[Unreleased]", title: "@future-agi/omega-studio (packages/studio/CHANGELOG.md)", dir: "packages/studio/" }
]) test(`${row.id}: exact ${source.file} links through working/commit trees and LF/CRLF`, (t) => {
  const repo = fixtureRepo({ ...demoRepoFiles(),
    "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true },
    ".github/workflow-policy.json": { publish: { repository: "example-org/omega" } }
  });
  t.after(repo.cleanup);
  const expectedBody = row.body.replace("(./guide.md)", `(https://github.com/example-org/omega/blob/v1.0.0/${source.dir}guide.md)`);
  const expectedNotes = ["# 1.0.0 (2027-03-01)", "", "## Breaking", "", `### ${source.title}`, "", "#### Configuration", "", `- ${expectedBody}`, ""].join("\n");
  for (const crlf of [false, true]) {
    const text = document([row.body], source.heading);
    writeFiles(repo.dir, { [source.file]: crlf ? text.replace(/\n/g, "\r\n") : text });
    const head = commit(repo.dir, `link-mask suffix fixture ${crlf ? "CRLF" : "LF"}`);
    for (const result of [planRelease({ root: repo.dir, date: DATE }), planRelease({ tree: commitTree(repo.dir, head), date: DATE })]) {
      assert.deepEqual(result.problems, []);
      assert.equal(result.notes, expectedNotes);
      assert.equal(result.changelogBreakingEntries, source.dir ? 0 : 1);
      assert.equal(result.packageChangelogBreakingEntries, source.dir ? 1 : 0);
      assert.ok(result.notes.includes("[literal](./example.md)"));
      assert.ok(!result.notes.includes("[guide](./guide.md)"));
    }
  }
});

test("shared scanner exposes complete ranges without treating suffixed markers as closers", () => {
  const lines = ["before", "\t~~~~text", "~~~~suffix", "~~~", "````", "literal", "  ~~~~~ \t", "after", "    ```ts", "code"];
  const ranges = [], unclosed = [];
  assert.deepEqual(structuralLines(lines, (index) => unclosed.push(index), (range) => ranges.push(range)),
    ["before", null, null, null, null, null, null, "after", null, null]);
  assert.deepEqual(ranges, [{ start: 1, end: 6 }, { start: 8, end: null }]);
  assert.deepEqual(unclosed, [8]);
});

test("API report fence selection uses the shared scanner, not a second closer implementation", () => {
  const body = ["export interface A {}", "```not-a-close", "~~~", "export interface B {}"];
  for (const newline of ["\n", "\r\n"]) {
    // A ```ts string inside a preceding tilde example must not select that example as a report.
    const text = ["~~~text", "```ts", "not the report", "~~~", "\t```ts", ...body, "    ```` \t", "outside"].join(newline);
    assert.deepEqual(reportBody(text), body);
  }
  assert.throws(() => reportBody("~~~text\n```ts\nnot the report\n~~~"), /no ```ts fence/);
  // Preserve the existing incomplete-report behavior; changelog diagnostics own EOF reporting.
  assert.deepEqual(reportBody("```ts\nexport interface A {}"), ["export interface A {}"]);
});
