// A security release of an older major line (fix round 2, finding A5): the policy promises the
// previous major 12 months of security fixes, so the record must accept a 1.x patch after 2.0.0 and
// the dry-run must plan one (`--line 1`). Also: the record names commits this history released from.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseLines, validatePolicy } from "./lib/release-history.mjs";
import { planRelease } from "./release-plan.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "release-plan.mjs");
const sha = "c".repeat(40);
const at = (version, date) => ({ version, date, commit: sha });
const failures = (result) => result.problems.join("\n");
const check = (result, name) => result.checks.find((c) => c.check === name);

test("the record accepts the next patch of an older line inside its window, and nothing else out of order", () => {
  assert.deepEqual(validatePolicy(versionPolicy([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2027-02-01")])), []);
  assert.deepEqual(validatePolicy(versionPolicy([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2027-02-01"), at("2.0.1", "2027-02-02"), at("1.0.2", "2027-03-01")])), []);
  const problems = (releases) => validatePolicy(versionPolicy(releases)).join("\n");
  assert.match(problems([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.1.0", "2027-02-01")]), /releases\[2\] \(1\.1\.0\) is not newer than 2\.0\.0; after a newer release only the next patch release of an older major line/);
  assert.match(problems([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.2", "2027-02-01")]), /releases\[2\] \(1\.0\.2\) is not newer than 2\.0\.0/);
  assert.match(problems([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2027-02-01"), at("1.0.1", "2027-02-02")]), /releases\[3\] \(1\.0\.1\) is not newer than 2\.0\.0/);
  assert.match(problems([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2028-01-02")]), /releases\[2\] \(1\.0\.1\) ships on 2028-01-02, after 1\.x's security fixes ended on 2028-01-01/);
  const lines = releaseLines(versionPolicy([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2027-02-01")]), "2027-02-01");
  assert.deepEqual(lines.map((line) => `${line.major} ${line.latest} ${line.status}`), ["1 1.0.1 security fixes", "2 2.0.0 current"]);
});

/** A repository whose releases 1.0.0 and 2.0.0 were both cut at its first commit. */
function twoMajors(t, releases = [{ version: "1.0.0", date: "2026-11-01" }, { version: "2.0.0", date: "2027-01-01" }]) {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy(releases.map((r) => ({ ...r, commit: repo.base }))) });
  commit(repo.dir, "record the releases");
  return repo;
}
const security = (body = "Security: the session token is compared in constant time.") => ({ ".changeset/fix.md": changeset({ "@omega/demo": "patch" }, body) });

test("--line plans the next patch of an older line, and the record then takes it", (t) => {
  const repo = twoMajors(t);
  writeFiles(repo.dir, security());
  const plan = planRelease({ root: repo.dir, line: "1", version: "1.0.1", date: "2027-02-01" });
  assert.deepEqual(plan.problems, []);
  assert.equal(`${plan.kind} ${plan.line} ${plan.last} ${plan.version}`, "line 1 1.0.0 1.0.1");
  assert.equal(check(plan, "built-version").result, "pass");
  assert.equal(check(plan, "security-window").detail, "1.x gets security fixes until 2028-01-01");
  assert.equal(check(plan, "api-since-last-release").result, "pass");
  assert.match(failures(planRelease({ root: repo.dir, version: "1.0.1", date: "2027-02-01" })), /built as 1\.0\.1 \(not a single bump from 2\.0\.0\), but the plan is 2\.0\.1/);
  // Recorded as the maintainers' release step says; the main line's dry-run still plans from 2.0.0.
  writeFiles(repo.dir, { ".changeset/fix.md": null, "release/version-policy.json": versionPolicy([at("1.0.0", "2026-11-01"), at("2.0.0", "2027-01-01"), at("1.0.1", "2027-02-01")].map((r) => ({ ...r, commit: repo.base }))) });
  commit(repo.dir, "record 1.0.1");
  const after = planRelease({ root: repo.dir, date: "2027-02-02" });
  assert.deepEqual(after.problems, []);
  assert.equal(after.last, "2.0.0");
  writeFiles(repo.dir, security());
  assert.equal(planRelease({ root: repo.dir, line: "1", date: "2027-03-01" }).version, "1.0.2");
});

test("--line ships only Security patches, inside the window, of a line that is older and exists", (t) => {
  const repo = twoMajors(t);
  writeFiles(repo.dir, security("Fixed: a typo in an error message."));
  assert.match(failures(planRelease({ root: repo.dir, line: "1", date: "2027-02-01" })), /\.changeset\/fix\.md is "Fixed:"; a 1\.x release ships only "Security:" changesets/);
  writeFiles(repo.dir, { ".changeset/fix.md": changeset({ "@omega/demo": "minor" }, "Security: a new option to turn the check on.") });
  assert.match(failures(planRelease({ root: repo.dir, line: "1", date: "2027-02-01" })), /a 1\.x release ships security fixes only, as a patch; the pending changesets bump minor/);
  writeFiles(repo.dir, security());
  const late = planRelease({ root: repo.dir, line: "1", date: "2028-01-02" });
  assert.match(failures(late), /1\.x's security fixes ended on 2028-01-01; it gets no more releases/);
  assert.equal(check(late, "security-window").result, "fail");
  assert.match(failures(planRelease({ root: repo.dir, line: "2", date: "2027-02-01" })), /--line 2: 2\.0\.0 is the newest release release\/version-policy\.json records, so 2\.x is not an older line: plan a release of the current line without --line, or, on a maintenance branch release\/<N>\.x, read the record from the default branch: --record-from origin\/main \(CI does\)/);
  assert.match(failures(planRelease({ root: repo.dir, line: "x", date: "2027-02-01" })), /--line "x" is not a major version number/);
  const one = twoMajors(t, [{ version: "1.0.0", date: "2026-11-01" }]);
  assert.match(failures(planRelease({ root: one.dir, line: "0", date: "2027-02-01" })), /--line 0: no 0\.x release is recorded/);
});

test("--line on the command line", (t) => {
  const repo = twoMajors(t);
  writeFiles(repo.dir, security());
  const run = spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--line", "1", "--version", "1.0.1", "--date", "2027-02-01"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /release-plan \[line 1\.x\]: last 1\.0\.0 -> 1\.0\.1 \(patch\)/);
  assert.match(run.stdout, /security-window: pass \(1\.x gets security fixes until 2028-01-01\)/);
});

test("a recorded release whose commit is not in this history fails the dry-run", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  git(repo.dir, "checkout", "-q", "-b", "side");
  writeFiles(repo.dir, { "README.md": "a commit no release was cut from\n" });
  const side = commit(repo.dir, "side");
  git(repo.dir, "checkout", "-q", "main");
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: side }]), ".changeset/a.md": changeset({ "@omega/demo": "minor" }, "Added: a.") });
  commit(repo.dir, "record a release from another branch");
  assert.match(failures(planRelease({ root: repo.dir, date: "2027-01-01" })), new RegExp(`the last release 1\\.0\\.0 names commit ${side.slice(0, 12)}, which is not an ancestor of HEAD`));
});

test("--record-from: the default branch's record is used, and this branch's own record must agree with it", (t) => {
  const repo = twoMajors(t);
  const releases = [{ version: "1.0.0", date: "2026-11-01", commit: repo.base }, { version: "2.0.0", date: "2027-01-01", commit: repo.base }];
  git(repo.dir, "checkout", "-q", "-b", "release/1.x", repo.base);
  writeFiles(repo.dir, security());
  commit(repo.dir, "security fix");
  const agreed = planRelease({ root: repo.dir, line: "1", recordFrom: "main", version: "1.0.1", date: "2027-02-01" });
  assert.deepEqual(agreed.problems, []);
  assert.equal(check(agreed, "release-record").detail, "2 release(s) read from main; this branch records 0, all of them there unedited");
  // A release recorded only here, or recorded here with another commit, is a disagreement.
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([releases[0], { version: "1.0.1", date: "2027-02-01", commit: repo.base }]) });
  commit(repo.dir, "record 1.0.1 on the branch");
  const extra = planRelease({ root: repo.dir, line: "1", recordFrom: "main", date: "2027-02-02" });
  assert.equal(check(extra, "release-record").result, "fail");
  assert.equal(check(extra, "release-record").detail, "2 release(s) read from main; this branch records 2, and 1 of them disagree with main (see problems)");
  assert.match(failures(extra), new RegExp(`this branch records 1\\.0\\.1 2027-02-01 ${repo.base}, which main does not; a release is recorded on the default branch`));
  writeFiles(repo.dir, { "release/version-policy.json": versionPolicy([{ ...releases[0], date: "2026-11-02" }]) });
  commit(repo.dir, "edit 1.0.0 on the branch");
  assert.match(failures(planRelease({ root: repo.dir, line: "1", recordFrom: "main", date: "2027-02-02" })), /this branch records 1\.0\.0 2026-11-02 \S+ and main records 1\.0\.0 2026-11-01 \S+; a recorded release is never edited/);
  assert.throws(() => planRelease({ root: repo.dir, line: "1", recordFrom: "no-such-branch", date: "2027-02-02" }), /cannot resolve "no-such-branch" to a commit/);
});
