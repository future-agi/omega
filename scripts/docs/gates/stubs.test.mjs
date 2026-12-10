import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, found, tree, warned } from "./_fixture.mjs";

const STUB = "docs/public-docs/how-to/pause.md";
const STUB_PAGE = "# Pause for human approval\n<!-- page: type=how-to status=stub -->\n\nPause a workflow until a person approves.\n";

test("stubs: the clean fixture passes", (t) => {
  assertClean(t, "stubs");
});

test("stubs: a stub page warns in development and fails --release (known positive)", (t) => {
  const root = tree(t, { [STUB]: STUB_PAGE });
  const development = check(root, ["--only", "stubs"]);
  assert.equal(development.status, 0, development.stdout);
  assert.deepEqual(found(development, "stubs"), []);
  assert.deepEqual(warned(development, "stubs"), [[STUB, "stub", "stub"]]);
  const release = check(root, ["--only", "stubs", "--release"]);
  assert.equal(release.status, 1);
  assert.deepEqual(found(release, "stubs"), [[STUB, "stub", "stub"]]);
});

test("stubs: a stub's template findings are warnings, never violations (CR5.7)", (t) => {
  const root = tree(t, { [STUB]: STUB_PAGE });
  const result = check(root, ["--only", "page-meta"]);
  assert.equal(result.status, 0, result.stdout);
  assert.ok(warned(result, "page-meta").some(([file, code]) => file === STUB && code === "section-missing"));
});
