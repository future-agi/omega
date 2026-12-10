import assert from "node:assert/strict";
import { test } from "node:test";
import { planRelease } from "./release-plan.mjs";
import { commitTree, workingTree } from "./lib/tree.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const DATE = "2027-03-01";
function released(t) {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]),
    ".changeset/fix.md": changeset({ "@omega/demo": "patch" }, "Fixed: validate the session before use.")
  });
  const head = commit(repo.dir, "record a release and its pending patch");
  return { ...repo, head };
}

for (const conflictingRoot of [false, true]) {
  test(`a supplied commit tree owns historical API reads (${conflictingRoot ? "conflicting" : "omitted"} root)`, (t) => {
    const repo = released(t);
    const options = { tree: commitTree(repo.dir, repo.head), date: DATE };
    const expected = planRelease({ ...options, root: repo.dir });
    assert.deepEqual(expected.problems, []);
    assert.equal(expected.version, "1.0.1");
    assert.equal(expected.checks.find((c) => c.check === "api-since-last-release").result, "pass");
    if (conflictingRoot) {
      const other = fixtureRepo({ ...demoRepoFiles(), "README.md": "A different repository.\n" });
      t.after(other.cleanup);
      options.root = other.dir;
    }
    // A commit plan must not read the checkout even if its release record changes later.
    writeFiles(repo.dir, { "release/version-policy.json": "not JSON" });
    assert.deepEqual(planRelease(options), expected);
  });

  test(`a supplied commit tree owns recordFrom lookup (${conflictingRoot ? "conflicting" : "omitted"} root)`, (t) => {
    const repo = released(t);
    const ref = "fixture-release-record";
    git(repo.dir, "branch", ref, repo.head);
    const options = { tree: commitTree(repo.dir, repo.head), recordFrom: ref, date: DATE };
    const expected = planRelease({ ...options, root: repo.dir });
    assert.deepEqual(expected.problems, []);
    assert.equal(expected.checks.find((c) => c.check === "release-record").result, "pass");
    if (conflictingRoot) {
      const other = fixtureRepo({ ...demoRepoFiles(), "README.md": "A different repository.\n" });
      t.after(other.cleanup);
      options.root = other.dir;
    }
    assert.deepEqual(planRelease(options), expected);
  });
}

test("a supplied working tree owns branch lookup rather than a separate root", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  git(repo.dir, "branch", "-m", "release/1.x");
  const other = fixtureRepo({ ...demoRepoFiles(), "README.md": "A different repository.\n" });
  t.after(other.cleanup);
  const expected = planRelease({ root: repo.dir, date: DATE });
  assert.ok(expected.problems.some((p) => p.includes("release/1.x")));
  assert.deepEqual(planRelease({ root: other.dir, tree: workingTree(repo.dir), date: DATE }), expected);
});
