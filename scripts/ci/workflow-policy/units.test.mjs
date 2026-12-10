// The workflow policy's pure parts: the YAML loader's refusals, expression parsing, action
// references, publish detection, and the actions lock itself (every pin reviewed, old enough, used).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./check.mjs";
import { listWorkflowFiles, parseWorkflow, triggersOf } from "./load.mjs";
import { contextRefs, isSafeContext } from "./rules-access.mjs";
import { publishReason } from "./rules-publish.mjs";
import { splitActionRef } from "./rules-supply.mjs";

const LOCK = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/actions.lock.json"), "utf8"));
const DAY = 24 * 60 * 60 * 1000;

const refusal = (text) => parseWorkflow(text, "seed.yml").findings.map((item) => item.message);

test("the loader refuses YAML a reviewer could read differently from GitHub", () => {
  assert.match(refusal("on: push\njobs:\n  a: &x {runs-on: u}\n  b: *x\n").join(), /anchor &x/);
  assert.match(refusal("on: push\non: pull_request\njobs: {}\n").join(), /DUPLICATE_KEY/);
  assert.match(refusal("on: push\njobs:\n  a: !!binary abc\n").join(), /explicit tag/);
  assert.match(refusal("on: push\njobs:\n  a:\n    <<: {x: 1}\n").join(), /merge key/);
  assert.match(refusal("on: push\njobs: {}\n---\non: x\njobs: {}\n").join(), /exactly one YAML document/);
  assert.match(refusal("name: no-trigger\n").join(), /needs `on:`/);
  assert.match(refusal("on: [push\n").join(), /YAML/);
  assert.deepEqual(refusal("on: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n"), []);
});

test("`on:` is read as a trigger name in every form GitHub accepts (YAML 1.2: on is not a boolean)", () => {
  const parse = (text) => triggersOf(parseWorkflow(text, "t.yml").workflow.value);
  assert.deepEqual(parse("on: push\njobs: {}\n"), ["push"]);
  assert.deepEqual(parse("on: [push, pull_request]\njobs: {}\n"), ["push", "pull_request"]);
  assert.deepEqual(parse("on:\n  workflow_dispatch:\n  schedule:\n    - cron: '1 1 * * 1'\njobs: {}\n"), ["workflow_dispatch", "schedule"]);
});

test("context references are found inside ${{ }} only, with string literals ignored", () => {
  assert.deepEqual(contextRefs("echo ${{ github.event.issue.title }} $GITHUB_SHA"), ["github.event.issue.title"]);
  assert.deepEqual(contextRefs("${{ inputs.environment }}"), ["inputs.environment"]);
  assert.deepEqual(contextRefs("${{ github.event['pull_request']['title'] }}"), ["github.event.pull_request.title"]);
  assert.deepEqual(contextRefs("${{ format('github.event.x {0}', runner.temp) }}"), ["runner.temp"]);
  assert.deepEqual(contextRefs("${{ steps.check.outputs.findings }}"), ["steps.check.outputs.findings"]);
  assert.deepEqual(contextRefs("echo github.event.issue.title"), []);
  assert.ok(isSafeContext("runner.temp"));
  assert.ok(isSafeContext("steps.check.outcome"));
  for (const unsafe of ["github.event.issue.title", "github.head_ref", "github.ref_name", "inputs.version", "steps.x.outputs.y", "env.X", "secrets.GITHUB_TOKEN", "matrix.os"]) {
    assert.ok(!isSafeContext(unsafe), unsafe);
  }
});

test("action references split into owner/repo and ref; local and docker references are not actions", () => {
  assert.deepEqual(splitActionRef("github/codeql-action/init@2892aa5e19bbd11bc0cff5427e3b750a04d9e3c2"), { repo: "github/codeql-action", ref: "2892aa5e19bbd11bc0cff5427e3b750a04d9e3c2" });
  assert.deepEqual(splitActionRef("owner/repo"), { repo: "owner/repo", ref: "" });
  assert.equal(splitActionRef("./.github/actions/x"), null);
  assert.equal(splitActionRef("docker://alpine@sha256:abc"), null);
});

