// Fix round 3, finding 2: the security-release procedure of docs/maintainers/VERSION-POLICY.md, run
// the way CI runs it. A simulated project (an origin repository, the demo package, these scripts)
// ships 1.0.0 and 2.0.0 from main, cuts release/1.x at 1.0.0's commit, and takes security fixes
// there. The two gating steps of .github/workflows/version-policy.yml ("API changes have changesets"
// and "Release dry-run") are read from the workflow file, their `${{ }}` values evaluated for each
// event, and their scripts run with bash in a fresh clone checked out as actions/checkout would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expandExpressions, workflowJobs, workflowStep } from "./lib/workflow-jobs.mjs";
import { DEMO_ROOT_REPORT, changeset, commit, demoRepoFiles, git, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = readFileSync(path.join(HERE, "..", "..", ".github", "workflows", "version-policy.yml"), "utf8");
const JOB = workflowJobs(WORKFLOW).get("api-reports");
const GATE = workflowStep(JOB, "API changes have changesets (UP-03)");
const DRY_RUN = workflowStep(JOB, "Release dry-run");
const RUNNER_ENV = {
  ...process.env,
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid"
};

const UNRELEASED_1_0 = "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `createThing` takes a `ThingOptions` object.\n\n### Added\n\n- The demo package.\n";
const THING_WITHOUT_LEGACY = DEMO_ROOT_REPORT.replace("    // @deprecated (undocumented)\n    readonly legacyName?: string;\n", "");
const security = (name, text) => ({ [`.changeset/${name}.md`]: changeset({ "@omega/demo": "patch" }, `Security: ${text}`) });
const withSecurityEntry = (changelog, text) => changelog.replace("## Unreleased\n", `## Unreleased\n\n### Security\n\n- ${text}\n`);

/**
 * The project: main ships 1.0.0 (built from A, recorded by R1) and 2.0.0 (built from C, which
 * removes the @deprecated Thing.legacyName, recorded by R2). Returns { origin, work, A, C, cleanup }.
 */
function project(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-maintenance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  mkdirSync(work);
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(work, "init", "-q", "-b", "main");
  writeFiles(work, { ...demoRepoFiles(), "CHANGELOG.md": UNRELEASED_1_0, ".changeset/first.md": changeset({ "@omega/demo": "minor" }, "Added: the demo package.") });
  cpSync(HERE, path.join(work, "scripts", "version-policy"), { recursive: true, filter: (source) => !source.endsWith(".test.mjs") });
  mkdirSync(path.join(work, "scripts", "release"), { recursive: true });
  cpSync(path.join(HERE, "..", "release", "coordinates.mjs"), path.join(work, "scripts", "release", "coordinates.mjs"));
  const A = commit(work, "the demo package, built as 1.0.0");
  const r1 = [{ version: "1.0.0", date: RELEASED["1.0.0"], commit: A }];
  writeFiles(work, { "release/version-policy.json": versionPolicy(r1), ".changeset/first.md": null, "CHANGELOG.md": UNRELEASED_1_0.replace("## Unreleased\n", "## Unreleased\n\n## 1.0.0\n") });
  commit(work, "record 1.0.0");
  writeFiles(work, {
    "api-reports/demo/index.api.md": THING_WITHOUT_LEGACY,
    ".changeset/legacy.md": changeset({ "@omega/demo": "major" }, "Breaking: Thing.legacyName is gone.\n\nUpgrade: read Thing.id."),
    "CHANGELOG.md": readFileSync(path.join(work, "CHANGELOG.md"), "utf8").replace("## Unreleased\n", "## Unreleased\n\n### Breaking\n\n- `Thing.legacyName` is gone; read `Thing.id`.\n")
  });
  const C = commit(work, "remove Thing.legacyName, built as 2.0.0");
  writeFiles(work, {
    "release/version-policy.json": versionPolicy([...r1, { version: "2.0.0", date: RELEASED["2.0.0"], commit: C }]),
    ".changeset/legacy.md": null,
    "CHANGELOG.md": readFileSync(path.join(work, "CHANGELOG.md"), "utf8").replace("## Unreleased\n", "## Unreleased\n\n## 2.0.0\n")
  });
  commit(work, "record 2.0.0");
  git(work, "remote", "add", "origin", origin);
  // The maintenance branch, cut where the docs say: the commit 1.x's newest release names.
  git(work, "branch", "release/1.x", A);
  git(work, "push", "-q", "origin", "main", "release/1.x");
  return { root, origin, work, A, C };
}

/** A pull request from `head` into `base`, checked out as actions/checkout does: a detached merge commit. */
function checkoutPullRequest(sim, base, head) {
  const dir = mkdtempSync(path.join(sim.root, "ci-"));
  git(sim.root, "clone", "-q", "--no-checkout", sim.origin, dir);
  git(dir, "checkout", "-q", "--detach", `origin/${base}`);
  git(dir, "merge", "-q", "--no-ff", `origin/${head}`, "-m", `Merge ${head} into ${base}`);
  return { dir, github: { event_name: "pull_request", base_ref: base, ref: "refs/pull/7/merge", ref_name: "7/merge", sha: git(dir, "rev-parse", "HEAD"), event: { repository: { default_branch: "main" } } } };
}

/** A push to `branch` that moved it from `before`, checked out as actions/checkout does: the branch itself. */
function checkoutPush(sim, branch, before) {
  const dir = mkdtempSync(path.join(sim.root, "ci-"));
  git(sim.root, "clone", "-q", "--no-checkout", sim.origin, dir);
  git(dir, "checkout", "-q", "-B", branch, `origin/${branch}`);
  return { dir, github: { event_name: "push", ref: `refs/heads/${branch}`, ref_name: branch, sha: git(dir, "rev-parse", "HEAD"), event: { before, repository: { default_branch: "main" } } } };
}

/** Run one workflow step's script in a checkout, as a runner would. */
function runStep(step, checkout, overrides = {}) {
  const temp = mkdtempSync(path.join(checkout.dir, "..", "runner-"));
  mkdirSync(path.join(temp, "version-policy"), { recursive: true });
  const env = { ...RUNNER_ENV, RUNNER_TEMP: temp };
  for (const [name, value] of step.env) env[name] = expandExpressions(value, { github: checkout.github });
  Object.assign(env, overrides);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd: checkout.dir, env, encoding: "utf8" });
  const read = (file) => JSON.parse(readFileSync(path.join(temp, "version-policy", file), "utf8"));
  return { status: result.status, output: `${result.stdout}${result.stderr}`, read, notes: () => readFileSync(path.join(temp, "version-policy", "release-notes.md"), "utf8") };
}

