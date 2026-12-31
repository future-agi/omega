// The publish path's refusals: the guard, the approval read back from GitHub (a mocked API), the
// plan over a synthetic release, the retired-distribution refusal and the npm job environment.
// Run: node --test scripts/ci/publish/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planRelease } from "../../version-policy/release-plan.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, writeFiles } from "../../version-policy/test-fixtures.mjs";
import { jobsOf, parseWorkflow } from "../workflow-policy/load.mjs";
import { buildSteps, REQUIRED, shippedLibraries } from "./build.mjs";
import { MAX_MAJOR, plannedVersionOf, pushRelease, refusals, releasePlanAt, shouldSkipPushRelease } from "./guard.mjs";
import { loadPublishPolicy, REPO_ROOT } from "./lib.mjs";
import { buildPlan, publishOrder, tarManifest } from "./plan.mjs";
import { decide, decideAll, environmentRefusals, publishAll, shownDocument, untilShown, uploadEnvironment, WAIT } from "./publish-npm.mjs";
import { approvalProblems, environmentProblems, verifyApproval } from "./verify-approval.mjs";

const POLICY = loadPublishPolicy();
const WITH_REPO = { ...POLICY, publish: { ...POLICY.publish, repository: "future-agi/omega-public" } };
const SHA = "a".repeat(40);
const GOOD_ENV = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/tags/v1.2.3", GITHUB_SHA: SHA, GITHUB_REPOSITORY: "future-agi/omega-public", REPOSITORY_PRIVATE: "false" };
const tagAt = (commit) => (tag) => (tag === "v1.2.3" ? commit : null);

test("the guard passes only a hand dispatch on the release tag, at its commit, in the canonical public repository", () => {
  const base = { version: "1.2.3", registries: "npm", policy: WITH_REPO, tagCommit: tagAt(SHA) };
  assert.deepEqual(refusals({ ...base, env: GOOD_ENV }), []);
  const cases = [
    [{ env: { ...GOOD_ENV, GITHUB_EVENT_NAME: "pull_request" } }, /not workflow_dispatch or push/],
    [{ env: { ...GOOD_ENV, GITHUB_EVENT_NAME: "push" } }, /push releases run only on refs\/heads\/main/],
    [{ env: { ...GOOD_ENV, GITHUB_REF: "refs/heads/main" } }, /dispatch it on the tag v1\.2\.3/],
    [{ env: GOOD_ENV, tagCommit: tagAt("b".repeat(40)) }, /not the commit being built/],
    [{ env: GOOD_ENV, tagCommit: () => null }, /does not exist/],
    [{ env: { ...GOOD_ENV, GITHUB_REPOSITORY: "someone/fork" } }, /not future-agi\/omega-public/],
    [{ env: { ...GOOD_ENV, REPOSITORY_PRIVATE: "true" } }, /not public/],
    [{ env: GOOD_ENV, version: "latest" }, /not x\.y\.z/],
    [{ env: GOOD_ENV, registries: "everything" }, /registries must be/],
    [{ env: GOOD_ENV, registries: "pypi" }, /registries must be/],
    [{ env: GOOD_ENV, registries: "toString" }, /registries must be/],
    [{ env: GOOD_ENV, registries: "npm-and-pypi" }, /registries must be/],
  ];
  for (const [override, expected] of cases) assert.match(refusals({ ...base, ...override }).join("\n"), expected, JSON.stringify(override));
});

test("the guard passes push to main with the planned version and refuses forks, non-main branches, or existing tags", () => {
  const pushEnv = { ...GOOD_ENV, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  const base = { version: "1.2.4", registries: "npm", policy: WITH_REPO, tagCommit: tagAt(SHA) };
  assert.deepEqual(refusals({ ...base, env: pushEnv }), []);
  assert.match(refusals({ ...base, env: { ...pushEnv, GITHUB_REF: "refs/heads/dev" } }).join("\n"), /push releases run only on refs\/heads\/main/);
  assert.match(refusals({ ...base, version: "1.2.3", env: pushEnv }).join("\n"), /tag v1\.2\.3 already exists/);
  assert.match(refusals({ ...base, env: { ...pushEnv, GITHUB_REPOSITORY: "someone/fork" } }).join("\n"), /not future-agi\/omega-public/);
  assert.match(refusals({ ...base, env: { ...pushEnv, REPOSITORY_PRIVATE: "true" } }).join("\n"), /not public/);
  assert.match(refusals({ ...base, version: "1.2.3", env: pushEnv }).join("\n"), /record that release in release\/version-policy\.json/);
  assert.equal(shouldSkipPushRelease({ headTags: ["v1.0.1"], commitMessage: "feat: x" }).skip, true);
  assert.equal(shouldSkipPushRelease({ headTags: [], commitMessage: "chore: docs [skip release]" }).skip, true);
  assert.equal(shouldSkipPushRelease({ headTags: [], commitMessage: "fix: normal merge" }).skip, false);
});

test("a push release takes the release plan's version, refuses a plan with problems and skips a plan with nothing to release", () => {
  assert.deepEqual(pushRelease({ kind: "first", bump: "first", version: "1.0.0", problems: [], notesRelativeLinks: [] }), { version: "1.0.0", notesLinks: [] });
  assert.deepEqual(pushRelease({ kind: "next", bump: "major", version: "2.0.0", problems: [], notesRelativeLinks: ["docs/a.md"] }), { version: "2.0.0", notesLinks: ["docs/a.md"] });
  assert.match(pushRelease({ kind: "next", bump: "none", version: null, problems: [] }).skip, /nothing to release \(bump none\)/);
  const breaking = pushRelease({ kind: "next", bump: "minor", version: "1.3.0", problems: ["a Breaking entry would ship in 1.3.0 (minor from 1.2.0), which does not bump the major: x"] });
  assert.deepEqual(breaking, { refuse: ["the release plan fails: a Breaking entry would ship in 1.3.0 (minor from 1.2.0), which does not bump the major: x"] });
});

test("the guard run on a push to main publishes the planned version, never the next patch after the tags", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  // Tags that a tag-derived patch would continue from (1.0.2); the plan is the first public release, 1.0.0.
  execFileSync("git", ["tag", "v1.0.1"], { cwd: repo.dir });
  writeFiles(repo.dir, { "notes.txt": "next\n" });
  const head = commit(repo.dir, "a merge to main");
  const outFile = join(repo.dir, "..", `guard-output-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(outFile, { force: true }));
  const env = { PATH: process.env.PATH, HOME: repo.dir, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, GITHUB_REPOSITORY: POLICY.publish.repository, REPOSITORY_PRIVATE: "false", GITHUB_OUTPUT: outFile };
  const guard = () => {
    writeFileSync(outFile, "");
    const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/publish/guard.mjs"), "--version", "", "--registries", ""], { cwd: repo.dir, encoding: "utf8", env });
    return { ...run, outputs: Object.fromEntries(readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((line) => line.split("="))) };
  };
  const first = guard();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.outputs.should_release, "true");
  assert.equal(first.outputs.version, "1.0.0");
  assert.equal(first.outputs.auto_tag, "true");
  // The planned version is already tagged (an earlier push release reserved it, unrecorded): refuse, never re-publish.
  execFileSync("git", ["tag", "v1.0.0", repo.base], { cwd: repo.dir });
  const taken = guard();
  assert.equal(taken.status, 1, taken.stderr);
  assert.match(taken.stderr, /tag v1\.0\.0 already exists/);
  execFileSync("git", ["tag", "-d", "v1.0.0"], { cwd: repo.dir });
  // A release is recorded and nothing is pending: the plan is no release, so the push skips cleanly.
  writeFiles(repo.dir, { "release/version-policy.json": { schemaVersion: 1, semver: { majorZeroException: false }, deprecation: { minimumMinorReleases: 1, removal: "major" }, securityFixes: { previousMajorMonths: 12 }, firstPublicRelease: { version: "1.0.0" }, releases: [{ version: "1.0.0", date: "2026-11-01", commit: repo.base }] } });
  env.GITHUB_SHA = commit(repo.dir, "record 1.0.0");
  const none = guard();
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.outputs.should_release, "false");
  assert.match(none.stdout, /nothing to release/);
  // A Breaking entry pending with only a minor changeset: the plan fails, so the push refuses instead of shipping a patch.
  writeFiles(repo.dir, {
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` throws on an empty label.\n",
    ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing.")
  });
  env.GITHUB_SHA = commit(repo.dir, "a breaking change");
  const breaking = guard();
  assert.equal(breaking.status, 1, breaking.stderr);
  assert.match(breaking.stderr, /refused: the release plan fails: a Breaking entry would ship in 1\.1\.0/);
  assert.equal(breaking.outputs.should_release, undefined);
});