test("a job publishes when it holds id-token: write, uses the PyPI action or runs a publish command", () => {
  assert.match(publishReason({ permissions: { "id-token": "write" } }), /id-token/);
  assert.match(publishReason({ steps: [{ uses: "pypa/gh-action-pypi-publish@abc" }] }), /pypi-publish/);
  for (const run of ["pnpm --filter @x/y publish --provenance", "npm publish x.tgz", "twine upload dist/*", "uv publish"]) {
    assert.match(publishReason({ steps: [{ run }] }) ?? "", /publish command/, run);
  }
  assert.equal(publishReason({ permissions: { contents: "read" }, steps: [{ run: "pnpm --filter @omega/sdk pack" }] }), null);
});

test("every locked action is a full commit, released at least minAgeDays before the lock date", () => {
  const pinnedOn = Date.parse(`${LOCK.pinnedOn}T23:59:59Z`);
  for (const [repo, entry] of Object.entries(LOCK.actions)) {
    assert.match(entry.commit, /^[0-9a-f]{40}$/, repo);
    assert.match(entry.tag, /^v\d+\.\d+\.\d+$/, repo);
    const age = (pinnedOn - Date.parse(`${entry.released}T00:00:00Z`)) / DAY;
    assert.ok(age >= LOCK.minAgeDays, `${repo} ${entry.tag} is ${age.toFixed(1)} days old on ${LOCK.pinnedOn}`);
  }
});

test("the lock holds exactly the actions the workflows use, so no stale pin lingers", () => {
  const used = new Set();
  for (const file of listWorkflowFiles(join(REPO_ROOT, ".github/workflows"))) {
    for (const match of readFileSync(file, "utf8").matchAll(/^\s*(?:- )?uses: ([\w.-]+\/[\w.-]+)/gm)) used.add(match[1]);
  }
  assert.deepEqual([...used].sort(), Object.keys(LOCK.actions).sort());
});

test("the workflow directory fails closed: an entry the gate would not read is refused (fix round 3)", () => {
  // Verify 3: .github/workflows/ZZ.YML holding `uses: docker://alpine:3.20` was read by neither the
  // policy nor actionlint nor zizmor (8 files, 0 findings). Every stray entry now throws, and check.mjs
  // and workflow-scan.mjs turn that into exit 2, "nothing was checked".
  const dir = mkdtempSync(join(tmpdir(), "omega-workflows-"));
  const body = "on: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: docker://alpine:3.20\n";
  try {
    writeFileSync(join(dir, "ci.yml"), body);
    writeFileSync(join(dir, "docs.yaml"), body);
    assert.deepEqual(listWorkflowFiles(dir), [join(dir, "ci.yml"), join(dir, "docs.yaml")]);
    const plant = (name, make) => {
      make(join(dir, name));
      try {
        assert.throws(() => listWorkflowFiles(dir), (error) => error.message.includes(JSON.stringify(name)) && /regular file named \*\.yml or \*\.yaml in lower case/.test(error.message), name);
      } finally {
        rmSync(join(dir, name), { recursive: true, force: true });
      }
    };
    plant("ZZ.YML", (path) => writeFileSync(path, body));
    plant("attack.Yaml", (path) => writeFileSync(path, body));
    plant("README.md", (path) => writeFileSync(path, "notes\n"));
    plant("attack.yml.disabled", (path) => writeFileSync(path, body));
    plant("nested", (path) => mkdirSync(path));
    plant("dir.yml", (path) => mkdirSync(path));
    plant("link.yml", (path) => symlinkSync(join(dir, "ci.yml"), path));
    assert.equal(listWorkflowFiles(dir).length, 2, "the clean directory reads as before");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context references are compared case-insensitively, as GitHub compares them", () => {
  assert.deepEqual(contextRefs("${{ SECRETS.Omega_Key }}"), ["secrets.omega_key"]);
  assert.deepEqual(contextRefs("${{ toJSON(secrets) }}"), ["secrets"]);
  assert.deepEqual(contextRefs("${{ GITHUB.EVENT['Issue'].TITLE }}"), ["github.event.issue.title"]);
  assert.deepEqual(contextRefs("${{\n  github.head_ref }}"), ["github.head_ref"]);
  assert.ok(isSafeContext("RUNNER.TEMP"));
  assert.ok(isSafeContext("Steps.Check.Outcome"));
  assert.ok(!isSafeContext("GITHUB.EVENT.ISSUE.TITLE"));
});