const checkOf = (plan, name) => plan.checks.find((c) => c.check === name);
// The dry-run plans for today (CI passes no --date), so the releases are dated relative to today:
// 2.0.0 shipped 100 days ago, so 1.x is inside its 12-month security window whenever this runs.
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const RELEASED = { "1.0.0": daysAgo(200), "2.0.0": daysAgo(100), "1.0.1": daysAgo(10) };
const windowEnd = (() => {
  const [year, month, day] = RELEASED["2.0.0"].split("-").map(Number);
  const end = new Date(Date.UTC(year + 1, month - 1, 1));
  end.setUTCDate(Math.min(day, new Date(Date.UTC(year + 1, month, 0)).getUTCDate()));
  return end.toISOString().slice(0, 10);
})();

/** A branch off `from` in the work repository with `files`, pushed. Returns its head. */
function branchWith(sim, name, from, files) {
  git(sim.work, "checkout", "-q", "-B", name, from);
  writeFiles(sim.work, files);
  const head = commit(sim.work, name);
  git(sim.work, "push", "-q", "origin", name);
  return head;
}

test("the workflow's steps are the ones simulated here", () => {
  assert.ok(GATE?.run && DRY_RUN?.run, "the api-reports job has both steps, with run scripts");
  assert.equal(DRY_RUN.env.get("BRANCH"), "${{ github.base_ref || github.event.merge_group.base_ref || github.ref_name }}");
  assert.equal(DRY_RUN.env.get("DEFAULT_BRANCH"), "${{ github.event.repository.default_branch }}");
  assert.match(DRY_RUN.run, /release-plan\.mjs "\$@"/);
});

