// Fix round 2 of OSS-CI-PUBLIC: expressions are delimited the way GitHub's template reader delimits
// them (a `}}` inside a string literal does not end one), a computed index into a context is still a
// reference, and no registry credential reaches a workflow in a spelling the old rules missed. The
// workflow cases are the verdict's fixtures a7, a2 and a4 exactly; each fails on round 1's code.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkWorkflows, loadPolicy } from "./check.mjs";
import { contextRefs, expressionBodies } from "./expressions.mjs";

const loaded = loadPolicy();

function rules(text) {
  const dir = mkdtempSync(join(tmpdir(), "omega-expressions-"));
  try {
    writeFileSync(join(dir, "seed.yml"), text);
    return [...new Set(checkWorkflows([join(dir, "seed.yml")], loaded).map((item) => item.rule))].sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One job, two steps at most, every other rule satisfied. `steps` is the steps' YAML at 6 spaces. */
const workflow = (on, steps) => `name: x\non:\n  ${on}:\npermissions: {}\njobs:\n  seed:\n    runs-on: ubuntu-24.04\n    permissions: {}\n    timeout-minutes: 5\n    steps:\n${steps}`;

test("an expression ends at the first `}}` outside a string literal, as GitHub's reader ends it", () => {
  assert.deepEqual(expressionBodies("${{ format('}}{0}', X) }}"), [" format('}}{0}', X) "]);
  assert.deepEqual(expressionBodies("a ${{ 'it''s }}' }} b ${{ y }}"), [" 'it''s }}' ", " y "], "'' is a quote inside a literal");
  assert.deepEqual(expressionBodies("${{ x }} and ${{ unclosed"), [" x ", " unclosed"], "an unclosed expression is still read (GitHub refuses it)");
  assert.deepEqual(contextRefs("${{ format('}}{0}', steps.meta.outputs.title) }}"), ["steps.meta.outputs.title"]);
  assert.deepEqual(contextRefs("${{ format('{0} }}', secrets.DEPLOY_KEY) }}"), ["secrets.deploy_key"]);
});

test("a computed index is a reference to any property, and its own references are read", () => {
  assert.deepEqual(contextRefs("${{ secrets[inputs.name] }}"), ["secrets.*", "inputs.name"]);
  assert.deepEqual(contextRefs("${{ secrets[format('NPM_{0}', 'TOKEN')] }}"), ["secrets.*"]);
  assert.deepEqual(contextRefs("${{ github.event['issue'].title }}"), ["github.event.issue.title"], "an index by a literal is a path step");
  assert.deepEqual(contextRefs("${{ Secrets['NPM_TOKEN'] }}"), ["secrets.npm_token"]);
});

test("fixture a7: a step output behind a quoted `}}` and an inline zizmor ignore is refused", () => {
  const steps = [
    "      - name: Meta",
    "        id: meta",
    "        env:",
    "          TITLE: ${{ github.event.pull_request.title }}",
    '        run: echo "title=$TITLE" >> "$GITHUB_OUTPUT"',
    "      - name: Use",
    "        run: echo \"${{ format('}}{0}', steps.meta.outputs.title) }}\" # zizmor: ignore[template-injection]",
    "",
  ].join("\n");
  assert.deepEqual(rules(workflow("pull_request", steps)), ["scanner-suppression-comment", "untrusted-expression-in-run"]);
  assert.deepEqual(rules(workflow("pull_request", steps.replace(" # zizmor: ignore[template-injection]", ""))), ["untrusted-expression-in-run"]);
});

test("fixture a2: a secret behind a quoted `}}` on an issues trigger is refused", () => {
  const steps = "      - name: Use\n        env:\n          K: ${{ format('}}{0}', secrets.DEPLOY_KEY) }}\n        run: test -n \"$K\"\n";
  assert.deepEqual(rules(workflow("issues", steps)), ["secrets-in-untrusted-trigger"]);
  assert.deepEqual(rules(workflow("push", steps)), [], "the same step on a trusted trigger is allowed");
});

test("fixture a4 and the other registry-credential spellings are refused; the job's own token is not", () => {
  const step = (env, run = "echo later") => `      - name: Use\n        env:\n${env}        run: ${run}\n`;
  const refused = {
    "a4: bracket secret in an npmrc-key env": step("          npm_config_//registry.npmjs.org/:_authToken: ${{ secrets['NPM_TOKEN'] }}\n"),
    "a bracket secret alone": step("          X: ${{ secrets['NPM_TOKEN'] }}\n"),
    "an npmrc key with a non-secret value": step("          npm_config_//registry.npmjs.org/:_authToken: ${{ inputs.token }}\n"),
    "NPM_CONFIG__AUTHTOKEN in any case": step("          npm_config__authToken: x\n"),
    "a computed secret name": step("          X: ${{ secrets[inputs.name] }}\n"),
    "the whole secrets context": step("          X: ${{ toJSON(secrets) }}\n"),
    "a credential written into an .npmrc": step("          T: x\n", "echo \"//registry.npmjs.org/:_authToken=$T\" > ~/.npmrc"),
    "a uv publish token": step("          UV_PUBLISH_TOKEN: x\n"),
  };
  for (const [name, steps] of Object.entries(refused)) assert.deepEqual(rules(workflow("workflow_dispatch", steps)), ["long-lived-publish-token"], name);
  const pypi = "      - name: Publish\n        uses: pypa/gh-action-pypi-publish@dc37677b2e1c63e2034f94d8a5b11f265b73ba33 # v1.14.2\n        with:\n          password: x\n";
  assert.ok(rules(workflow("workflow_dispatch", pypi)).includes("long-lived-publish-token"), "the PyPI publish action with a password");
  assert.deepEqual(rules(workflow("workflow_dispatch", step("          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n"))), []);
  assert.deepEqual(rules(workflow("workflow_dispatch", step("          REGISTRY: https://registry.npmjs.org/\n"))), [], "naming the registry is not a credential");
});