test("publish.yml reserves the release tag before any publish job can run", () => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const jobs = Object.fromEntries(jobsOf(parseWorkflow(text, "publish.yml").workflow.value));
  assert.deepEqual(jobs["reserve-tag"].needs, "guard");
  assert.match(jobs["reserve-tag"].steps.at(-1).run, /gh api -X POST "repos\/\$\{REPOSITORY\}\/git\/refs" -f ref="refs\/tags\/\$\{TAG\}" -f sha="\$\{SOURCE_SHA\}"/);
  for (const entry of Object.values(POLICY.publish.environments)) {
    if (entry.job === "publish-private-staging") continue; // RC staging: dispatch-only, no tag, no guard
    const needs = [jobs[entry.job].needs].flat();
    assert.ok(needs.includes("reserve-tag"), `${entry.job} needs reserve-tag (needs: ${needs.join(", ")})`);
  }
  const release = jobs["publish-github-release"].steps.map((step) => step.run ?? "").join("\n");
  assert.doesNotMatch(release, /--target/, "the GitHub Release never creates the tag itself");
  const ghcrJobs = ["publish-ghcr", "publish-ghcr-build-amd64", "publish-ghcr-build-arm64", "publish-ghcr-manifest"];
  const ghcr = ghcrJobs.flatMap((job) => jobs[job].steps.map((step) => step.run ?? "")).join("\n");
  assert.match(ghcr, /imagetools inspect "\$REGISTRY\/\$name:\$VERSION"/);
  const preflight = jobs["publish-ghcr"].steps.map((step) => step.run ?? "").join("\n");
  const builds = ghcrJobs.slice(1).flatMap((job) => jobs[job].steps.map((step) => step.run ?? "")).join("\n");
  assert.ok(preflight.indexOf("imagetools inspect") >= 0 && builds.indexOf("docker buildx build") >= 0, "GHCR checks every image before pushing any");
  const pypi = jobs["publish-pypi-client"].steps.map((step) => step.run ?? "").join("\n");
  assert.ok(pypi.indexOf("pypi.org/pypi/omega-client/") < pypi.indexOf("twine upload"), "PyPI refuses an existing version before uploading");
});

test("the configured public repository passes the guard; an unset policy or another repository refuses", () => {
  assert.equal(POLICY.publish.repository, "future-agi/omega");
  const base = { version: "1.2.3", registries: "npm", policy: POLICY, tagCommit: tagAt(SHA) };
  const env = { ...GOOD_ENV, GITHUB_REPOSITORY: POLICY.publish.repository };
  assert.deepEqual(refusals({ ...base, env }), []);
  assert.match(refusals({ ...base, env: GOOD_ENV }).join(), /not future-agi\/omega/);
  const unset = { ...POLICY, publish: { ...POLICY.publish, repository: null } };
  assert.match(refusals({ ...base, env, policy: unset }).join(), /names no canonical public repository/);
});

// Lead ruling 274: until publish.repository is set, the notes keep relative links, and a release whose
// notes hold one does not publish. The notes are the release dry-run's (release-plan.mjs), planned at
// the checkout; fixture repositories stand in for it, and nothing is fetched or published.
test("the guard refuses a release whose notes keep a relative link, naming how many and the first three", () => {
  const base = { version: "1.2.3", registries: "npm", env: GOOD_ENV, policy: WITH_REPO, tagCommit: tagAt(SHA) };
  assert.deepEqual(refusals({ ...base, notesLinks: [] }), []);
  assert.deepEqual(refusals({ ...base, notesLinks: ["docs/a.md#x", "docs/b/", "../c.md", "docs/d.png"] }), [
    "the release notes hold 4 relative links (docs/a.md#x, docs/b/, ../c.md and 1 more), which resolve only inside this repository; the release dry-run points them at the tag v1.2.3 once publish.repository is set, and its notes-links warning names any it cannot (scripts/version-policy/release-plan.mjs)"
  ]);
  assert.match(refusals({ ...base, notesLinks: ["docs/a.md"] }).join(), /^the release notes hold 1 relative link \(docs\/a\.md\), which/);
});

