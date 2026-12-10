// The support matrix and the stability file: each claim checked against what it names, on the real
// repository and on fixtures that break one rule each.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkExportStability } from "./check-export-stability.mjs";
import { SUPPORT_PAGE, checkSupportMatrix, pageTables } from "./check-support-matrix.mjs";
import { REPO_ROOT } from "./lib/policy.mjs";
import { jobFacts, workflowJobs } from "./lib/workflow-jobs.mjs";
import { demoManifest, demoStability, fixtureRepo } from "./test-fixtures.mjs";

test("the repository's support matrix and stability file pass their checks", () => {
  assert.deepEqual(checkSupportMatrix(REPO_ROOT).problems, []);
  const stability = checkExportStability(REPO_ROOT);
  assert.deepEqual(stability.problems, []);
  assert.ok(stability.rows.length >= 100, "every entry point of the five libraries has a tier");
});

const WORKFLOW = `name: CI
on: [push]
jobs:
  linux:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: actions/setup-python@v5
        with:
          python-version: |
            3.10
            3.12
  windows:
    runs-on: windows-latest
    continue-on-error: true
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
`;

test("workflow jobs are read by indentation: runner, versions and continue-on-error", () => {
  const jobs = workflowJobs(WORKFLOW);
  assert.deepEqual([...jobs.keys()], ["linux", "windows"]);
  const linux = jobFacts(jobs.get("linux"));
  assert.equal(linux.runsOn, "ubuntu-latest");
  assert.deepEqual([...linux.nodeVersions], ["22"]);
  assert.deepEqual([...linux.pythonVersions], ["3.10", "3.12"]);
  assert.equal(linux.continueOnError, false);
  assert.equal(jobFacts(jobs.get("windows")).continueOnError, true);
});

function matrixRepo(t, matrix, extra = {}) {
  const repo = fixtureRepo({
    ".github/workflows/ci.yml": WORKFLOW,
    "release/support-matrix.json": { schemaVersion: 1, node: { floor: "22.13", lines: [] }, os: [], ...matrix },
    "release/export-stability.json": demoStability(),
    "packages/demo/package.json": demoManifest(),
    "packages/cli/package.json": { name: "@omega/cli", version: "0.0.1" },
    ...extra
  });
  t.after(repo.cleanup);
  return checkSupportMatrix(repo.dir, { page: false }).problems.join("\n");
}

const ci = (job, rest = {}) => ({ workflow: ".github/workflows/ci.yml", job, ...rest });

test("a tested row must name jobs that exist, on that runner, with that version", (t) => {
  assert.equal(matrixRepo(t, { node: { floor: "22.13", lines: [{ line: "22", status: "tested", ci: [ci("linux", { runsOn: "ubuntu-latest", nodeVersion: "22" })] }] } }), "");
  assert.match(matrixRepo(t, { node: { floor: "22.13", lines: [{ line: "24", status: "tested", ci: [ci("linux", { nodeVersion: "24" })] }] } }), /sets Node 22, not 24/);
  assert.match(matrixRepo(t, { os: [{ os: "macOS", arch: "arm64", status: "tested", ci: [ci("linux", { runsOn: "macos-latest" })] }] }), /runs on ubuntu-latest, not macos-latest/);
  assert.match(matrixRepo(t, { os: [{ os: "Linux", arch: "x64", status: "tested", ci: [ci("nightly")] }] }), /job nightly: no such job/);
  assert.match(matrixRepo(t, { os: [{ os: "Linux", arch: "x64", status: "tested", ci: [{ workflow: ".github/workflows/missing.yml", job: "x" }] }] }), /workflow file does not exist/);
});

test("non-gating jobs make a row partial, and a not-tested row names no job", (t) => {
  assert.match(matrixRepo(t, { os: [{ os: "Windows", arch: "x64", status: "tested", ci: [ci("windows", { continueOnError: true })] }] }), /none of its jobs gates merges; call it partial/);
  assert.match(matrixRepo(t, { os: [{ os: "Windows", arch: "x64", status: "partial", ci: [ci("windows")] }] }), /continue-on-error is true in the workflow and false here/);
  assert.equal(matrixRepo(t, { os: [{ os: "Windows", arch: "x64", status: "partial", ci: [ci("windows", { continueOnError: true })] }] }), "");
  assert.match(matrixRepo(t, { os: [{ os: "macOS", arch: "arm64", status: "not tested", ci: [ci("linux")] }] }), /"not tested" and names CI jobs/);
  assert.match(matrixRepo(t, { os: [{ os: "macOS", arch: "arm64", status: "works" }] }), /status "works"/);
});