test("a security release of 1.x from release/1.x passes CI as a pull request and as a push, and the next one too", (t) => {
  const sim = project(t);
  // 1. The fix, as a pull request into release/1.x.
  const changelogAtA = git(sim.work, "show", `${sim.A}:CHANGELOG.md`);
  branchWith(sim, "fix/token", "release/1.x", { ...security("token", "the session token is compared in constant time."), "CHANGELOG.md": withSecurityEntry(`${changelogAtA}\n`, "The session token is compared in constant time.") });
  const pr = checkoutPullRequest(sim, "release/1.x", "fix/token");
  const gate = runStep(GATE, pr);
  assert.equal(gate.status, 0, gate.output);
  assert.match(gate.output, /comparing api-reports with origin\/release\/1\.x \(pull_request\)/);
  const dry = runStep(DRY_RUN, pr);
  assert.equal(dry.status, 0, dry.output);
  const plan = dry.read("release-plan.json");
  assert.equal(`${plan.kind} ${plan.line} ${plan.last} -> ${plan.version} (${plan.bump})`, "line 1 1.0.0 -> 1.0.1 (patch)");
  assert.deepEqual(plan.problems, []);
  assert.equal(checkOf(plan, "release-record").detail, "2 release(s) read from origin/main; this branch records 0, all of them there unedited");
  assert.equal(checkOf(plan, "shipped-in-last-release").detail, "1 changeset(s) and 1 Breaking changelog entry were already at 1.0.0's commit, so they shipped in it");
  for (const name of ["breaking-bumps-major", "api-since-last-release", "deprecation-window", "security-window"]) assert.equal(checkOf(plan, name).result, "pass", name);
  assert.equal(checkOf(plan, "security-window").detail, `1.x gets security fixes until ${windowEnd}`);
  assert.match(dry.notes(), /^# 1\.0\.1 \(\d{4}-\d{2}-\d{2}\)\n\n## Security\n\n- the session token is compared in constant time\. \(@future-agi\/omega-demo\)\n$/);

  // 2. The merge, as a push to release/1.x.
  git(sim.work, "checkout", "-q", "release/1.x");
  git(sim.work, "merge", "-q", "--no-ff", "fix/token", "-m", "Merge fix/token");
  git(sim.work, "push", "-q", "origin", "release/1.x");
  const D = git(sim.work, "rev-parse", "HEAD");
  const push = checkoutPush(sim, "release/1.x", sim.A);
  for (const step of [GATE, DRY_RUN]) {
    const run = runStep(step, push);
    assert.equal(run.status, 0, run.output);
  }
  assert.equal(runStep(DRY_RUN, push).read("release-plan.json").version, "1.0.1");

  // 3. 1.0.1 is published from D and recorded on main only; main's own CI still plans from 2.0.0.
  git(sim.work, "checkout", "-q", "main");
  const recordBefore = git(sim.work, "rev-parse", "HEAD");
  const recorded = JSON.parse(readFileSync(path.join(sim.work, "release/version-policy.json"), "utf8"));
  writeFiles(sim.work, { "release/version-policy.json": { ...recorded, releases: [...recorded.releases, { version: "1.0.1", date: RELEASED["1.0.1"], commit: D }] } });
  commit(sim.work, "record 1.0.1");
  git(sim.work, "push", "-q", "origin", "main");
  const onMain = checkoutPush(sim, "main", recordBefore);
  const mainGate = runStep(GATE, onMain);
  assert.equal(mainGate.status, 0, mainGate.output);
  // The record is admitted by the dry-run of 1.x run at D, the commit it names (fix round 6, finding 1).
  assert.match(mainGate.output, new RegExp(`recorded 1\\.0\\.1 at ${D.slice(0, 12)}: the dry-run there plans 1\\.0\\.1, and passes`));
  const mainDry = runStep(DRY_RUN, onMain);
  assert.equal(mainDry.status, 0, mainDry.output);
  assert.equal(mainDry.read("release-plan.json").last, "2.0.0");

  // 4. The next fix on release/1.x plans 1.0.2: what 1.0.1 shipped is not pending again.
  branchWith(sim, "fix/cookie", "release/1.x", security("cookie", "the session cookie is Secure."));
  const next = runStep(DRY_RUN, checkoutPullRequest(sim, "release/1.x", "fix/cookie"));
  assert.equal(next.status, 0, next.output);
  const nextPlan = next.read("release-plan.json");
  assert.equal(`${nextPlan.last} -> ${nextPlan.version}`, "1.0.1 -> 1.0.2");
  // first.md (1.0.0's, never deleted on the branch) and token.md (1.0.1's) are both at D.
  assert.equal(checkOf(nextPlan, "shipped-in-last-release").detail, "2 changeset(s) and 1 Breaking changelog entry were already at 1.0.1's commit, so they shipped in it");
  assert.deepEqual(nextPlan.problems, []);
  assert.equal(nextPlan.changesets, 1);
});

test("on release/1.x CI still refuses what a 1.x release may not ship, and a plan made without the line", (t) => {
  const sim = project(t);
  branchWith(sim, "fix/typo", "release/1.x", { ".changeset/typo.md": changeset({ "@omega/demo": "patch" }, "Fixed: a typo in an error message.") });
  const typo = runStep(DRY_RUN, checkoutPullRequest(sim, "release/1.x", "fix/typo"));
  assert.equal(typo.status, 1, typo.output);
  assert.match(typo.output, /FAIL \.changeset\/typo\.md is "Fixed:"; a 1\.x release ships only "Security:" changesets/);

  branchWith(sim, "fix/api", "release/1.x", { ...security("api", "createThing checks its options."), "api-reports/demo/index.api.md": DEMO_ROOT_REPORT.replace("createThing(options: ThingOptions)", "createThing(options: ThingOptions, strict: boolean)") });
  const api = runStep(DRY_RUN, checkoutPullRequest(sim, "release/1.x", "fix/api"));
  assert.equal(api.status, 1, api.output);
  assert.match(api.output, /api-since-last-release: fail/);

  // Without the default branch's record the step cannot plan, and says why.
  branchWith(sim, "fix/token", "release/1.x", security("token", "the session token is compared in constant time."));
  const pr = checkoutPullRequest(sim, "release/1.x", "fix/token");
  const blind = runStep(DRY_RUN, pr, { DEFAULT_BRANCH: "missing" });
  assert.equal(blind.status, 2, blind.output);
  assert.match(blind.output, /cannot resolve "origin\/missing" to a commit/);

  // By hand on the checked-out branch, a plan without --line (the round-3 probe) is refused.
  const local = checkoutPush(sim, "release/1.x", sim.A);
  writeFiles(local.dir, security("token", "the session token is compared in constant time."));
  const byHand = spawnSync(process.execPath, ["scripts/version-policy/release-plan.mjs"], { cwd: local.dir, env: RUNNER_ENV, encoding: "utf8" });
  assert.equal(byHand.status, 1, byHand.stdout + byHand.stderr);
  assert.match(byHand.stdout, /FAIL release\/1\.x is the maintenance branch of 1\.x: plan its release with --line 1 --record-from origin\/main/);
  const right = spawnSync(process.execPath, ["scripts/version-policy/release-plan.mjs", "--line", "1", "--record-from", "origin/main", "--version", "1.0.1"], { cwd: local.dir, env: RUNNER_ENV, encoding: "utf8" });
  assert.equal(right.status, 0, right.stdout + right.stderr);
});

test("a branch that is not a maintenance branch plans the current line, as before", (t) => {
  const sim = project(t);
  branchWith(sim, "feature/add", "main", { ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: nothing new in the API yet.") });
  for (const base of ["main", "release/omega-launch"]) {
    git(sim.work, "push", "-q", "origin", `main:${base}`);
    const run = runStep(DRY_RUN, checkoutPullRequest(sim, base, "feature/add"));
    assert.equal(run.status, 0, run.output);
    const plan = run.read("release-plan.json");
    assert.equal(`${plan.kind} ${plan.last} -> ${plan.version}`, "next 2.0.0 -> 2.1.0", base);
    assert.equal(checkOf(plan, "release-record"), undefined);
  }
});

test("pushes never cancel each other's gate; a pull request's newer run replaces its older one", () => {
  const block = /^concurrency:\n {2}group: (.+)\n {2}cancel-in-progress: (.+)$/m.exec(WORKFLOW);
  assert.ok(block, "the workflow sets concurrency");
  const evaluate = (github) => ({ group: expandExpressions(block[1], { github }), cancel: expandExpressions(block[2], { github }) });
  const pushA = evaluate({ event_name: "push", ref: "refs/heads/release/omega-launch", sha: "a".repeat(40) });
  const pushB = evaluate({ event_name: "push", ref: "refs/heads/release/omega-launch", sha: "b".repeat(40) });
  assert.notEqual(pushA.group, pushB.group);
  assert.equal(pushA.cancel, "false");
  const prOld = evaluate({ event_name: "pull_request", ref: "refs/pull/7/merge", sha: "c".repeat(40) });
  const prNew = evaluate({ event_name: "pull_request", ref: "refs/pull/7/merge", sha: "d".repeat(40) });
  assert.equal(prOld.group, prNew.group);
  assert.equal(prNew.cancel, "true");
});
