// Fix round 2 of OSS-CI-PUBLIC: the policy reads every local action a workflow or action uses, and
// every tracked one, with the supply and injection rules; no comment in a workflow or action can tell
// a scanner to look away; the CI step runs actionlint and zizmor over the same files with no in-tree
// ignore read. The first test is the verdict's repro exactly; every test here fails on round 1's code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkDocuments, loadPolicy, REPO_ROOT, repositoryInputs } from "./check.mjs";
import { localRef } from "./load.mjs";
import { resolveLocal } from "./local-actions.mjs";

const loaded = loadPolicy();
const HYGIENE = readFileSync(join(REPO_ROOT, ".github/workflows/repository-hygiene.yml"), "utf8");
const CHECKOUT_END = "          persist-credentials: false\n";
const UNSAFE_ACTION = [
  "name: setup-tools",
  "description: x",
  "runs:",
  "  using: composite",
  "  steps:",
  "    - uses: some-third-party/never-reviewed-action@main",
  "    - shell: bash",
  '      run: echo "${{ github.event.pull_request.title }}"',
  "",
].join("\n");

/** A scratch repository (git init, every file added): `files` maps a path to its text. */
function withRepo(files, body) {
  const root = mkdtempSync(join(tmpdir(), "omega-local-actions-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    execFileSync("git", ["add", "-A"], { cwd: root, env });
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const found = (root, files) => checkDocuments(files.map((file) => join(root, file)), loaded, { root }).findings.map((item) => `${item.file}:${item.rule}`).sort();
const withStep = (step) => HYGIENE.replace(CHECKOUT_END, `${CHECKOUT_END}${step}`);

test("the verdict's repro: a composite action used through `./... # zizmor: ignore[self-repository]` is read and refused", () => {
  const files = {
    ".github/workflows/repository-hygiene.yml": withStep("      - uses: ./.github/actions/setup-tools # zizmor: ignore[self-repository]\n"),
    ".github/actions/setup-tools/action.yml": UNSAFE_ACTION,
  };
  withRepo(files, (root) => {
    assert.deepEqual(found(root, [".github/workflows/repository-hygiene.yml"]), [
      ".github/actions/setup-tools/action.yml:action-not-pinned",
      ".github/actions/setup-tools/action.yml:untrusted-expression-in-run",
      "repository-hygiene.yml:action-not-pinned",
      "repository-hygiene.yml:scanner-suppression-comment",
    ]);
  });
});

test("the self-repository form `$/` passes the workflow, and the action it names is still read", () => {
  const files = {
    ".github/workflows/repository-hygiene.yml": withStep("      - uses: $/.github/actions/setup-tools\n"),
    ".github/actions/setup-tools/action.yaml": UNSAFE_ACTION,
  };
  withRepo(files, (root) => {
    assert.deepEqual(found(root, [".github/workflows/repository-hygiene.yml"]), [
      ".github/actions/setup-tools/action.yaml:action-not-pinned",
      ".github/actions/setup-tools/action.yaml:untrusted-expression-in-run",
    ], "action.yaml is read when there is no action.yml");
  });
});

test("nested local actions are followed, a cycle ends, and every rule that reads steps applies inside an action", () => {
  const outer = "name: outer\ndescription: x\nruns:\n  using: composite\n  steps:\n    - uses: $/actions/inner\n";
  const inner = [
    "name: inner",
    "description: x",
    "runs:",
    "  using: composite",
    "  steps:",
    "    - uses: $/actions/outer",
    "    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "    - shell: bash",
    "      env:",
    "        NPM_TOKEN: ${{ inputs.token }}",
    "      run: echo ok",
    "",
  ].join("\n");
  const files = { ".github/workflows/repository-hygiene.yml": withStep("      - uses: $/actions/outer\n"), "actions/outer/action.yml": outer, "actions/inner/action.yml": inner };
  withRepo(files, (root) => {
    const { files: read } = checkDocuments([join(root, ".github/workflows/repository-hygiene.yml")], loaded, { root });
    assert.equal(read.length, 3, "the workflow and each action once, despite the cycle");
    assert.deepEqual(found(root, [".github/workflows/repository-hygiene.yml"]), ["actions/inner/action.yml:checkout-persists-credentials", "actions/inner/action.yml:long-lived-publish-token"]);
  });
});

test("a local reference the policy cannot read is refused, never skipped", () => {
  const cases = {
    "$/.github/actions/missing": "has no action.yml",
    "$/../outside": "outside the repository",
    "./.github/actions/x@v1": "not a plain path",
  };
  for (const [ref, why] of Object.entries(cases)) {
    const problem = resolveLocal(REPO_ROOT, localRef(ref), { jobLevel: false, workflowsDir: ".github/workflows" }).problem;
    assert.match(problem ?? "", new RegExp(why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), ref);
  }
  assert.match(resolveLocal(REPO_ROOT, localRef("$/scripts/ci/x.yml"), { jobLevel: true, workflowsDir: ".github/workflows" }).problem, /directly in \.github\/workflows/);
  assert.equal(resolveLocal(REPO_ROOT, localRef("$/.github/workflows/ci.yml"), { jobLevel: true, workflowsDir: ".github/workflows" }).workflow, join(REPO_ROOT, ".github/workflows/ci.yml"));
  assert.equal(localRef("actions/checkout@v7"), null);
  assert.deepEqual(localRef("./a/b/"), { form: "workspace", path: "a/b" });
});

test("a local action never publishes, so a publish command cannot hide from the job that uses it", () => {
  const publishes = (run) => `name: p\ndescription: x\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: ${run}\n`;
  const files = { ".github/workflows/repository-hygiene.yml": withStep("      - uses: $/actions/release\n"), "actions/release/action.yml": publishes("pnpm --filter x publish --no-git-checks"), "actions/upload/action.yml": publishes("python -m twine upload dist/*"), "actions/plain/action.yml": publishes("npm run build") };
  withRepo(files, (root) => {
    assert.deepEqual(found(root, [".github/workflows/repository-hygiene.yml", "actions/upload/action.yml", "actions/plain/action.yml"]), ["actions/release/action.yml:publish-without-protected-environment", "actions/upload/action.yml:publish-without-protected-environment"]);
  });
});

test("a Docker action runs only a registry image pinned by digest", () => {
  const docker = (image) => `name: d\ndescription: x\nruns:\n  using: docker\n  image: ${image}\n`;
  withRepo({ "a/action.yml": docker("Dockerfile"), "b/action.yml": docker("docker://alpine:3.20"), "c/action.yml": docker(`docker://alpine@sha256:${"a".repeat(64)}`) }, (root) => {
    assert.deepEqual(found(root, ["a/action.yml", "b/action.yml", "c/action.yml"]), ["a/action.yml:unpinned-container-image", "b/action.yml:unpinned-container-image"]);
  });
});

test("the repository gate reads every tracked action, referenced or not, but not the self-test's planted ones", () => {
  withRepo({ ".github/workflows/repository-hygiene.yml": HYGIENE, "tools/unused/action.yml": UNSAFE_ACTION }, (root) => {
    const inputs = repositoryInputs(root, loaded.policy).map((file) => file.slice(root.length + 1));
    assert.deepEqual(inputs, [".github/workflows/repository-hygiene.yml", "tools/unused/action.yml"]);
    assert.deepEqual(found(root, inputs), ["tools/unused/action.yml:action-not-pinned", "tools/unused/action.yml:untrusted-expression-in-run"]);
  });
  const real = repositoryInputs(REPO_ROOT, loaded.policy).map((file) => file.slice(REPO_ROOT.length + 1));
  assert.ok(real.every((file) => !file.startsWith("scripts/ci/security/selftest/")), real.join("\n"));
});

test("no comment in a workflow or action tells ShellCheck or zizmor to look away", () => {
  const comments = ["      # shellcheck disable=SC2086\n", "      # zizmor: ignore[template-injection]\n", "      # ShellCheck Disable = SC2046\n"];
  for (const comment of comments) {
    withRepo({ ".github/workflows/repository-hygiene.yml": HYGIENE.replace("      - name: Check tracked-tree hygiene\n", `${comment}      - name: Check tracked-tree hygiene\n`) }, (root) => {
      assert.deepEqual(found(root, [".github/workflows/repository-hygiene.yml"]), ["repository-hygiene.yml:scanner-suppression-comment"], comment);
    });
  }
  const action = UNSAFE_ACTION.replace("    - uses: some-third-party/never-reviewed-action@main\n", "").replace('      run: echo "${{ github.event.pull_request.title }}"', "      run: echo ok # zizmor: ignore[template-injection]");
  withRepo({ "a/action.yml": action }, (root) => assert.deepEqual(found(root, ["a/action.yml"]), ["a/action.yml:scanner-suppression-comment"]));
});

test("CI runs actionlint and zizmor over the policy's files with no in-tree setting read (stand-in binaries)", async () => {
  const { workflowScan } = await import("../security/workflow-scan.mjs");
  const dir = mkdtempSync(join(tmpdir(), "omega-workflow-scan-"));
  try {
    const log = join(dir, "log.txt");
    for (const name of ["actionlint", "zizmor"]) {
      // Records its arguments, and for actionlint what its -config-file holds; reports nothing.
      writeFileSync(join(dir, name), [
        "#!/bin/sh",
        `echo "${name}: $*" >> "${log}"`,
        'prev=""; for a in "$@"; do if [ "$prev" = "-config-file" ]; then echo "config-lines: $(grep -vc "^#" "$a")" >> "' + log + '"; fi; prev="$a"; done',
        'echo "[]"',
        "",
      ].join("\n"));
      chmodSync(join(dir, name), 0o755);
    }
    const tools = { actionlint: join(dir, "actionlint"), zizmor: join(dir, "zizmor"), shellcheck: "/bin/false" };
    const files = {
      ".github/workflows/repository-hygiene.yml": withStep("      - uses: $/.github/actions/setup-tools\n"),
      ".github/actions/setup-tools/action.yml": UNSAFE_ACTION,
      ".github/actionlint.yaml": "paths:\n  .github/workflows/**/*.yml:\n    ignore: ['.*']\n",
      ".github/dependabot.yml": "version: 2\nupdates: []\n",
    };
    withRepo(files, (root) => {
      const { inputs } = workflowScan(tools, root, loaded);
      assert.deepEqual(inputs, { workflows: [".github/workflows/repository-hygiene.yml"], actions: [".github/actions/setup-tools/action.yml"], other: [".github/dependabot.yml"] });
    });
    const lines = readFileSync(log, "utf8").split("\n");
    const zizmor = lines.find((line) => line.startsWith("zizmor: "));
    assert.match(zizmor, /--no-ignores/);
    assert.match(zizmor, /\.github\/actions\/setup-tools\/action\.yml/);
    assert.ok(!/ \.github\/workflows( |$)/.test(zizmor), "zizmor gets explicit files, never a directory");
    assert.match(lines.find((line) => line.startsWith("actionlint: ")), /-config-file \S+ -shellcheck \/bin\/false -pyflakes= /);
    assert.ok(lines.includes("config-lines: 0"), "the kit's actionlint config holds no directive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