test("the Node floor must equal every declared engines.node, and the Docker and Python floors their files", (t) => {
  const manifest = { ...demoManifest(), engines: { node: ">=20" } };
  assert.match(matrixRepo(t, {}, { "packages/demo/package.json": manifest }), /@omega\/demo declares engines\.node >=20; the support matrix floor is >=22\.13/);
  assert.match(matrixRepo(t, { docker: { status: "not tested", baseImage: "node:22-bookworm-slim" } }, { Dockerfile: "FROM node:24-slim\n" }), /Dockerfile builds FROM node:24-slim/);
});

function stabilityRepo(t, { stability = demoStability(), manifest = demoManifest(), files = {} } = {}) {
  const repo = fixtureRepo({ "release/export-stability.json": stability, "packages/demo/package.json": manifest, ...files });
  t.after(repo.cleanup);
  return checkExportStability(repo.dir).problems.join("\n");
}

test("every typed entry point has a tier, and no tier outlives its entry point", (t) => {
  assert.equal(stabilityRepo(t), "");
  assert.match(stabilityRepo(t, { manifest: demoManifest([".", "./lab", "./new"]) }), /@omega\/demo exports \.\/new with types, and .* gives it no tier/);
  assert.match(stabilityRepo(t, { manifest: demoManifest(["."]) }), /tiers @omega\/demo \.\/lab, which the package no longer exports/);
  assert.match(stabilityRepo(t, { stability: demoStability({ ".": "frozen", "./lab": "experimental" }) }), /has tier "frozen"/);
});

test("the shipped list must match release/distribution.json when that file exists", (t) => {
  assert.match(stabilityRepo(t, { files: { "release/distribution.json": { ship: { cli: "@omega/cli", libraries: ["@omega/demo", "@omega/other"] } } } }), /ships @omega\/demo, @omega\/other, but .* tiers @omega\/demo/);
  assert.equal(stabilityRepo(t, { files: { "release/distribution.json": { ship: { cli: "@omega/cli", libraries: ["@omega/demo"] } } } }), "");
});

test("a ready docs page may not teach an experimental entry point unless the tier says it may", (t) => {
  const page = "# Lab\n<!-- page: type=how-to status=ready -->\n\n```ts\nimport { tryIdea } from \"@omega/demo/lab\";\n```\n";
  const stub = page.replace("status=ready", "status=stub");
  assert.match(stabilityRepo(t, { files: { "docs/public-docs/lab.md": page } }), /@omega\/demo\/lab is experimental, and 1 ready docs page\(s\) teach it \(docs\/public-docs\/lab\.md\)/);
  assert.equal(stabilityRepo(t, { files: { "docs/public-docs/lab.md": stub } }), "", "a stub page does not count");
  const allowed = demoStability();
  allowed.packages["@omega/demo"].entries["./lab"].docsAllowed = true;
  assert.equal(stabilityRepo(t, { stability: allowed, files: { "docs/public-docs/lab.md": page } }), "");
  const included = "# Lab\n<!-- page: type=how-to status=ready -->\n\n<!-- include: examples/lab.ts -->\n```ts\n```\n";
  assert.match(stabilityRepo(t, { files: { "docs/public-docs/lab.md": included, "examples/lab.ts": "import { tryIdea } from \"@omega/demo/lab\";\n" } }), /teach it/, "an included file counts as taught");
});

test("the supported-environments page must list every matrix row with the same status", (t) => {
  const matrix = { schemaVersion: 1, node: { floor: "22.13", lines: [{ line: "22", status: "tested", ci: [ci("linux", { runsOn: "ubuntu-latest", nodeVersion: "22" })] }, { line: "24", status: "not tested" }] }, os: [] };
  const page = (rows) => `# Supported environments\n\n## Node.js\n\n| Node line | Status |\n| --- | --- |\n${rows}\n`;
  const run = (text) => {
    const repo = fixtureRepo({ ".github/workflows/ci.yml": WORKFLOW, "release/support-matrix.json": matrix, "release/export-stability.json": demoStability(), "packages/demo/package.json": demoManifest(), "packages/cli/package.json": { name: "@omega/cli" }, [SUPPORT_PAGE]: text });
    t.after(repo.cleanup);
    return checkSupportMatrix(repo.dir).problems.join("\n");
  };
  assert.equal(run(page("| 22 | Tested |\n| 24 | Not tested |")), "");
  assert.match(run(page("| 22 | Tested |\n| 24 | Tested |")), /lists Node 24 as "Tested"; the matrix says "Not tested"/);
  assert.match(run(page("| 22 | Tested |")), /has no row for Node 24 in its "Node.js" table/);
  assert.deepEqual(pageTables(page("| 22 | Tested |")).get("Node.js"), [["Node line", "Status"], ["22", "Tested"]]);
});