test("the guard plans the release notes at the checkout: their relative links refuse the run until publish.repository is set", (t) => {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    "docs/upgrading.md": "# Upgrading\n",
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` throws on an empty label: [Upgrading](docs/upgrading.md#empty-labels), [the spec](https://example.com/spec).\n"
  });
  t.after(repo.cleanup);
  const env = { ...GOOD_ENV, GITHUB_REF: "refs/tags/v1.0.0" };
  const decide = () => refusals({ version: "1.0.0", registries: "npm", env, policy: WITH_REPO, tagCommit: (tag) => (tag === "v1.0.0" ? SHA : null), notesLinks: planRelease({ root: repo.dir, version: "1.0.0" }).notesRelativeLinks });
  // The guard as publish.yml runs it, in the checkout: run variables are stand-ins, the policy is this repository's.
  const guard = () => spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/publish/guard.mjs"), "--version", "1.0.0", "--registries", "npm"], { cwd: repo.dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo.dir, ...env } });
  const notesRefusals = (run) => run.stderr.split("\n").filter((line) => line.startsWith("publish guard: refused: the release notes "));
  const link = "the release notes hold 1 relative link (docs/upgrading.md#empty-labels), which resolve only inside this repository; the release dry-run points them at the tag v1.0.0 once publish.repository is set, and its notes-links warning names any it cannot (scripts/version-policy/release-plan.mjs)";
  assert.deepEqual(decide(), [link]);
  const unset = guard();
  assert.equal(unset.status, 1, unset.stderr);
  assert.deepEqual(notesRefusals(unset), [`publish guard: refused: ${link}`]);
  // Control: with a stand-in public repository the notes' links are absolute, and the guard passes.
  writeFiles(repo.dir, { ".github/workflow-policy.json": { schemaVersion: 1, publish: { workflow: "publish.yml", repository: "example-org/omega", tagPattern: "v*" } } });
  assert.deepEqual(decide(), []);
  const set = guard();
  assert.deepEqual(notesRefusals(set), []);
  assert.match(set.stderr, /not future-agi\/omega/, "this repository's policy still refuses the stand-in repository");
  // Control: notes with no relative link pass with publish.repository unset.
  writeFiles(repo.dir, { ".github/workflow-policy.json": null, "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` throws on an empty label: [the spec](https://example.com/spec).\n" });
  assert.deepEqual(decide(), []);
  assert.deepEqual(notesRefusals(guard()), []);
  // Notes that cannot be planned refuse the run as unreadable.
  writeFiles(repo.dir, { "release/version-policy.json": null });
  const unplanned = guard();
  assert.equal(unplanned.status, 2, unplanned.stderr);
  assert.match(unplanned.stderr, /^publish guard: the release notes cannot be planned: release\/version-policy\.json: missing/m);
});

// A hand dispatch publishes only the version the release dry-run plans from the recorded releases and
// the pending changesets. A fixture repository with no release recorded plans 1.0.0: a tag that says
// 1.0.1 refuses, and a pre-release stages the planned version.
test("a dispatch refuses a version the release dry-run does not plan", (t) => {
  const repo = fixtureRepo({ ...demoRepoFiles(), ".github/workflow-policy.json": { schemaVersion: 1, publish: { workflow: "publish.yml", repository: "example-org/omega", tagPattern: "v*" } } });
  t.after(repo.cleanup);
  assert.equal(plannedVersionOf("1.2.3-rc.4"), "1.2.3");
  assert.equal(plannedVersionOf("1.2.3"), "1.2.3");
  const decide = (version) => {
    const env = { ...GOOD_ENV, GITHUB_REF: `refs/tags/v${version}` };
    return refusals({ version, registries: "npm", env, policy: WITH_REPO, tagCommit: (tag) => (tag === `v${version}` ? SHA : null), ...releasePlanAt(repo.dir, version) });
  };
  assert.deepEqual(decide("1.0.0"), [], "the planned version publishes");
  assert.deepEqual(decide("1.0.0-rc.1"), [], "a pre-release of the planned version stages");
  assert.deepEqual(decide("1.0.1"), ["the release dry-run at this checkout refuses v1.0.1: the release would be built as 1.0.1, but the plan is 1.0.0"]);
  assert.match(decide("1.0.1-rc.1").join("\n"), /refuses v1\.0\.1-rc\.1: the release would be built as 1\.0\.1, but the plan is 1\.0\.0/);
  // The guard as publish.yml runs it on a dispatch, in the checkout of the tag.
  const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/publish/guard.mjs"), "--version", "1.0.1", "--registries", "npm"], { cwd: repo.dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: repo.dir, ...GOOD_ENV, GITHUB_REF: "refs/tags/v1.0.1" } });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /^publish guard: refused: the release dry-run at this checkout refuses v1\.0\.1: the release would be built as 1\.0\.1, but the plan is 1\.0\.0$/m);
});

// Omega stays on 1.x: a new major refuses on a dispatch and on a push release alike.
test("the guard refuses any release whose major is above MAX_MAJOR, on a dispatch or a push", (t) => {
  assert.equal(MAX_MAJOR, 1);
  const major = /^version 2\.0\.0(?:-rc\.1)? is a new major, and Omega stays on 1\.x: no 2\.x release publishes/;
  const dispatch = (version) => refusals({ version, registries: "npm", env: { ...GOOD_ENV, GITHUB_REF: `refs/tags/v${version}` }, policy: WITH_REPO, tagCommit: (tag) => (tag === `v${version}` ? SHA : null) });
  assert.deepEqual(dispatch("1.9.9"), []);
  assert.match(dispatch("2.0.0").join("\n"), major);
  assert.match(dispatch("2.0.0-rc.1").join("\n"), major);
  const pushEnv = { ...GOOD_ENV, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  assert.match(refusals({ version: "2.0.0", registries: "npm", env: pushEnv, policy: WITH_REPO, tagCommit: () => null }).join("\n"), major);
  // The guard as publish.yml runs it on a push to main whose plan is a major: it refuses and sets no outputs.
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  writeFiles(repo.dir, { "release/version-policy.json": { schemaVersion: 1, semver: { majorZeroException: false }, deprecation: { minimumMinorReleases: 1, removal: "major" }, securityFixes: { previousMajorMonths: 12 }, firstPublicRelease: { version: "1.0.0" }, releases: [{ version: "1.0.0", date: "2026-11-01", commit: repo.base }] } });
  writeFiles(repo.dir, { ".changeset/break.md": changeset({ "@omega/demo": "major" }, "Breaking: `createThing` throws on an empty label.\n\nUpgrade: pass a label.") });
  const head = commit(repo.dir, "a major change");
  const plan = planRelease({ root: repo.dir });
  assert.equal(plan.version, "2.0.0", plan.problems.join("\n"));
  const outFile = join(repo.dir, "..", `guard-major-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(outFile, { force: true }));
  writeFileSync(outFile, "");
  const env = { PATH: process.env.PATH, HOME: repo.dir, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, GITHUB_REPOSITORY: POLICY.publish.repository, REPOSITORY_PRIVATE: "false", GITHUB_OUTPUT: outFile };
  const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/publish/guard.mjs"), "--version", "", "--registries", ""], { cwd: repo.dir, encoding: "utf8", env });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /^publish guard: refused: version 2\.0\.0 is a new major, and Omega stays on 1\.x/m);
  assert.equal(readFileSync(outFile, "utf8"), "", "a refused push release writes no outputs");
});

const protectedEnv = (overrides = {}) => ({
  name: "npm-publish",
  can_admins_bypass: false,
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  protection_rules: [{ type: "required_reviewers", prevent_self_review: false, reviewers: [{ type: "User", reviewer: { login: POLICY.publish.approvers[0] } }] }],
  ...overrides,
});
const tagOnly = { total_count: 1, branch_policies: [{ name: "v*", type: "tag" }] };
const approvedBy = (login, state = "approved", name = "npm-publish") => [{ state, user: { login }, environments: [{ name }], comment: "" }];
const OWNER = POLICY.publish.approvers[0];

test("an environment passes only with an approver as required reviewer, no admin bypass and tag-only deployments", () => {
  const opts = { approvers: POLICY.publish.approvers, tagPattern: "v*" };
  assert.deepEqual(environmentProblems(protectedEnv(), tagOnly, opts), []);
  assert.deepEqual(environmentProblems(protectedEnv({ protection_rules: [] }), tagOnly, opts), [], "a hands-free environment (no reviewers) is a valid configuration");
  assert.match(environmentProblems(protectedEnv({ protection_rules: [] }), tagOnly, { ...opts, requireReviewers: true }).join(), /no required reviewers/);
  assert.match(environmentProblems(protectedEnv({ protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "someone-else" } }] }] }), tagOnly, opts).join(), /none of its required reviewers/);
  assert.match(environmentProblems(protectedEnv({ protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "Team", reviewer: { slug: OWNER } }] }] }), tagOnly, opts).join(), /none of its required reviewers/, "a team is not resolved to people");
  assert.match(environmentProblems(protectedEnv({ can_admins_bypass: true }), tagOnly, opts).join(), /bypass/);
  assert.match(environmentProblems(protectedEnv({ deployment_branch_policy: null }), tagOnly, opts).join(), /selected tags only/);
  assert.match(environmentProblems(protectedEnv({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }), tagOnly, opts).join(), /selected tags only/);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [{ name: "main", type: "branch" }] }, opts).join(), /branch:main is not exactly tag:v\*/);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [] }, opts).join(), /no deployment tag policy/);
  const optsWithBranch = { ...opts, releaseBranch: "main" };
  assert.deepEqual(environmentProblems(protectedEnv(), { branch_policies: [{ name: "v*", type: "tag" }, { name: "main", type: "branch" }] }, optsWithBranch), []);
  assert.deepEqual(environmentProblems(protectedEnv(), { branch_policies: [{ name: "main", type: "branch" }] }, optsWithBranch), []);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [{ name: "dev", type: "branch" }] }, optsWithBranch).join(), /not tag:v\* or branch:main/);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [{ name: "*", type: "branch" }] }, optsWithBranch).join(), /not tag:v\* or branch:main/);
});

test("an approval counts only from a policy approver, for this environment, with no rejection", () => {
  const approvers = POLICY.publish.approvers;
  assert.deepEqual(approvalProblems(approvedBy(OWNER), "npm-publish", approvers), []);
  assert.match(approvalProblems(approvedBy("someone-else"), "npm-publish", approvers).join(), /not a policy approver/);
  assert.match(approvalProblems(approvedBy(OWNER, "approved", "pypi-publish"), "npm-publish", approvers).join(), /nobody approved npm-publish/);
  assert.match(approvalProblems([...approvedBy(OWNER), ...approvedBy("x", "rejected")], "npm-publish", approvers).join(), /rejected/);
  assert.match(approvalProblems([], "npm-publish", approvers).join(), /nobody approved/);
  assert.match(approvalProblems({ message: "Not Found" }, "npm-publish", approvers).join(), /no approval list/);
});

/** A fake GitHub API: path -> [status, body]. Records each request's authorization header. */
function fakeGitHub(routes) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push({ path, authorization: init.headers.authorization });
    const [status, body] = routes[path] ?? [404, { message: "Not Found" }];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetchImpl, seen };
}

const RUN_ENV = { GH_TOKEN: "job-token", GITHUB_REPOSITORY: "future-agi/omega-public", GITHUB_RUN_ID: "77", GITHUB_API_URL: "https://api.github.test" };
const ROUTES = {
  "/repos/future-agi/omega-public/environments/npm-publish": [200, protectedEnv()],
  "/repos/future-agi/omega-public/environments/npm-publish/deployment-branch-policies": [200, tagOnly],
  "/repos/future-agi/omega-public/actions/runs/77/approvals": [200, approvedBy(OWNER)],
};

test("verify-approval reads the environment, its tag policy and the run's approvals with the job token", async () => {
  const { fetchImpl, seen } = fakeGitHub(ROUTES);
  const result = await verifyApproval({ environmentName: "npm-publish", env: RUN_ENV, policy: POLICY, fetchImpl });
  assert.deepEqual(result, { ok: true, problems: [] });
  assert.deepEqual(seen.map((item) => item.path), Object.keys(ROUTES));
  assert.ok(seen.every((item) => item.authorization === "Bearer job-token"));
});

test("verify-approval refuses on a missing token, an API error, an unknown environment or a missing approval", async () => {
  const run = (env, routes, environmentName = "npm-publish") => verifyApproval({ environmentName, env, policy: POLICY, fetchImpl: fakeGitHub(routes).fetchImpl });
  assert.match((await run({ ...RUN_ENV, GH_TOKEN: "" }, ROUTES)).problems.join(), /GH_TOKEN is not set/);
  assert.match((await run(RUN_ENV, { ...ROUTES, "/repos/future-agi/omega-public/actions/runs/77/approvals": [403, {}] })).problems.join(), /answered 403/);
  assert.match((await run(RUN_ENV, { ...ROUTES, "/repos/future-agi/omega-public/actions/runs/77/approvals": [200, []] })).problems.join(), /nobody approved/);
  assert.match((await run(RUN_ENV, ROUTES, "staging")).problems.join(), /not a publish environment/);
});

test("one environment model serves both triggers: reviewers mean an approver's approval, none means push or an approver's own dispatch", async () => {
  const run = (env, routes) => verifyApproval({ environmentName: "npm-publish", env, policy: POLICY, fetchImpl: fakeGitHub(routes).fetchImpl });
  const handsFree = { ...ROUTES, "/repos/future-agi/omega-public/environments/npm-publish": [200, protectedEnv({ protection_rules: [] })] };
  // Hands-free environment, hand dispatch: the run's triggering actor must be a policy approver.
  const byOwner = { ...handsFree, "/repos/future-agi/omega-public/actions/runs/77": [200, { id: 77, triggering_actor: { login: OWNER } }] };
  assert.deepEqual(await run(RUN_ENV, byOwner), { ok: true, problems: [] });
  const byOther = { ...handsFree, "/repos/future-agi/omega-public/actions/runs/77": [200, { id: 77, triggering_actor: { login: "someone-else" } }] };
  const other = await run(RUN_ENV, byOther);
  assert.equal(other.ok, false);
  assert.match(other.problems.join(), /no required reviewers, and this dispatch was started by someone-else, who is not a policy approver/);
  assert.match((await run(RUN_ENV, handsFree)).problems.join(), /answered 404/, "an unreadable run refuses");
  // Environment with reviewers, push to main: the run waited for the click, and the approval is read back.
  const pushEnv = { ...RUN_ENV, GITHUB_REPOSITORY: POLICY.publish.repository, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  const repo = POLICY.publish.repository;
  const withReviewers = (approvals) => ({
    [`/repos/${repo}/environments/npm-publish`]: [200, protectedEnv()],
    [`/repos/${repo}/environments/npm-publish/deployment-branch-policies`]: [200, { branch_policies: [{ name: "v*", type: "tag" }, { name: "main", type: "branch" }] }],
    [`/repos/${repo}/actions/runs/77/approvals`]: [200, approvals],
  });
  assert.deepEqual(await run(pushEnv, withReviewers(approvedBy(OWNER))), { ok: true, problems: [] });
  assert.match((await run(pushEnv, withReviewers([]))).problems.join(), /nobody approved npm-publish/);
  // The same main + v* environment serves a dispatch on a tag.
  assert.deepEqual(await run({ ...RUN_ENV, GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/tags/v1.2.3" }, withReviewers(approvedBy(OWNER))), { ok: true, problems: [] });
});

test("verify-approval allows hands-free push to canonical main with custom main/v* policy and refuses forks, non-main refs, or open branch policies", async () => {
  const pushEnv = {
    GH_TOKEN: "job-token",
    GITHUB_REPOSITORY: POLICY.publish.repository,
    GITHUB_RUN_ID: "88",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_API_URL: "https://api.github.test",
  };
  const noReviewersEnv = protectedEnv({ protection_rules: [] });
  const mainPolicy = { total_count: 2, branch_policies: [{ name: "v*", type: "tag" }, { name: "main", type: "branch" }] };
  const routes = {
    [`/repos/${POLICY.publish.repository}/environments/npm-publish`]: [200, noReviewersEnv],
    [`/repos/${POLICY.publish.repository}/environments/npm-publish/deployment-branch-policies`]: [200, mainPolicy],
  };
  const ok = await verifyApproval({ environmentName: "npm-publish", env: pushEnv, policy: POLICY, fetchImpl: fakeGitHub(routes).fetchImpl });
  assert.deepEqual(ok, { ok: true, problems: [] });

  const badRef = await verifyApproval({ environmentName: "npm-publish", env: { ...pushEnv, GITHUB_REF: "refs/heads/dev" }, policy: POLICY, fetchImpl: fakeGitHub(routes).fetchImpl });
  assert.equal(badRef.ok, false);
  assert.match(badRef.problems.join(), /refs\/heads\/main/);

  const badRepo = await verifyApproval({ environmentName: "npm-publish", env: { ...pushEnv, GITHUB_REPOSITORY: "someone/fork" }, policy: POLICY, fetchImpl: fakeGitHub(routes).fetchImpl });
  assert.equal(badRepo.ok, false);
  assert.match(badRepo.problems.join(), /not canonical/);

  const openPolicy = await verifyApproval({
    environmentName: "npm-publish",
    env: pushEnv,
    policy: POLICY,
    fetchImpl: fakeGitHub({
      ...routes,
      [`/repos/${POLICY.publish.repository}/environments/npm-publish/deployment-branch-policies`]: [200, { branch_policies: [{ name: "dev", type: "branch" }] }],
    }).fetchImpl,
  });
  assert.equal(openPolicy.ok, false);
  assert.match(openPolicy.problems.join(), /not tag:v\* or branch:main/);
});

test("verify-approval run as the workflow runs it, with no token, refuses with exit 1", () => {
  const env = { PATH: process.env.PATH, GITHUB_REPOSITORY: "future-agi/omega-public", GITHUB_RUN_ID: "1" };
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/publish/verify-approval.mjs"), "--environment", "npm-publish"], { encoding: "utf8", env });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /refused: GH_TOKEN is not set/);
});

const DIST = { names: { npm: "@futureagi/omega" }, thirdPartyHeld: { npm: ["@omega/*"], pypi: ["omega-agents"] } };

/** A synthetic release directory: npm/MANIFEST.json, one tarball per package, and pypi/ files. */
function release(dir, { packages, manifest = {}, pypi = [] }) {
  const npmDir = join(dir, "npm");
  mkdirSync(npmDir, { recursive: true });
  const entries = packages.map((item) => {
    const stage = mkdtempSync(join(tmpdir(), "omega-plan-stage-"));
    mkdirSync(join(stage, "package"));
    writeFileSync(join(stage, "package", "package.json"), JSON.stringify(item.inner));
    const tarball = `${item.published.replace("@", "").replace("/", "-")}-1.2.3.tgz`;
    execFileSync("tar", ["-czf", join(npmDir, tarball), "-C", stage, "package"]);
    rmSync(stage, { recursive: true, force: true });
    const sha256 = createHash("sha256").update(execFileSync("cat", [join(npmDir, tarball)])).digest("hex");
    return { published: item.published, version: "1.2.3", kind: item.kind, tarball, sha256, integrity: `sha512-${item.published}`, dependencies: item.inner.dependencies ?? {} };
  });
  writeFileSync(join(npmDir, "MANIFEST.json"), JSON.stringify({ schemaVersion: 1, names: DIST.names, version: "1.2.3", sourceCommit: SHA, sourceTree: "clean", packages: entries, ...manifest }));
  if (pypi.length) mkdirSync(join(dir, "pypi"), { recursive: true });
  for (const file of pypi) writeFileSync(join(dir, "pypi", file), file);
}

const CORE = { published: "@futureagi/omega-core", kind: "library", inner: { name: "@futureagi/omega-core", version: "1.2.3", publishConfig: { registry: "https://registry.npmjs.org/" } } };
const CLI = { published: "@futureagi/omega", kind: "cli", inner: { name: "@futureagi/omega", version: "1.2.3", dependencies: { "@futureagi/omega-core": "1.2.3" } } };

function withRelease(spec, fn) {
  const dir = mkdtempSync(join(tmpdir(), "omega-plan-"));
  try {
    release(dir, spec);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a clean release under the configured names plans libraries first and the CLI last", () => {
  withRelease({ packages: [CLI, CORE] }, (dir) => {
    const result = buildPlan({ releaseDir: dir, version: "1.2.3", distribution: DIST, sourceSha: SHA, readTarManifest: tarManifest });
    assert.ok(result.problems.length === 0, "a clean npm release has no publish-plan problems");
    assert.ok(result.plan.npm.length === 2 && result.plan.npm[0].published === CORE.published && result.plan.npm[1].published === CLI.published, "npm libraries are planned before the CLI");
    assert.ok(!Object.hasOwn(result.plan.names, "pypi"), "planned names contain no shipped Python coordinate");
    assert.ok(result.plan.pypi.length === 0, "the compatibility PyPI artifact list remains empty");
  });
});

test("the plan refuses held names, foreign names, other versions, changed bytes, private or placeholder-registry packages and a dirty build", () => {
  const plan = (spec, version = "1.2.3") => withRelease(spec, (dir) => buildPlan({ releaseDir: dir, version, distribution: DIST, sourceSha: SHA, readTarManifest: tarManifest }).problems.join("\n"));
  assert.match(plan({ packages: [{ ...CORE, published: "@omega/core", inner: { ...CORE.inner, name: "@omega/core" } }] }), /@omega\/core@1\.2\.3 is a third-party-held name/);
  assert.match(plan({ packages: [{ ...CORE, published: "left-pad", inner: { ...CORE.inner, name: "left-pad" } }] }), /does not derive from @futureagi\/omega/);
  assert.match(plan({ packages: [CORE] }, "1.2.4"), /built as 1\.2\.3, not 1\.2\.4/);
  assert.match(plan({ packages: [{ ...CORE, inner: { ...CORE.inner, private: true } }] }), /private: true/);
  assert.match(plan({ packages: [{ ...CORE, inner: { ...CORE.inner, publishConfig: { registry: "http://127.0.0.1:4873/" } } }] }), /staged for http:\/\/127\.0\.0\.1:4873\/; restage it/);
  assert.match(plan({ packages: [{ ...CORE, inner: { ...CORE.inner, dependencies: { "@omega/core": "0.0.1" } } }] }), /depends on the third-party-held @omega\/core/);
  assert.match(plan({ packages: [CORE], manifest: { sourceTree: "dirty" } }), /dirty tree/);
  assert.match(plan({ packages: [CORE], manifest: { sourceCommit: "c".repeat(40) } }), /not a{40}/);
  assert.match(plan({ packages: [CORE], pypi: ["omega_agents-1.2.3-py3-none-any.whl"] }), /Unexpected artifacts in the pypi directory; the publish plan accepts npm artifacts only/);
  assert.match(plan({ packages: [CORE], pypi: ["futureagi_omega-1.2.2.tar.gz"] }), /Unexpected artifacts in the pypi directory; the publish plan accepts npm artifacts only/);
  withRelease({ packages: [CORE] }, (dir) => {
    writeFileSync(join(dir, "npm", "futureagi-omega-core-1.2.3.tgz"), "tampered");
    assert.match(buildPlan({ releaseDir: dir, version: "1.2.3", distribution: DIST, sourceSha: SHA, readTarManifest: () => CORE.inner }).problems.join(), /has sha256 [0-9a-f]{64}, the MANIFEST says/);
  });
  assert.match(buildPlan({ releaseDir: tmpdir(), version: "1.2.3", distribution: DIST, readTarManifest: tarManifest }).problems.join(), /does not exist; cannot construct a publish plan/);
});

test("publish order follows dependencies and refuses a cycle", () => {
  const a = { published: "a", kind: "library", dependencies: { b: "1" } };
  const b = { published: "b", kind: "library", dependencies: {} };
  const cli = { published: "c", kind: "cli", dependencies: { a: "1" } };
  assert.deepEqual(publishOrder([cli, a, b]).map((item) => item.published), ["b", "a", "c"]);
  assert.throws(() => publishOrder([{ ...a }, { ...b, dependencies: { a: "1" } }]), /cycle/);
});

test("the core library goes first with what it needs, then what needs nothing of the release, the CLI at its front", () => {
  const item = (kind, published, ...needs) => ({ published, kind, dependencies: Object.fromEntries(needs.map((name) => [name, "1"])) });
  const libraries = [item("library", "o-alone"), item("library", "o-core", "o-memory", "left-pad"), item("library", "o-memory"), item("library", "o-app", "o-core"), item("library", "o-sdk", "o-core")];
  const order = (cli) => publishOrder([cli, ...libraries], "o-core").map((one) => one.published);
  assert.deepEqual(order(item("cli", "o", "left-pad")), ["o-memory", "o-core", "o", "o-alone", "o-app", "o-sdk"]);
  assert.deepEqual(order(item("cli", "o", "o-core")), ["o-memory", "o-core", "o-alone", "o-app", "o-sdk", "o"], "a CLI that needs a library goes last");
});

test("the plan says which packages of the release an install of each one takes from npm", () => {
  const sdk = { published: "@futureagi/omega-sdk", kind: "library", inner: { name: "@futureagi/omega-sdk", version: "1.2.3", dependencies: { "@futureagi/omega-core": "1.2.3", "left-pad": "1.0.0" } } };
  const cli = { ...CLI, inner: { name: CLI.published, version: "1.2.3" } };
  withRelease({ packages: [cli, sdk, CORE] }, (dir) => {
    const { plan } = buildPlan({ releaseDir: dir, version: "1.2.3", distribution: DIST, sourceSha: SHA, readTarManifest: tarManifest });
    assert.deepEqual(plan.npm.map((item) => [item.published, item.needs]), [[CORE.published, []], [CLI.published, []], [sdk.published, [CORE.published]]]);
  });
});

test("npm publishing refuses a stored token and a job without OIDC", () => {
  const oidc = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" };
  assert.deepEqual(environmentRefusals(oidc), []);
  assert.match(environmentRefusals({ ...oidc, NODE_AUTH_TOKEN: "npm_x" }).join(), /NODE_AUTH_TOKEN is set/);
  assert.match(environmentRefusals({}).join(), /no OIDC endpoint/);
});

test("the build runs only the npm release packaging steps", () => {
  assert.deepEqual(REQUIRED, ["scripts/release/build-release.mjs", "release/distribution.json"]);
  const steps = buildSteps({ version: "1.2.3", out: "/r/release" });
  assert.deepEqual(steps.map(([, command]) => command), ["pnpm", "node", "node", "node"]);
  // The telemetry key is baked into the compiled libraries after they build and before the CLI bundles them.
  assert.deepEqual(steps.map(([, , args]) => args[0]).slice(1), ["scripts/release/stamp-telemetry-key.mjs", "packages/cli/scripts/bundle.mjs", "scripts/release/build-release.mjs"]);
  assert.ok(steps.every(([, , args]) => !args.some((arg) => /python|pypi|venv/.test(arg))));
});

test("the build step builds every shipped library, not only what the CLI inlines", () => {
  const libraries = shippedLibraries();
  assert.ok(libraries.includes("@omega/sdk"), "release/distribution.json ships @omega/sdk, which nothing in the CLI depends on");
  const [, command, args] = buildSteps({ version: "1.2.3", out: "/r/release" })[0];
  assert.equal(command, "pnpm");
  assert.equal(args.at(-1), "build");
  const filters = args.flatMap((arg, i) => (args[i - 1] === "--filter" ? [arg] : []));
  assert.ok(filters.includes("@omega/cli..."));
  for (const name of libraries) assert.ok(filters.includes(`${name}...`), `${name} is built before packing`);
});

const ON_NPM = (versions) => ({ versions: Object.fromEntries(Object.entries(versions).map(([version, integrity]) => [version, { dist: { integrity } }])) });
const ITEM = { published: "@futureagi/omega", version: "1.2.3", integrity: "sha512-ours" };

test("npm publishing refuses, before publishing anything, a package that does not exist on npm yet (fix round 2)", async () => {
  // npm has no pending trusted publisher (docs.npmjs.com/trusted-publishers and npm-trust, read
  // 2026-10-20): one can be added only to an existing package, so the owner bootstraps each package.
  const core = { ...ITEM, published: "@futureagi/omega-core" };
  const asked = [];
  const read = (document) => async (name) => {
    asked.push(name);
    return name === core.published ? null : document;
  };
  await assert.rejects(decideAll([core, ITEM, core], read(ON_NPM({ "0.0.0": "sha512-placeholder" }))), /^Error: @futureagi\/omega-core not on npm yet.*owner step 4/);
  assert.deepEqual(asked, [core.published, ITEM.published], "each package is asked once");
  await assert.rejects(decideAll([ITEM], async () => Promise.reject(new Error("could not tell"))), /could not tell/, "an unclear answer refuses the run");
});

test("npm publishing skips what npm holds with the same bytes, in the plan's order, and refuses other bytes", async () => {
  const items = ["c", "a", "b"].map((name) => ({ ...ITEM, published: name }));
  const documents = { a: ON_NPM({ "1.2.2": "x" }), b: ON_NPM({ "1.2.2": "x" }), c: ON_NPM({ "1.2.2": "x", "1.2.3": ITEM.integrity }) };
  const decided = await decideAll(items, async (name) => documents[name]);
  assert.deepEqual(decided.map((item) => [item.published, item.action]), [["c", "skip"], ["a", "publish"], ["b", "publish"]]);
  documents.b = ON_NPM({ "1.2.3": "sha512-theirs" });
  await assert.rejects(decideAll(items, async (name) => documents[name]), /b@1\.2\.3 is already on npm with integrity sha512-theirs, not the plan's sha512-ours/);
  assert.throws(() => decide(ITEM, { versions: { "1.2.3": {} } }), /without an integrity to compare/);
});

test("npm publishing never moves npm's latest to a pre-release or back to an older release, as npm itself refuses", () => {
  assert.throws(() => decide({ ...ITEM, version: "1.3.0-rc.1" }, ON_NPM({ "1.2.2": "x" })), /pre-release/);
  for (const higher of ["1.2.4", "1.10.0", "2.0.0"]) assert.throws(() => decide(ITEM, ON_NPM({ [higher]: "x" })), new RegExp(`although ${higher} is already published`));
  assert.equal(decide(ITEM, ON_NPM({ "1.2.2": "x", "1.1.9": "x", "0.9.9": "x", "9.0.0-rc.1": "x" })), "publish");
  assert.equal(decide(ITEM, { versions: { "2.0.0": { deprecated: "published by mistake", dist: {} } } }), "publish");
});

const PLANNED = { "o-memory": [], "o-core": ["o-memory"], o: [], "o-hub": [], "o-app": ["o-core"], "o-sdk": ["o-core"] };

/** A plan as decideAll returns it. `held` names what npm holds already; the rest is to be uploaded. */
const decided = (...held) => Object.entries(PLANNED).map(([published, needs]) => ({ published, version: "1.2.3", needs, action: held.includes(published) ? "skip" : "publish" }));

/** Runs publishAll and returns what happened, in order. */
async function published(items, { fails = [], core = "o-core" } = {}) {
  const events = [];
  const upload = async (item) => {
    if (fails.includes(item.published)) throw new Error(`publishing ${item.published} failed`);
    events.push(item.published);
  };
  const wait = async (sent) => events.push(`wait for ${sent.map((item) => item.published).join(" and ")}`);
  const again = "; run the job again once the cause is fixed and npm shows what is uploaded: only what it shows is skipped";
  await publishAll(items, core, { upload, wait, log: () => {} }).catch((error) => {
    assert.ok(error.message.endsWith(again), error.message);
    events.push(`RED: ${error.message.slice(0, -again.length)}`);
  });
  return events;
}

test("npm publishing waits once for the core library, before the first package that needs one; the CLI does not wait", async () => {
  assert.deepEqual(await published(decided()), ["o-memory", "o-core", "o", "o-hub", "wait for o-memory and o-core", "o-app", "o-sdk"]);
  assert.deepEqual(await published(decided(), { core: "o-gone" }), ["o-memory", "o-core", "o", "o-hub", "o-app", "o-sdk"], "a plan without a core library");
});

test("until the core library is up a failed upload ends the run; after it, it holds back only what needs the package", async () => {
  assert.deepEqual(await published(decided(), { fails: ["o-memory"] }), ["RED: publishing o-memory failed"]);
  assert.deepEqual(await published(decided(), { fails: ["o-core"] }), ["o-memory", "RED: publishing o-core failed"]);
  const chain = [...decided(), { published: "o-ui", version: "1.2.3", needs: ["o-core", "o-app"], action: "publish" }, { published: "o-end", version: "1.2.3", needs: ["o-ui"], action: "publish" }];
  const red = "RED: publishing o-app failed; o-ui@1.2.3 was left out because it needs o-app; o-end@1.2.3 was left out because it needs o-ui";
  assert.deepEqual(await published(chain, { fails: ["o-app"] }), ["o-memory", "o-core", "o", "o-hub", "wait for o-memory and o-core", "o-sdk", red]);
  assert.deepEqual(await published(decided(), { fails: ["o-app", "o-sdk"] }), ["o-memory", "o-core", "o", "o-hub", "wait for o-memory and o-core", "RED: publishing o-app failed; publishing o-sdk failed"]);
});

test("a run that is started again brings up the libraries although npm refuses the CLI it has taken and does not show yet", async () => {
  assert.deepEqual(await published(decided("o-memory", "o-core", "o-hub"), { fails: ["o"] }), ["o-app", "o-sdk", "RED: publishing o failed"]);
});

test("a run that is started again waits only for what it uploads itself", async () => {
  assert.deepEqual(await published(decided("o-memory", "o-core", "o")), ["o-hub", "o-app", "o-sdk"], "npm showed the core library already");
  assert.deepEqual(await published(decided("o-memory", "o-hub", "o-app")), ["o-core", "o", "wait for o-core", "o-sdk"]);
  assert.deepEqual(await published(decided("o-app", "o-sdk")), ["o-memory", "o-core", "o", "o-hub"], "nothing is left that needs it");
  assert.deepEqual(await published(decided(...Object.keys(PLANNED))), []);
});

/** Waits for the first two items of a plan on a clock of its own. `shownAt` says after how many seconds npm shows a package. */
async function waited(shownAt, options = {}) {
  let time = 0;
  const lines = [];
  const read = async (name) => {
    if (options.unclear?.(time / 1000)) throw new Error("could not tell what npm holds");
    return ON_NPM({ "1.2.2": "x", ...(time / 1000 >= shownAt[name] ? { "1.2.3": "y" } : {}) });
  };
  const pause = async (ms) => {
    time += ms;
  };
  const all = await untilShown(decided().slice(0, 2), options.read ?? read, { ...WAIT, now: () => time, pause, log: (line) => lines.push(line) });
  return { all, seconds: time / 1000, lines };
}

test("the wait ends as soon as npm shows every package, and an unclear answer is only a no", async () => {
  assert.deepEqual(await waited({ "o-memory": 0, "o-core": 0 }), { all: true, seconds: 0, lines: ["publish-npm: npm shows o-memory@1.2.3, o-core@1.2.3 after 0 s"] });
  const late = await waited({ "o-memory": 423, "o-core": 492 }, { unclear: (second) => second < 60 });
  assert.deepEqual([late.all, late.seconds], [true, 495]);
  assert.deepEqual(late.lines, ["publish-npm: waiting until npm shows o-memory@1.2.3, o-core@1.2.3, 15 minutes at most", "publish-npm: npm shows o-memory@1.2.3, o-core@1.2.3 after 495 s"]);
});

test("the wait has a limit, says what npm does not show, and never fails the run", async () => {
  const end = "after 900 s; going on. What needs it cannot be installed until npm does";
  const never = await waited({ "o-memory": 30, "o-core": Number.POSITIVE_INFINITY });
  assert.deepEqual([never.all, never.seconds, never.lines.at(-1)], [false, 900, `publish-npm: npm does not show o-core@1.2.3 ${end}`]);
  const reads = [async () => null, async () => ({}), () => Promise.reject(new Error("HTTP 503")), () => { throw new Error("no network"); }];
  for (const read of reads) assert.deepEqual([(await waited({}, { read })).all, (await waited({}, { read })).seconds], [false, 900]);
});

test("the wait reads npm's document as npm install does, once per look", async () => {
  const asked = [];
  const answer = (status, body) => async (url, init) => {
    asked.push([String(url), init.headers.accept, init.signal instanceof AbortSignal]);
    return new Response(JSON.stringify(body), { status });
  };
  const document = { name: "@futureagi/omega-core", versions: { "1.2.3": {} } };
  assert.deepEqual(await shownDocument("@futureagi/omega-core", answer(200, document)), document);
  await assert.rejects(shownDocument("@futureagi/omega-core", answer(503, {})), /HTTP 503/);
  const once = ["https://registry.npmjs.org/@futureagi%2fomega-core", "application/vnd.npm.install-v1+json", true];
  assert.deepEqual(asked, [once, once]);
});

test("the upload gets the runner's facts and no other variable", () => {
  const env = { PATH: "/bin", HOME: "/home/runner", NODE_OPTIONS: "--require ./x.js", NPM_ID_TOKEN: "x", SIGSTORE_ID_TOKEN: "x", HTTPS_PROXY: "http://proxy", npm_config_registry: "https://other", GITHUB_TOKEN: "x", ACTIONS_RUNTIME_TOKEN: "x", GITHUB_SHA: SHA, GITHUB_ACTOR: "", RUNNER_ENVIRONMENT: "github-hosted", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test" };
  assert.deepEqual(uploadEnvironment(env, "/tmp/home"), { PATH: "/bin", HOME: "/tmp/home", TMPDIR: "/tmp/home", GITHUB_SHA: SHA, RUNNER_ENVIRONMENT: "github-hosted", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test" });
});


const NPM_ONLY = { names: { npm: DIST.names.npm }, thirdPartyHeld: { npm: DIST.thirdPartyHeld.npm } };

test("an npm-only release plans without requiring a Python distribution", () => {
  withRelease({ packages: [CLI, CORE], manifest: { names: NPM_ONLY.names } }, (dir) => {
    const result = buildPlan({ releaseDir: dir, version: "1.2.3", distribution: NPM_ONLY, sourceSha: SHA, readTarManifest: tarManifest });
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.plan.names, NPM_ONLY.names);
    assert.deepEqual(result.plan.pypi, []);
    assert.deepEqual(result.plan.npm.map((item) => item.published), [CORE.published, CLI.published]);
  });
});

test("an npm-only plan still refuses unconfigured Python files, stale names and invalid npm artifacts", () => {
  const plan = (spec, distribution = NPM_ONLY) => withRelease({ ...spec, manifest: { names: NPM_ONLY.names, ...spec.manifest } }, (dir) =>
    buildPlan({ releaseDir: dir, version: "1.2.3", distribution, sourceSha: SHA, readTarManifest: tarManifest }).problems.join("\n"));
  assert.match(plan({ packages: [CORE], pypi: ["futureagi_omega-1.2.3.tar.gz"] }), /Unexpected artifacts in the pypi directory; the publish plan accepts npm artifacts only/);
  assert.match(plan({ packages: [CORE], manifest: { names: { ...NPM_ONLY.names, pypi: "example-agents" } } }), /the release manifest contains a removed Python coordinate/, "stale manifests must drop their Python coordinate");
  assert.match(plan({ packages: [CORE], manifest: { names: { npm: "@other/agents" } } }), /other names/, "stale npm coordinates remain forbidden");
  assert.match(plan({ packages: [CORE] }, { names: {}, thirdPartyHeld: NPM_ONLY.thirdPartyHeld }), /missing required coordinate fields/);
  assert.match(plan({ packages: [CORE], manifest: { sourceTree: "dirty" } }), /dirty tree/);
  assert.match(plan({ packages: [{ ...CORE, inner: { ...CORE.inner, private: true } }] }), /private: true/);
  assert.match(plan({ packages: [{ ...CORE, published: "@omega/core", inner: { ...CORE.inner, name: "@omega/core" } }] }), /third-party-held name/);
  assert.match(plan({ packages: [{ ...CORE, inner: { ...CORE.inner, publishConfig: { registry: "http://127.0.0.1:4873/" } } }] }), /restage it/);
});


test("the publish plan refuses every present legacy distribution coordinate and returns no plan", () => {
  withRelease({ packages: [CORE] }, (dir) => {
    for (const legacy of [undefined, null, "", "bad name", 17, false, {}, [], "Example-Agents"]) {
      const distribution = { ...DIST, names: { ...DIST.names, pypi: legacy } };
      const result = buildPlan({ releaseDir: dir, version: "1.2.3", distribution, sourceSha: SHA, readTarManifest: tarManifest });
      assert.ok(Object.hasOwn(distribution.names, "pypi"), "the fixture contains an own legacy coordinate even when undefined");
      assert.match(result.problems.join("\n"), /remove the legacy Python coordinate/, "every present legacy distribution coordinate must be removed");
      assert.ok(!Object.hasOwn(result, "plan"), "legacy distribution coordinates never yield a publishable plan");
    }
  });
});

test("the publish plan refuses every JSON legacy manifest coordinate and returns no plan", () => {
  for (const legacy of [null, "", "bad name", 17, false, {}, [], "Example-Agents"]) {
    withRelease({ packages: [CORE], manifest: { names: { ...DIST.names, pypi: legacy } } }, (dir) => {
      const result = buildPlan({ releaseDir: dir, version: "1.2.3", distribution: DIST, sourceSha: SHA, readTarManifest: tarManifest });
      assert.match(result.problems.join("\n"), /the release manifest contains a removed Python coordinate/, "every legacy manifest coordinate is rejected regardless of its JSON value");
      assert.ok(!Object.hasOwn(result, "plan"), "legacy manifest coordinates never yield a publishable plan");
    });
  }
});

test("the guard refuses staging and rehearsal versions, and still passes x.y.z and x.y.z-rc.N", () => {
  const envFor = (version) => ({ ...GOOD_ENV, GITHUB_REF: `refs/tags/v${version}` });
  const at = (version) => (tag) => (tag === `v${version}` ? SHA : null);
  for (const version of ["0.0.0", "0.0.0-stage", "1.0.2-stage.1", "1.0.2-staging", "1.0.2-test", "1.0.2-atest", "1.0.2-dev.3"]) {
    const reasons = refusals({ version, registries: "npm", env: envFor(version), policy: WITH_REPO, tagCommit: at(version) });
    assert.match(reasons.join("\n"), /staging\/rehearsal version/, version);
  }
  for (const version of ["1.0.2", "1.0.2-rc.1", "1.2.3"]) {
    assert.deepEqual(refusals({ version, registries: "npm", env: envFor(version), policy: WITH_REPO, tagCommit: at(version) }), [], version);
  }
  const pushEnv = { ...GOOD_ENV, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  assert.deepEqual(refusals({ version: "1.0.3", registries: "npm", env: pushEnv, policy: WITH_REPO, tagCommit: () => null }), []);
});

test("publish.yml runs pnpm docs:options-check before building a release", () => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const jobs = Object.fromEntries(jobsOf(parseWorkflow(text, "publish.yml").workflow.value));
  const buildSteps = jobs.build.steps.map((step) => step.run ?? "").join("\n");
  assert.match(buildSteps, /pnpm docs:options-check/);
  assert.ok(
    buildSteps.indexOf("pnpm docs:options-check") < buildSteps.indexOf("scripts/ci/publish/build.mjs"),
    "options-check runs before build.mjs",
  );
});

test("publish.yml publish-ghcr-manifest resolves provenance-wrapped OCI indexes and still rejects mismatched digests", (t) => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const jobs = Object.fromEntries(jobsOf(parseWorkflow(text, "publish.yml").workflow.value));
  const step = jobs["publish-ghcr-manifest"].steps.find((entry) =>
    (entry.run ?? "").includes("expected_manifest_digest"),
  );
  assert.ok(step, "publish-ghcr-manifest must define expected_manifest_digest");

  const images = ["omega-cli", "omega-server", "omega-studio", "omega-sandbox", "omega-computer"];
  const digestOf = (label) => `sha256:${createHash("sha256").update(label).digest("hex")}`;
  const ociIndex = (arch, imageDigest, attestDigest) => ({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: imageDigest,
        size: 1811,
        platform: { architecture: arch, os: "linux" },
      },
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: attestDigest,
        size: 1112,
        annotations: {
          "vnd.docker.reference.digest": imageDigest,
          "vnd.docker.reference.type": "attestation-manifest",
        },
        platform: { architecture: "unknown", os: "unknown" },
      },
    ],
  });
  const directManifest = (arch) => ({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: digestOf(`cfg-${arch}`), size: 512 },
    layers: [],
  });

  const runManifestStep = ({ manifests, digests, tamper = {}, version = "1.17.3" }) => {
    const dir = mkdtempSync(join(tmpdir(), "omega-ghcr-manifest-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const binDir = join(dir, "bin");
    const runnerTemp = join(dir, "runner-temp");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(runnerTemp, "digests", "amd64"), { recursive: true });
    mkdirSync(join(runnerTemp, "digests", "arm64"), { recursive: true });
    for (const name of images) {
      writeFileSync(join(runnerTemp, "digests", "amd64", name), `${digests.amd64[name]}\n`);
      writeFileSync(join(runnerTemp, "digests", "arm64", name), `${digests.arm64[name]}\n`);
    }
    const stateFile = join(dir, "registry.json");
    const callsFile = join(dir, "calls.json");
    writeFileSync(stateFile, JSON.stringify({ manifests, tamper }));
    writeFileSync(callsFile, "[]");
    const fakeDocker = join(binDir, "docker");
    writeFileSync(
      fakeDocker,
      `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const stateFile = process.env.MOCK_REGISTRY_FILE;
const callsFile = process.env.MOCK_CALLS_FILE;
const calls = JSON.parse(readFileSync(callsFile, "utf8"));
calls.push(args);
writeFileSync(callsFile, JSON.stringify(calls));
if (args[0] === "login") process.exit(0);
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "inspect") {
  const ref = args[3];
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  if (!(ref in state.manifests)) {
    console.error("not found: " + ref);
    process.exit(1);
  }
  console.log(JSON.stringify(state.manifests[ref]));
  process.exit(0);
}
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "create") {
  const tagIdx = args.indexOf("--tag");
  const tag = args[tagIdx + 1];
  const sources = args.slice(tagIdx + 2);
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  if (tag in state.tamper) {
    state.manifests[tag] = state.tamper[tag];
  } else {
    const flattened = [];
    for (const [idx, src] of sources.entries()) {
      const doc = state.manifests[src];
      if (!doc) {
        console.error("missing source: " + src);
        process.exit(1);
      }
      if (Array.isArray(doc.manifests)) {
        flattened.push(...doc.manifests);
      } else {
        flattened.push({
          mediaType: doc.mediaType,
          digest: src.slice(src.lastIndexOf("@") + 1),
          size: 1024,
          platform: { os: "linux", architecture: idx === 0 ? "amd64" : "arm64" },
        });
      }
    }
    state.manifests[tag] = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: flattened,
    };
  }
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
console.error("unexpected docker args: " + JSON.stringify(args));
process.exit(1);
`,
    );
    chmodSync(fakeDocker, 0o755);
    const result = spawnSync("bash", ["-e", "-c", step.run], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        VERSION: version,
        REPOSITORY: "future-agi/omega",
        GH_TOKEN: "test-token",
        GH_ACTOR: "release-bot",
        MOCK_REGISTRY_FILE: stateFile,
        MOCK_CALLS_FILE: callsFile,
      },
    });
    return {
      result,
      calls: JSON.parse(readFileSync(callsFile, "utf8")),
      manifests: JSON.parse(readFileSync(stateFile, "utf8")).manifests,
    };
  };

  // 1. Provenance-wrapped OCI image indexes (BuildKit default with --provenance=true --sbom=true)
  const wrappedDigests = { amd64: {}, arm64: {} };
  const wrappedManifests = {};
  for (const name of images) {
    const amdOuter = digestOf(`${name}-amd64-outer`);
    const armOuter = digestOf(`${name}-arm64-outer`);
    wrappedDigests.amd64[name] = amdOuter;
    wrappedDigests.arm64[name] = armOuter;
    wrappedManifests[`ghcr.io/future-agi/${name}@${amdOuter}`] = ociIndex(
      "amd64",
      digestOf(`${name}-amd64-inner`),
      digestOf(`${name}-amd64-attest`),
    );
    wrappedManifests[`ghcr.io/future-agi/${name}@${armOuter}`] = ociIndex(
      "arm64",
      digestOf(`${name}-arm64-inner`),
      digestOf(`${name}-arm64-attest`),
    );
  }
  const wrappedRun = runManifestStep({ manifests: wrappedManifests, digests: wrappedDigests });
  assert.equal(wrappedRun.result.status, 0, wrappedRun.result.stdout + wrappedRun.result.stderr);
  const createCalls = wrappedRun.calls.filter((args) => args[0] === "buildx" && args[2] === "create");
  for (const name of images) {
    const versionCall = createCalls.find((args) => args[4] === `ghcr.io/future-agi/${name}:1.17.3`);
    assert.deepEqual(
      versionCall.slice(5),
      [
        `ghcr.io/future-agi/${name}@${wrappedDigests.amd64[name]}`,
        `ghcr.io/future-agi/${name}@${wrappedDigests.arm64[name]}`,
      ],
      `${name}: imagetools create receives the outer OCI index digests so provenance attestations stay intact`,
    );
    const attestations = wrappedRun.manifests[`ghcr.io/future-agi/${name}:1.17.3`].manifests.filter(
      (entry) => entry.annotations?.["vnd.docker.reference.type"] === "attestation-manifest",
    );
    assert.equal(attestations.length, 2, `${name}: assembled multi-arch index retains both attestations`);
  }

  // 2. Direct single-arch image manifests (no outer OCI index wrapper)
  const directDigests = { amd64: {}, arm64: {} };
  const directManifests = {};
  for (const name of images) {
    directDigests.amd64[name] = digestOf(`${name}-amd64-direct`);
    directDigests.arm64[name] = digestOf(`${name}-arm64-direct`);
    directManifests[`ghcr.io/future-agi/${name}@${directDigests.amd64[name]}`] = directManifest("amd64");
    directManifests[`ghcr.io/future-agi/${name}@${directDigests.arm64[name]}`] = directManifest("arm64");
  }
  const directRun = runManifestStep({ manifests: directManifests, digests: directDigests });
  assert.equal(directRun.result.status, 0, directRun.result.stdout + directRun.result.stderr);

  // 3. Tampered multi-arch index digest must still be rejected
  const tamperedRun = runManifestStep({
    manifests: wrappedManifests,
    digests: wrappedDigests,
    tamper: {
      "ghcr.io/future-agi/omega-cli:1.17.3": {
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: digestOf("tampered-amd64"),
            size: 1811,
            platform: { architecture: "amd64", os: "linux" },
          },
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: digestOf("omega-cli-arm64-inner"),
            size: 1811,
            platform: { architecture: "arm64", os: "linux" },
          },
        ],
      },
    },
  });
  assert.notEqual(tamperedRun.result.status, 0, "tampered multi-arch manifest digest must fail verification");

  // 4. Wrong-architecture source OCI index must fail before creating the version tag
  const swappedManifests = {
    ...wrappedManifests,
    [`ghcr.io/future-agi/omega-cli@${wrappedDigests.amd64["omega-cli"]}`]: ociIndex(
      "arm64",
      digestOf("omega-cli-arm64-inner"),
      digestOf("omega-cli-arm64-attest"),
    ),
  };
  const swappedRun = runManifestStep({ manifests: swappedManifests, digests: wrappedDigests });
  assert.notEqual(swappedRun.result.status, 0, "arm64 OCI index in amd64 digest slot must fail");
  assert.equal(
    swappedRun.calls.some((args) => args[2] === "create" && args[4] === "ghcr.io/future-agi/omega-cli:1.17.3"),
    false,
    "imagetools create must not run when source digest resolution fails",
  );

  // 5. Ambiguous source OCI index with duplicate linux/amd64 entries must fail
  const duplicateManifests = {
    ...wrappedManifests,
    [`ghcr.io/future-agi/omega-cli@${wrappedDigests.amd64["omega-cli"]}`]: {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: digestOf("omega-cli-amd64-inner"),
          size: 1811,
          platform: { architecture: "amd64", os: "linux" },
        },
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: digestOf("omega-cli-amd64-dup"),
          size: 1811,
          platform: { architecture: "amd64", os: "linux" },
        },
      ],
    },
  };
  const duplicateRun = runManifestStep({ manifests: duplicateManifests, digests: wrappedDigests });
  assert.notEqual(duplicateRun.result.status, 0, "ambiguous multi-entry source index must fail");
});
