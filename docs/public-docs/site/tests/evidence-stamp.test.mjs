/**
 * The evidence stamp on the built site (docs spec A4.6 item 10): each "Tested" chip says what the
 * build's docs-evidence.json says about its test, and `--release` refuses chips a passing CI run
 * does not back. The evidence itself is tested in scripts/docs/evidence/evidence.test.mjs.
 */

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build, makeFixture } from "./_fixture.mjs";

const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const TEST = "examples/cookbook/01-hello/index.test.mjs";
const evidence = (pass, extra = {}) => ({
  schema: "omega-docs-evidence/1",
  sha: SHA,
  dirty: false,
  ci: true,
  createdAt: "2026-09-24T00:00:00.000Z",
  runUrl: null,
  runners: { "docs:cookbooks": { entries: 1, passed: pass ? 1 : 0, failed: pass ? 0 : 1 } },
  results: [{ file: TEST, runner: "docs:cookbooks", pass, durationMs: 5, ...(pass ? {} : { reason: "✖ hello | Error: recipe broke" }) }],
  ...extra
});
/** docs-evidence.json in the fixture, passed by path as `--evidence` passes it. */
async function evidenceFile(fixture, data) {
  const file = path.join(fixture.root, "docs-evidence.json");
  await writeFile(file, JSON.stringify(data));
  return file;
}
const chips = async (fixture) => [...(await readFile(path.join(fixture.out, "cookbook/01-hello.html"), "utf8")).matchAll(/<a class="code-chip code-tested"[^>]*>[^<]*<\/a>/g)].map((match) => match[0]);

test("without evidence every Tested chip says it was not run in this build", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  const found = await chips(fixture);
  assert.equal(found.length, 2, "the include and the verified-by block each carry a chip");
  for (const chip of found) {
    assert.match(chip, /data-evidence="not-run"/);
    assert.match(chip, />Not run in this build<\/a>$/);
    assert.match(chip, new RegExp(`title="CI runs ${TEST}; this build carries no test results"`));
  }
});

test("with evidence a chip says passed or failed, with the runner and the commit", async (t) => {
  const passing = await makeFixture(t);
  assert.equal((await build(passing, { evidence: await evidenceFile(passing, evidence(true)) })).ok, true);
  for (const chip of await chips(passing)) {
    assert.match(chip, /data-evidence="passed"[^>]*>Passed in CI · docs:cookbooks · 1a2b3c4<\/a>$/);
  }
  const failing = await makeFixture(t);
  assert.equal((await build(failing, { evidence: await evidenceFile(failing, evidence(false)) })).ok, true, "a dev build shows the failure");
  for (const chip of await chips(failing)) {
    assert.match(chip, /data-evidence="failed"[^>]*title="[^"]*failed in CI \(docs:cookbooks\)[^"]*Error: recipe broke"[^>]*>Failed in CI · docs:cookbooks · 1a2b3c4<\/a>$/);
  }
});

test("--release fails on a chip whose test did not pass, and on a build with no evidence", async (t) => {
  const fixture = await makeFixture(t);
  await assert.rejects(build(fixture, { evidence: await evidenceFile(fixture, evidence(false)), release: true }), new RegExp(`--release: 1 Tested chip problem\\(s\\):\\n  ${TEST}: failed in the stamped run: ✖ hello`));
  await assert.rejects(build(await makeFixture(t), { release: true }), /Tested chip\(s\) and no test results: build a release with --evidence/);
  const local = await makeFixture(t);
  await assert.rejects(build(local, { evidence: await evidenceFile(local, evidence(true, { ci: false })), release: true }), /not recorded in CI/);
  const clean = await makeFixture(t);
  assert.equal((await build(clean, { evidence: await evidenceFile(clean, evidence(true)), release: true })).ok, true, "a passing CI run releases");
  const malformed = await makeFixture(t);
  await assert.rejects(build(malformed, { evidence: await evidenceFile(malformed, { ...evidence(true), results: {} }) }), /evidence file .*results must be an array/, "a malformed --evidence fails every build");
});