test("CI runs the dry-run of a maintenance branch release/<N>.x for line N, and of any other branch for the newest line", () => {
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/version-policy.yml"), "utf8");
  const step = /- name: Release dry-run\n((?: {8}.*\n)+)/.exec(workflow);
  assert.ok(step, "the version-policy workflow has a Release dry-run step");
  const run = /run: \|\n((?: {10}.*\n)+)/.exec(step[1]);
  assert.ok(run, "the Release dry-run step runs a script block");
  const script = run[1].replace(/^ {10}/gm, "").replace("node scripts/version-policy/release-plan.mjs", "printf '%s\\n' release-plan");
  const argsFor = (branch) => {
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, BRANCH: branch, DEFAULT_BRANCH: "main", RUNNER_TEMP: "/tmp/runner" } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").slice(1, 5).join(" ");
  };
  assert.equal(argsFor("release/1.x"), "--line 1 --record-from origin/main");
  assert.equal(argsFor("refs/heads/release/12.x"), "--line 12 --record-from origin/main");
  assert.equal(argsFor("release/omega-launch"), "--json /tmp/runner/version-policy/release-plan.json --notes /tmp/runner/version-policy/release-notes.md");
  assert.equal(argsFor("main"), "--json /tmp/runner/version-policy/release-plan.json --notes /tmp/runner/version-policy/release-notes.md");
});

test("a setup-node range names its line: \"22 >=22.15.0\" is Node 22, as `22` and `\"22\"` are (port 4b, C3b)", () => {
  for (const written of ['22', '"22"', '"22 >=22.15.0"', "'22 >=22.15.0'"]) {
    assert.deepEqual([...jobFacts(`    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${written}\n`).nodeVersions], ["22"], written);
  }
});

test("the published-library build builds every library the API reports cover, each with its workspace dependencies, and the maintainers guide shows the same command (c2.4)", async () => {
  const BUILD_COMMAND = "node scripts/version-policy/build-filters.mjs --build";
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/version-policy.yml"), "utf8");
  const steps = [...workflow.matchAll(/- name: Build the published libraries\n((?: {8}.*\n)+)/g)].map((match) => match[1]);
  assert.equal(steps.length, 2, "both version-policy jobs build the published libraries");
  // tsc of packages/cli exceeds Node's default heap; the build steps raise it as ci.yml and release.yml do.
  const heaps = new Set(["ci.yml", "release.yml"].flatMap((file) =>
    [...readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf8").matchAll(/^ +NODE_OPTIONS: (.+)$/gm)].map((match) => match[1])));
  assert.equal(heaps.size, 1, "ci.yml and release.yml set one NODE_OPTIONS value");
  for (const step of steps) {
    assert.equal(/^ {8}run: (.+)$/m.exec(step)?.[1], BUILD_COMMAND, "the build step builds what the stability file lists, through build-filters.mjs");
    assert.equal(/^ {10}NODE_OPTIONS: (.+)$/m.exec(step)?.[1], [...heaps][0], "the build step sets the NODE_OPTIONS of ci.yml and release.yml");
  }
  const guide = readFileSync(path.join(REPO_ROOT, "docs/maintainers/VERSION-POLICY.md"), "utf8");
  assert.ok(guide.includes(`\n${BUILD_COMMAND}\n`), "the maintainers guide shows the same build command");
  // `--filter <name>` alone skips a library's workspace dependencies (studio-ui needs agent-harness and the studio
  // adapter), and a hand-kept list misses libraries added to the stability file (@omega/cli and others), so
  // api-reports.mjs --check finds their declarations missing on a fresh runner.
  const module = await import("./build-filters.mjs").catch(() => ({}));
  assert.equal(typeof module.buildFilters, "function", "scripts/version-policy/build-filters.mjs exports buildFilters");
  const stability = JSON.parse(readFileSync(path.join(REPO_ROOT, "release/export-stability.json"), "utf8"));
  const expected = Object.keys(stability.packages).flatMap((name) => ["--filter", `${name}...`]);
  assert.deepEqual(module.buildFilters(REPO_ROOT), expected, "one dependency-including filter per library in the stability file, in its order");
  const printed = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/version-policy/build-filters.mjs")], { encoding: "utf8" });
  assert.equal(printed.status, 0, "build-filters.mjs exits 0");
  assert.equal(printed.stdout, `${expected.join(" ")}\n`, "build-filters.mjs prints the filters on one line");
});
