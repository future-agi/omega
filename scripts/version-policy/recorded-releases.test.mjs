// Fix round 5, finding W4: a pull request that records a release may delete only the changesets that
// release shipped (its commit holds them unchanged), and records it at a commit of this repository
// that no earlier release names and that builds on the line's previous release. Throwaway
// repositories (test-fixtures.mjs): main ships 1.0.0 from A and 2.0.0 from C, release/1.x (cut at A)
// takes a security fix at D, and main gains a pending changeset for its next minor. Since fix round 6
// each recorded release must also pass the dry-run at its commit (recorded-plans.test.mjs), so the
// fixture is a flow the dry-run accepts: 1.x is an older line when its fix is recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApiChanges } from "./check-api-changes.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const FIRST = changeset({ "@omega/demo": "minor" }, "Added: the demo package.");
const PENDING = changeset({ "@omega/demo": "minor" }, "Added: a thing main has not released yet.");
const SECURITY = changeset({ "@omega/demo": "patch" }, "Security: the token is compared in constant time.");
const MAJOR = changeset({ "@omega/demo": "major" }, "Breaking: createThing reads its label from the options only.\n\nUpgrade: pass the label in the options.");
const at = (version, date, sha) => ({ version, date, commit: sha });

function project(t) {
  const repo = fixtureRepo({ ...demoRepoFiles(), ".changeset/first.md": FIRST });
  t.after(repo.cleanup);
  const A = repo.base;
  const r1 = [at("1.0.0", "2026-11-01", A)];
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy(r1), ".changeset/first.md": null });
  commit(repo.dir, "record 1.0.0");
  writeFiles(repo.dir, { ".changeset/major.md": MAJOR });
  const C = commit(repo.dir, "a break, built as 2.0.0");
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([...r1, at("2.0.0", "2026-11-15", C)]), ".changeset/major.md": null });
  commit(repo.dir, "record 2.0.0");
  writeFiles(repo.dir, { ".changeset/pending.md": PENDING });
  commit(repo.dir, "a change main has not released");
  git(repo.dir, "checkout", "-q", "-b", "release/1.x", A);
  writeFiles(repo.dir, { ".changeset/security.md": SECURITY });
  const D = commit(repo.dir, "the security fix, built as 1.0.1");
  git(repo.dir, "checkout", "-q", "main");
  return { dir: repo.dir, A, C, D };
}

/** The gate on a recording branch off main that writes `files`. */
function recording(sim, name, files) {
  git(sim.dir, "checkout", "-q", "-b", name, "main");
  writeFiles(sim.dir, files);
  commit(sim.dir, name);
  const summary = checkApiChanges({ root: sim.dir, base: "main" });
  git(sim.dir, "checkout", "-q", "main");
  return summary.problems.join("\n");
}

const policyWith = (sim, ...extra) => ({ "release/version-policy.json": versionPolicy([at("1.0.0", "2026-11-01", sim.A), at("2.0.0", "2026-11-15", sim.C), ...extra]) });

test("W4: a recording pull request may not delete a changeset its release did not ship", (t) => {
  const sim = project(t);
  const deletesPending = recording(sim, "record-and-drop", { ...policyWith(sim, at("1.0.1", "2026-12-01", sim.D)), ".changeset/pending.md": null });
  assert.match(deletesPending, /\.changeset\/pending\.md is on the base and this change deletes it, but no release it records shipped it \(1\.0\.1 at [0-9a-f]{12}\): a changeset leaves only with the release whose commit holds it unchanged/);
  assert.equal(recording(sim, "record-only", policyWith(sim, at("1.0.1", "2026-12-01", sim.D))), "", "recording 1.0.1 alone passes");
});

test("W4: the release that shipped a changeset may delete it, and only with the text it shipped", (t) => {
  const sim = project(t);
  git(sim.dir, "checkout", "-q", "-b", "next", "main");
  const B = git(sim.dir, "rev-parse", "HEAD");
  git(sim.dir, "checkout", "-q", "main");
  assert.equal(recording(sim, "record-2.1.0", { ...policyWith(sim, at("2.1.0", "2026-12-01", B)), ".changeset/pending.md": null }), "");
  writeFiles(sim.dir, { ".changeset/pending.md": PENDING.replace("not released yet", "not released yet, reworded after the build") });
  commit(sim.dir, "reword the pending changeset after 2.1.0 was built");
  assert.match(recording(sim, "record-2.1.0-late", { ...policyWith(sim, at("2.1.0", "2026-12-01", B)), ".changeset/pending.md": null }), /pending\.md is on the base and this change deletes it, but no release it records shipped it/);
});

test("W4: an appended release names a commit of its own, which this repository has and which builds on the line", (t) => {
  const sim = project(t);
  assert.match(recording(sim, "same-commit", policyWith(sim, at("1.0.1", "2026-12-01", sim.A))), /releases\[2\] \(1\.0\.1\) names commit [0-9a-f]{12}, which 1\.0\.0 already names; each release is built from a commit of its own/);
  assert.match(recording(sim, "unknown-commit", policyWith(sim, at("1.0.1", "2026-12-01", "c".repeat(40)))), /releases\[2\] \(1\.0\.1\) names commit c{40}, which this repository does not have as a full commit id/);
  git(sim.dir, "checkout", "-q", "--orphan", "elsewhere");
  writeFiles(sim.dir, { "README.md": "history no release was built from\n" });
  const S = commit(sim.dir, "unrelated history");
  git(sim.dir, "checkout", "-q", "-f", "main");
  assert.match(recording(sim, "unrelated", policyWith(sim, at("1.0.1", "2026-12-01", S))), /releases\[2\] \(1\.0\.1\) at [0-9a-f]{12} does not build on 1\.0\.0 \([0-9a-f]{12}\); a release of a line is built from a commit that descends from the line's previous release/);
  assert.match(recording(sim, "unrelated-major", policyWith(sim, at("3.0.0", "2026-12-01", S))), /releases\[2\] \(3\.0\.0\) at [0-9a-f]{12} descends from no recorded release/);
  // Main holds only a minor change, so its plan is 2.1.0: a new major from it is refused...
  const minorOnly = recording(sim, "next-major-early", policyWith(sim, at("3.0.0", "2026-12-01", git(sim.dir, "rev-parse", "main"))));
  assert.match(minorOnly, /releases\[2\] \(3\.0\.0\) at [0-9a-f]{12}: the release dry-run there \(release-plan\.mjs --version 3\.0\.0, with the releases recorded before it\) fails, so the record cannot say it was released: the release would be built as 3\.0\.0 \(major from 2\.0\.0\), but the plan is 2\.1\.0/);
  // ...and once main holds a Breaking changeset, a new major from it builds on 2.0.0.
  writeFiles(sim.dir, { ".changeset/next-major.md": MAJOR });
  const M = commit(sim.dir, "a break, built as 3.0.0");
  assert.equal(recording(sim, "next-major", policyWith(sim, at("3.0.0", "2026-12-01", M))), "", "a new major from main builds on 2.0.0");
});
