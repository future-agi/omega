// The publish path's refusals: the guard, the approval read back from GitHub (a mocked API), the
// plan over a synthetic release, the retired-distribution refusal and the npm job environment.
// Run: node --test scripts/ci/publish/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planRelease } from "../../version-policy/release-plan.mjs";
import { demoRepoFiles, fixtureRepo, writeFiles } from "../../version-policy/test-fixtures.mjs";
import { buildSteps, REQUIRED, shippedLibraries } from "./build.mjs";
import { refusals } from "./guard.mjs";
import { loadPublishPolicy, REPO_ROOT } from "./lib.mjs";
import { buildPlan, publishOrder, tarManifest } from "./plan.mjs";
import { environmentRefusals, missingPackages } from "./publish-npm.mjs";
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
    [{ env: { ...GOOD_ENV, GITHUB_EVENT_NAME: "push" } }, /not dispatched by hand/],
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
  assert.match(environmentProblems(protectedEnv({ protection_rules: [] }), tagOnly, opts).join(), /no required reviewers/);
  assert.match(environmentProblems(protectedEnv({ protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "someone-else" } }] }] }), tagOnly, opts).join(), /none of its required reviewers/);
  assert.match(environmentProblems(protectedEnv({ protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "Team", reviewer: { slug: OWNER } }] }] }), tagOnly, opts).join(), /none of its required reviewers/, "a team is not resolved to people");
  assert.match(environmentProblems(protectedEnv({ can_admins_bypass: true }), tagOnly, opts).join(), /bypass/);
  assert.match(environmentProblems(protectedEnv({ deployment_branch_policy: null }), tagOnly, opts).join(), /selected tags only/);
  assert.match(environmentProblems(protectedEnv({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }), tagOnly, opts).join(), /selected tags only/);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [{ name: "main", type: "branch" }] }, opts).join(), /branch:main is not exactly tag:v\*/);
  assert.match(environmentProblems(protectedEnv(), { branch_policies: [] }, opts).join(), /no deployment tag policy/);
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
  const unprotected = { ...ROUTES, "/repos/future-agi/omega-public/environments/npm-publish": [200, protectedEnv({ protection_rules: [] })] };
  const result = await run(RUN_ENV, unprotected);
  assert.equal(result.ok, false);
  assert.match(result.problems.join(), /no required reviewers/);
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

test("npm publishing refuses a stored token and a job without OIDC", () => {
  const oidc = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" };
  assert.deepEqual(environmentRefusals(oidc), []);
  assert.match(environmentRefusals({ ...oidc, NODE_AUTH_TOKEN: "npm_x" }).join(), /NODE_AUTH_TOKEN is set/);
  assert.match(environmentRefusals({}).join(), /no OIDC endpoint/);
});

test("the build runs only the npm release packaging steps", () => {
  assert.deepEqual(REQUIRED, ["scripts/release/build-release.mjs", "release/distribution.json"]);
  const steps = buildSteps({ version: "1.2.3", out: "/r/release" });
  assert.deepEqual(steps.map(([, command]) => command), ["pnpm", "node", "node"]);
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

test("npm publishing refuses, before publishing anything, a package that does not exist on npm yet (fix round 2)", () => {
  // npm has no pending trusted publisher (docs.npmjs.com/trusted-publishers and npm-trust, read
  // 2026-10-20): one can be added only to an existing package, so the owner bootstraps each package.
  const answers = { "@futureagi/omega": { status: 0, stderr: "" }, "@futureagi/omega-core": { status: 1, stderr: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@futureagi%2fomega-core - Not found\n" } };
  const asked = [];
  const view = (name) => {
    asked.push(name);
    return answers[name];
  };
  assert.deepEqual(missingPackages(["@futureagi/omega-core", "@futureagi/omega", "@futureagi/omega-core"], view), ["@futureagi/omega-core"]);
  assert.deepEqual(asked, ["@futureagi/omega-core", "@futureagi/omega"], "each package is asked once");
  assert.throws(() => missingPackages(["@futureagi/omega"], () => ({ status: 1, stderr: "npm error code ETIMEDOUT\n" })), /could not tell whether @futureagi\/omega exists on npm/);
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
