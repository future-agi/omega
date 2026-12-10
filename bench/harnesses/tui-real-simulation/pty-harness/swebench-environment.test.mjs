import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SWEBENCH_HARNESS_COMMIT,
  SWEBENCH_PYTHON_SPECS_SHA256,
  cleanupSWEbenchDisposables,
  captureSWEbenchCandidateArtifact,
  detectSWEbenchPythonMetadata,
  makeSWEbenchEnvironmentPlan,
  normalizeSWEbenchMetadata,
  provisionSWEbenchEnvironment,
  reconstructLegacySWEbenchCandidateArtifact,
  SWEBENCH_SETUP_TMPFS,
  copySWEbenchEvaluationEnvironment,
  createSWEbenchEvaluationTemplate,
  prepareSWEbenchEvaluationRepository,
  swebenchChildEnvironment,
  swebenchContainerRunArgs,
  swebenchContainerShellArgs,
  swebenchPreInstallExecSteps,
  swebenchHiddenEvaluationDockerArgs,
  swebenchHiddenPreparationDockerArgs,
  swebenchOfflineEvaluationInstallCommand,
  swebenchDockerReadiness,
  swebenchLeaseArgs,
  swebenchLeaseScope,
  reapSWEbenchContainers,
  SWEBENCH_LEASE_LABEL,
} from "./swebench-environment.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed: ${result.stderr}`);
  return String(result.stdout ?? "").trim();
}

function makeTask(overrides = {}) {
  return {
    id: "swebench-example__project-1",
    family: "swe-bench",
    category: "coding",
    swebench: {
      instanceId: "example__project-1",
      repo: "example/project",
      baseCommit: "1111111111111111111111111111111111111111",
      environmentSetupCommit: "2222222222222222222222222222222222222222",
      version: "4.2",
      failToPass: ["tests/test_regression.py::test_case"],
      testPatch: "diff --git a/tests/test_regression.py b/tests/test_regression.py\n",
      ...overrides,
    },
  };
}

function initializeEvaluationFixture(root) {
  const workspace = resolve(root, "workspace");
  const repo = resolve(workspace, "agent-repo");
  run("git", ["init", repo]);
  run("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  run("git", ["-C", repo, "config", "user.name", "Test"]);
  mkdirSync(resolve(repo, "tests"), { recursive: true });
  writeFileSync(resolve(repo, ".gitignore"), [
    ".omega/",
    ".swebench-env/",
    "generated/",
    "model-only.txt",
    "__pycache__/",
    "",
  ].join("\n"));
  writeFileSync(resolve(repo, "setup.py"), "print('base setup')\n");
  writeFileSync(resolve(repo, "tests", "test_deleted.py"), "DELETE_BASE = True\n");
  writeFileSync(resolve(repo, "tests", "test_existing.py"), "BASE = True\n");
  run("git", ["-C", repo, "add", "."]);
  run("git", ["-C", repo, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", repo, "rev-parse", "HEAD"]);

  mkdirSync(resolve(repo, "generated"), { recursive: true });
  writeFileSync(resolve(repo, "generated", "_version.py"), "VERSION = 'trusted'\n");
  writeFileSync(resolve(repo, "generated", "tool"), "#!/bin/sh\nexit 0\n");
  chmodSync(resolve(repo, "generated", "tool"), 0o755);
  symlinkSync("_version.py", resolve(repo, "generated", "version-link"));
  writeFileSync(resolve(repo, "setup-output.txt"), "trusted setup output\n");
  mkdirSync(resolve(repo, ".omega"), { recursive: true });
  writeFileSync(resolve(repo, ".omega", "setup-state.json"), "{}\n");
  mkdirSync(resolve(repo, ".swebench-env", "bin"), { recursive: true });
  writeFileSync(resolve(repo, ".swebench-env", "bin", "python"), "private env\n");
  mkdirSync(resolve(repo, "__pycache__"), { recursive: true });
  writeFileSync(resolve(repo, "__pycache__", "setup.pyc"), "cache\n");

  const privateDir = resolve(root, "private");
  const bundlePath = resolve(privateDir, "evaluation-template.bundle");
  const evaluationTemplate = createSWEbenchEvaluationTemplate(repo, bundlePath, baseCommit);
  const paths = {
    workspace,
    repoPath: repo,
    fixtureDirectory: privateDir,
    evaluationTemplatePath: bundlePath,
    evaluationRepoPath: resolve(privateDir, "evaluation-repo"),
    evaluationEnvironmentTemplatePath: resolve(privateDir, "evaluation-env-template"),
    evaluationEnvironmentPath: resolve(privateDir, "evaluation-env"),
  };
  mkdirSync(paths.evaluationEnvironmentTemplatePath, { recursive: true });
  writeFileSync(resolve(paths.evaluationEnvironmentTemplatePath, "sentinel.txt"), "trusted env\n");
  return { baseCommit, evaluationTemplate, paths, repo };
}

function patchFromBase(root, sourceRepo, baseCommit, edit) {
  const patchRepo = resolve(root, `patch-${Math.random().toString(16).slice(2)}`);
  run("git", ["clone", "--quiet", "--no-hardlinks", sourceRepo, patchRepo]);
  run("git", ["-C", patchRepo, "checkout", "--quiet", "--detach", baseCommit]);
  edit(patchRepo);
  run("git", ["-C", patchRepo, "add", "--all"]);
  return `${run("git", ["-C", patchRepo, "diff", "--cached", "--binary", baseCommit])}\n`;
}

test("normalizes TestSpec-compatible metadata and plans an isolated command context", () => {
  const task = makeTask();
  const metadata = normalizeSWEbenchMetadata(task);
  assert.deepEqual(metadata, {
    instanceId: "example__project-1",
    repo: "example/project",
    baseCommit: "1111111111111111111111111111111111111111",
    environmentSetupCommit: "2222222222222222222222222222222222222222",
    version: "4.2",
    failToPass: ["tests/test_regression.py::test_case"],
    passToPass: [],
  });

  const plan = makeSWEbenchEnvironmentPlan(task, "/tmp/swebench-plan");
  assert.equal(plan.setupStrategy, "official-testspec-pinned");
  assert.equal(plan.officialSpecSource.commit, SWEBENCH_HARNESS_COMMIT);
  assert.equal(plan.officialSpecSource.sha256, SWEBENCH_PYTHON_SPECS_SHA256);
  assert.equal(plan.dependencySourceCommit, metadata.environmentSetupCommit);
  assert.equal(plan.testDirectiveSource, "test-patch");
  assert.deepEqual(plan.testDirectives, ["tests/test_regression.py"]);
  assert.equal(plan.runEnvironment.PYTHONPATH, null);
  assert.equal(plan.runEnvironment.PYTHONNOUSERSITE, "1");
  assert.equal(plan.runEnvironment.SETUPTOOLS_SCM_PRETEND_VERSION, "4.2");
  assert.match(plan.checkoutCommands[2].display, /fetch.*--no-tags.*--depth=1.*111111/);
  assert.ok(plan.checkoutCommands.some((command) => command.args.includes("remote") && command.args.includes("remove")));
  assert.doesNotMatch(plan.checkoutCommands[2].display, /\bmain\b|\bmaster\b|--all/);
});

test("rejects abbreviated commits before checkout", () => {
  assert.throws(
    () => makeSWEbenchEnvironmentPlan(makeTask({ baseCommit: "1111111" }), "/tmp/swebench-short-commit"),
    /full 40-character commit/,
  );
});

test("dry run writes the planned command context without provisioning", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-dry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = provisionSWEbenchEnvironment(makeTask(), root, { dryRun: true });
  assert.equal(context.status, "dry-run");
  assert.equal(context.commandLog.length, 0);
  assert.equal(context.commandContext.environment.PYTHONPATH, null);
  assert.equal(context.commandContext.environment.PYTHONNOUSERSITE, "1");
  assert.deepEqual(JSON.parse(readFileSync(context.paths.commandContextPath, "utf8")), context);
});

test("exact checkout retains neither the remote nor future refs", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "source");
  run("git", ["init", source]);
  run("git", ["-C", source, "config", "user.email", "test@example.com"]);
  run("git", ["-C", source, "config", "user.name", "Test"]);
  writeFileSync(resolve(source, "state.txt"), "base\n");
  run("git", ["-C", source, "add", "state.txt"]);
  run("git", ["-C", source, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);
  writeFileSync(resolve(source, "state.txt"), "future\n");
  run("git", ["-C", source, "commit", "-am", "future"]);
  const futureCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);
  run("git", ["-C", source, "tag", "future-release"]);

  const workspace = resolve(root, "workspace");
  const task = makeTask({
    baseCommit,
    environmentSetupCommit: futureCommit,
    version: "4.2",
  });
  const context = provisionSWEbenchEnvironment(task, workspace, {
    repositoryUrl: source,
    skipEnvironmentSetup: true,
    officialSpec: {
      spec: { python: "3.9", packages: "requirements.txt", install: "python -m pip install -e .", test_cmd: "pytest -rA" },
      requirementPaths: ["requirements.txt"],
      environmentYmlPaths: [],
    },
  });

  assert.equal(context.status, "ready", context.error);
  assert.equal(context.checkout.head, baseCommit);
  assert.deepEqual(context.checkout.remotes, []);
  assert.deepEqual(context.checkout.refs, []);
  assert.equal(readFileSync(resolve(context.paths.repoPath, "state.txt"), "utf8"), "base\n");
  const futureLookup = spawnSync("git", ["-C", context.paths.repoPath, "cat-file", "-e", `${futureCommit}^{commit}`]);
  assert.notEqual(futureLookup.status, 0);
  assert.equal(context.dependencySourceCommit, futureCommit);
  assert.equal(context.commandContext.test, "pytest -rA 'tests/test_regression.py'");
  assert.ok(context.commandLog.some((entry) => /remote.*remove.*origin/.test(entry.command)));
});

test("uses upstream test-patch directives and valid Django fallback labels", () => {
  const canonical = makeSWEbenchEnvironmentPlan(makeTask({
    repo: "django/django",
    failToPass: ["test_m2m (schema.tests.SchemaTests)"],
    testPatch: [
      "diff --git a/tests/schema/tests.py b/tests/schema/tests.py",
      "diff --git a/docs/schema.txt b/docs/schema.txt",
      "",
    ].join("\n"),
  }), "/tmp/swebench-django-canonical");
  assert.equal(canonical.testDirectiveSource, "test-patch");
  assert.deepEqual(canonical.testDirectives, ["schema.tests"]);
  assert.doesNotMatch(JSON.stringify(canonical), /docs\/schema\.txt/);

  const selected = makeSWEbenchEnvironmentPlan(makeTask({
    repo: "django/django",
    failToPass: [
      "test_m2m (schema.tests.SchemaTests)",
      "This descriptive test output is not a runnable label.",
    ],
    testPatch: undefined,
  }), "/tmp/swebench-django-selected");
  assert.equal(selected.testDirectiveSource, "fail-to-pass-fallback");
  assert.deepEqual(selected.testDirectives, ["schema.tests.SchemaTests.test_m2m"]);
});

test("fallback Python metadata detection prefers exact repository declarations without executing setup code", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-python-metadata-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(resolve(root, "runtime.txt"), "python-3.6.15\n");
  writeFileSync(resolve(root, "pyproject.toml"), '[project]\nrequires-python = ">=3.8,<3.12"\n');
  writeFileSync(resolve(root, "setup.py"), "raise RuntimeError('must not execute')\n");

  assert.deepEqual(detectSWEbenchPythonMetadata(root), {
    version: "3.6",
    source: "runtime.txt",
    constraint: "python-3.6.15",
  });

  rmSync(resolve(root, "runtime.txt"));
  assert.deepEqual(detectSWEbenchPythonMetadata(root), {
    version: "3.8",
    source: "pyproject.toml",
    constraint: ">=3.8,<3.12",
  });
  assert.equal(
    makeSWEbenchEnvironmentPlan(makeTask({ version: undefined }), resolve(root, "workspace")).setupStrategy,
    "isolated-python-fallback",
  );
});

test("metadata-free TestSpec fallback builds the declared Python and validates development headers before install", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-native-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "source");
  run("git", ["init", source]);
  run("git", ["-C", source, "config", "user.email", "test@example.com"]);
  run("git", ["-C", source, "config", "user.name", "Test"]);
  writeFileSync(resolve(source, "runtime.txt"), "3.6\n");
  writeFileSync(resolve(source, "setup.py"), [
    "from setuptools import setup",
    "setup(name='legacy-native-fixture', install_requires=['typed-ast<1.4'])",
    "",
  ].join("\n"));
  run("git", ["-C", source, "add", "."]);
  run("git", ["-C", source, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);

  const calls = resolve(root, "environment-calls.log");
  const fakeConda = resolve(root, "conda");
  writeFileSync(fakeConda, [
    "#!/bin/sh",
    `printf 'CONDA %s\\n' "$*" >> '${calls}'`,
    `printf 'SCM=%s\\n' "\${SETUPTOOLS_SCM_PRETEND_VERSION-unset}" >> '${calls}'`,
    "if [ \"$1\" = \"--version\" ]; then echo 'conda 24.1'; exit 0; fi",
    "prefix=''",
    "previous=''",
    "for argument in \"$@\"; do",
    "  if [ \"$previous\" = \"--prefix\" ]; then prefix=\"$argument\"; fi",
    "  previous=\"$argument\"",
    "done",
    "mkdir -p \"$prefix/bin\" \"$prefix/include/python3.6m\"",
    "touch \"$prefix/include/python3.6m/Python.h\"",
    "cat > \"$prefix/bin/python\" <<'PYTHON'",
    "#!/bin/sh",
    `printf 'PYTHON %s\\n' "$*" >> '${calls}'`,
    "if [ \"$1\" = \"-c\" ]; then",
    "  printf '{\"expected\":\"%s\",\"actual\":\"3.6\",\"source\":\"%s\",\"pythonHeaderExists\":true}\\n' \"$3\" \"$4\"",
    "fi",
    "exit 0",
    "PYTHON",
    "chmod +x \"$prefix/bin/python\"",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(fakeConda, 0o755);

  const task = makeTask({
    baseCommit,
    environmentSetupCommit: baseCommit,
    version: undefined,
    testPatch: undefined,
  });
  const previousPretendVersion = process.env.SETUPTOOLS_SCM_PRETEND_VERSION;
  process.env.SETUPTOOLS_SCM_PRETEND_VERSION = "999.0-host-contamination";
  let context;
  try {
    context = provisionSWEbenchEnvironment(task, resolve(root, "workspace"), {
      condaCommand: fakeConda,
      rawFileBaseUrl: pathToFileURL(resolve(root, "raw")).href,
      repositoryUrl: source,
    });
  } finally {
    if (previousPretendVersion === undefined) delete process.env.SETUPTOOLS_SCM_PRETEND_VERSION;
    else process.env.SETUPTOOLS_SCM_PRETEND_VERSION = previousPretendVersion;
  }

  assert.equal(context.status, "ready", context.error);
  assert.equal(context.setup.mode, "isolated-conda-fallback");
  assert.equal(context.setup.pythonVersion, "3.6");
  assert.deepEqual(context.setup.pythonMetadata, {
    version: "3.6",
    source: "runtime.txt",
    constraint: "3.6",
  });
  const logged = readFileSync(calls, "utf8");
  assert.match(logged, /CONDA create --channel conda-forge .*python=3\.6/);
  assert.match(logged, /PYTHON -c .*pythonHeader.* 3\.6 runtime\.txt/);
  assert.match(logged, /PYTHON -m pip install -e \./);
  assert.doesNotMatch(logged, /999\.0-host-contamination/);
  assert.match(logged, /SCM=unset/);
  assert.ok(logged.indexOf("pythonHeader") < logged.indexOf("pip install -e ."));
});

test("fallback fails with selected-version and Python.h evidence before dependency installation", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-python-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "source");
  run("git", ["init", source]);
  run("git", ["-C", source, "config", "user.email", "test@example.com"]);
  run("git", ["-C", source, "config", "user.name", "Test"]);
  writeFileSync(resolve(source, "runtime.txt"), "3.6\n");
  writeFileSync(resolve(source, "setup.py"), "raise RuntimeError('installation must not run')\n");
  run("git", ["-C", source, "add", "."]);
  run("git", ["-C", source, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);

  const fakePython = resolve(root, "python3.6");
  writeFileSync(fakePython, [
    "#!/bin/sh",
    "if [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then",
    "  mkdir -p \"$3/bin\"",
    "  cp \"$0\" \"$3/bin/python\"",
    "  chmod +x \"$3/bin/python\"",
    "  exit 0",
    "fi",
    "printf '{\"expected\":\"3.6\",\"actual\":\"3.11\",\"source\":\"runtime.txt\",\"pythonHeader\":\"/usr/include/python3.11/Python.h\",\"pythonHeaderExists\":false}\\n' >&2",
    "printf 'SWE-bench interpreter is incompatible: expected Python 3.6 from runtime.txt, found 3.11; Python development header is missing: /usr/include/python3.11/Python.h.\\n' >&2",
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(fakePython, 0o755);

  const context = provisionSWEbenchEnvironment(makeTask({
    baseCommit,
    environmentSetupCommit: baseCommit,
    version: undefined,
    testPatch: undefined,
  }), resolve(root, "workspace"), {
    condaCommand: null,
    pythonCommand: fakePython,
    repositoryUrl: source,
  });

  assert.equal(context.status, "failed");
  assert.match(context.error, /expected Python 3\.6 from runtime\.txt, found 3\.11/);
  assert.match(context.error, /Python development header is missing: \/usr\/include\/python3\.11\/Python\.h/);
  assert.doesNotMatch(context.error, /installation must not run/);
  assert.equal(context.commandLog.some((entry) => /pip.*install/.test(entry.command)), false);
});

test("venv fallback mirrors recursive requirements and installs every TestSpec dependency", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "source");
  run("git", ["init", source]);
  run("git", ["-C", source, "config", "user.email", "test@example.com"]);
  run("git", ["-C", source, "config", "user.name", "Test"]);
  writeFileSync(resolve(source, "setup.py"), "from setuptools import setup\nsetup(name='fixture')\n");
  run("git", ["-C", source, "add", "setup.py"]);
  run("git", ["-C", source, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);

  const rawRoot = resolve(root, "raw");
  const rawCommitRoot = resolve(rawRoot, "example", "project", baseCommit);
  mkdirSync(resolve(rawCommitRoot, "requirements"), { recursive: true });
  mkdirSync(resolve(rawCommitRoot, "shared"), { recursive: true });
  writeFileSync(resolve(rawCommitRoot, "requirements", "dev.txt"), [
    "-r ../shared/base.txt",
    "-e .[test]",
    ".[test]",
    "types-pkg_resources==1.0",
    "top-level==1",
    "",
  ].join("\n"));
  writeFileSync(resolve(rawCommitRoot, "shared", "base.txt"), "nested-package==2\n");

  const fakeLog = resolve(root, "fake-python.log");
  const fakePython = resolve(root, "python3.9");
  writeFileSync(fakePython, [
    "#!/bin/sh",
    `printf 'PYTHONPATH=%s ARGS=' "\${PYTHONPATH-unset}" >> '${fakeLog}'`,
    `printf '%s ' "$@" >> '${fakeLog}'`,
    `printf '\\n' >> '${fakeLog}'`,
    "if [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then",
    "  mkdir -p \"$3/bin\"",
    "  cp \"$0\" \"$3/bin/python\"",
    "  chmod +x \"$3/bin/python\"",
    "fi",
    "if [ \"$1\" = \"-c\" ]; then printf '3.9\\n'; fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(fakePython, 0o755);

  const task = makeTask({
    baseCommit,
    environmentSetupCommit: baseCommit,
  });
  const officialSpec = {
    spec: {
      python: "3.9",
      packages: "requirements.txt",
      pip_packages: ["wheel==1"],
      pre_install: [
        "test -z \"${PYTHONPATH+x}\"",
        "test \"$SETUPTOOLS_SCM_PRETEND_VERSION\" = '4.2'",
        "printf '\\n# TestSpec setup\\n' >> setup.py",
      ],
      install: "python -m pip install -e .",
      eval_commands: ["export LANG=en_US.UTF-8"],
      test_cmd: "pytest -rA",
    },
    requirementPaths: ["requirements/dev.txt"],
    environmentYmlPaths: [],
  };
  const previousPythonPath = process.env.PYTHONPATH;
  const previousPretendVersion = process.env.SETUPTOOLS_SCM_PRETEND_VERSION;
  process.env.PYTHONPATH = "/host/contamination";
  process.env.SETUPTOOLS_SCM_PRETEND_VERSION = "999.0-host-contamination";
  let context;
  try {
    context = provisionSWEbenchEnvironment(task, resolve(root, "workspace"), {
      condaCommand: null,
      officialSpec,
      pythonCommand: fakePython,
      rawFileBaseUrl: pathToFileURL(rawRoot).href,
      repositoryUrl: source,
    });
  } finally {
    if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = previousPythonPath;
    if (previousPretendVersion === undefined) delete process.env.SETUPTOOLS_SCM_PRETEND_VERSION;
    else process.env.SETUPTOOLS_SCM_PRETEND_VERSION = previousPretendVersion;
  }

  assert.equal(context.status, "ready", context.error);
  assert.equal(context.setup.mode, "official-testspec-venv-fallback");
  assert.equal(context.setup.repository.sourceCommit, baseCommit);
  assert.equal(context.setup.repository.committed, true);
  assert.notEqual(context.setup.repository.head, baseCommit);
  assert.equal(context.setup.evaluationTemplate.kind, "swebench-evaluation-template/v1");
  assert.equal(context.setup.evaluationTemplate.baseline, context.setup.repository.head);
  assert.equal(context.setup.evaluationTemplate.sourceBaseCommit, baseCommit);
  assert.equal(existsSync(context.paths.evaluationTemplatePath), true);
  assert.equal(run("git", ["-C", context.paths.repoPath, "rev-parse", "HEAD^"]), baseCommit);
  assert.equal(run("git", ["-C", context.paths.repoPath, "status", "--short", "--untracked-files=no"]), "");
  assert.deepEqual(context.setup.testDirectives, ["tests/test_regression.py"]);
  assert.equal(context.commandContext.test, "export LANG=en_US.UTF-8; pytest -rA 'tests/test_regression.py'");
  assert.equal(context.commandContext.environment.SETUPTOOLS_SCM_PRETEND_VERSION, "4.2");
  assert.match(context.commandContext.activate, /SETUPTOOLS_SCM_PRETEND_VERSION='4\.2'/);
  const requirementsRoot = resolve(context.paths.fixtureDirectory, "requirements");
  const cleaned = readFileSync(resolve(requirementsRoot, "requirements", "dev.txt"), "utf8");
  assert.doesNotMatch(cleaned, /-e \.|\.\[test\]/);
  assert.match(cleaned, /types-setuptools/);
  assert.equal(readFileSync(resolve(requirementsRoot, "shared", "base.txt"), "utf8"), "nested-package==2\n");
  const fakeCalls = readFileSync(fakeLog, "utf8");
  assert.doesNotMatch(fakeCalls, /\/host\/contamination/);
  assert.match(fakeCalls, /-m pip install -r .*requirements\/dev\.txt/);
  assert.match(fakeCalls, /-m pip install wheel==1/);
  assert.match(fakeCalls, /-m pip install -e \. /);

  const plain = provisionSWEbenchEnvironment(task, resolve(root, "plain-workspace"), {
    condaCommand: null,
    officialSpec: {
      ...officialSpec,
      spec: { ...officialSpec.spec, packages: "pytest 'pluggy<2'", pip_packages: [] },
    },
    pythonCommand: fakePython,
    repositoryUrl: source,
  });
  assert.equal(plain.status, "ready", plain.error);
  assert.match(readFileSync(fakeLog, "utf8"), /-m pip install pytest pluggy<2/);
});

test("child environment clears host Python import context", () => {
  const task = makeTask();
  const context = provisionSWEbenchEnvironment(task, "/tmp/swebench-child-env", { dryRun: true });
  context.status = "ready";
  const env = swebenchChildEnvironment(context, { PATH: "/host/bin", PYTHONPATH: "/host/python" });
  assert.equal(Object.hasOwn(env, "PYTHONPATH"), false);
  assert.equal(env.PYTHONNOUSERSITE, "1");
  assert.equal(env.SETUPTOOLS_SCM_PRETEND_VERSION, "4.2");
  assert.match(env.PATH, /^\/tmp\/swebench-child-env\/\.tui-sim-fixture\/swebench\/env\/bin:/);
  assert.equal(env.OMEGA_SWEBENCH_COMMAND_CONTEXT, context.paths.commandContextPath);
});

test("container setup preserves the injected venv PATH with a non-login shell", () => {
  assert.equal(SWEBENCH_SETUP_TMPFS, "/tmp:rw,nosuid,nodev,size=4g");
  assert.deepEqual(swebenchContainerShellArgs("python -m pip install -e ."), [
    "-c",
    "python -m pip install -e .",
  ]);
  const context = provisionSWEbenchEnvironment(makeTask(), "/tmp/swebench-container-git", {
    dryRun: true,
    containerImage: "fixture-image",
  });
  assert.deepEqual({
    count: context.modelSandboxEnvironment.GIT_CONFIG_COUNT,
    key: context.modelSandboxEnvironment.GIT_CONFIG_KEY_0,
    value: context.modelSandboxEnvironment.GIT_CONFIG_VALUE_0,
  }, {
    count: "1",
    key: "safe.directory",
    value: "/workspace",
  });
  assert.equal(context.modelSandboxEnvironment.SETUPTOOLS_SCM_PRETEND_VERSION, "4.2");
});

test("evaluation environment copies preserve relative Conda interpreter symlinks", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-eval-env-"));
  try {
    const source = resolve(root, "source");
    const destination = resolve(root, "destination");
    mkdirSync(resolve(source, "bin"), { recursive: true });
    writeFileSync(resolve(source, "bin", "python3.9"), "fixture-python\n");
    symlinkSync("python3.9", resolve(source, "bin", "python"));

    copySWEbenchEvaluationEnvironment(source, destination);

    assert.equal(readlinkSync(resolve(destination, "bin", "python")), "python3.9");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("private evaluation template snapshots trusted setup artifacts and excludes harness state", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-template-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = initializeEvaluationFixture(root);
  const { artifactPaths } = fixture.evaluationTemplate;

  assert.deepEqual(artifactPaths, [
    "generated/_version.py",
    "generated/tool",
    "generated/version-link",
    "setup-output.txt",
  ]);
  assert.equal(statSync(fixture.paths.evaluationTemplatePath).mode & 0o777, 0o444);

  const inspection = resolve(root, "inspection");
  run("git", [
    "clone",
    "--quiet",
    "--branch",
    fixture.evaluationTemplate.ref.replace(/^refs\/heads\//, ""),
    fixture.paths.evaluationTemplatePath,
    inspection,
  ]);
  assert.equal(readFileSync(resolve(inspection, "generated", "_version.py"), "utf8"), "VERSION = 'trusted'\n");
  assert.equal(readlinkSync(resolve(inspection, "generated", "version-link")), "_version.py");
  assert.notEqual(statSync(resolve(inspection, "generated", "tool")).mode & 0o111, 0);
  assert.equal(readFileSync(resolve(inspection, "setup-output.txt"), "utf8"), "trusted setup output\n");
  assert.equal(existsSync(resolve(inspection, ".omega")), false);
  assert.equal(existsSync(resolve(inspection, ".swebench-env")), false);
  assert.equal(existsSync(resolve(inspection, "__pycache__")), false);
  assert.equal(
    run("git", ["-C", inspection, "rev-parse", "HEAD^"]),
    fixture.evaluationTemplate.baseSnapshot,
  );
  assert.equal(
    run("git", ["-C", inspection, "rev-parse", `${fixture.evaluationTemplate.baseSnapshot}^{tree}`]),
    run("git", ["-C", fixture.repo, "rev-parse", `${fixture.baseCommit}^{tree}`]),
  );
});

test("private evaluation bundle is self-contained when the source checkout is shallow", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-shallow-template-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = resolve(root, "upstream");
  run("git", ["init", upstream]);
  run("git", ["-C", upstream, "config", "user.email", "test@example.com"]);
  run("git", ["-C", upstream, "config", "user.name", "Test"]);
  writeFileSync(resolve(upstream, "state.txt"), "parent\n");
  run("git", ["-C", upstream, "add", "state.txt"]);
  run("git", ["-C", upstream, "commit", "-m", "parent"]);
  writeFileSync(resolve(upstream, "state.txt"), "base\n");
  run("git", ["-C", upstream, "commit", "-am", "base"]);
  const baseCommit = run("git", ["-C", upstream, "rev-parse", "HEAD"]);

  const shallow = resolve(root, "shallow");
  run("git", ["clone", "--quiet", "--depth=1", pathToFileURL(upstream).href, shallow]);
  assert.equal(existsSync(resolve(shallow, ".git", "shallow")), true);
  writeFileSync(resolve(shallow, "generated.txt"), "trusted\n");
  const bundle = resolve(root, "private", "evaluation-template.bundle");
  const template = createSWEbenchEvaluationTemplate(shallow, bundle, baseCommit, baseCommit);

  const inspection = resolve(root, "inspection");
  run("git", [
    "clone",
    "--quiet",
    "--branch",
    template.ref.replace(/^refs\/heads\//, ""),
    bundle,
    inspection,
  ]);
  assert.equal(readFileSync(resolve(inspection, "state.txt"), "utf8"), "base\n");
  assert.equal(readFileSync(resolve(inspection, "generated.txt"), "utf8"), "trusted\n");
  assert.equal(run("git", ["-C", inspection, "rev-parse", "HEAD^"]), template.baseSnapshot);
});

test("evaluation installs before hidden tests and canonicalizes existing and new test paths", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-semantics-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = initializeEvaluationFixture(root);
  const hiddenTestPatch = patchFromBase(root, fixture.repo, fixture.baseCommit, (repo) => {
    writeFileSync(resolve(repo, "tests", "test_existing.py"), [
      "BASE = True",
      "OFFICIAL_EXISTING = True",
      "",
    ].join("\n"));
    writeFileSync(resolve(repo, "tests", "test_deleted.py"), "OFFICIAL_DELETED = True\n");
    writeFileSync(resolve(repo, "tests", "test_new_staged.py"), "OFFICIAL_STAGED = True\n");
    writeFileSync(resolve(repo, "tests", "test_new_untracked.py"), "OFFICIAL_UNTRACKED = True\n");
  });

  writeFileSync(resolve(fixture.repo, "tests", "test_existing.py"), [
    "BASE = True",
    "CANDIDATE_POISON = True",
    "",
  ].join("\n"));
  rmSync(resolve(fixture.repo, "tests", "test_deleted.py"));
  writeFileSync(resolve(fixture.repo, "tests", "test_new_staged.py"), "CANDIDATE_STAGED = True\n");
  run("git", ["-C", fixture.repo, "add", "tests/test_new_staged.py"]);
  writeFileSync(resolve(fixture.repo, "tests", "test_new_untracked.py"), "CANDIDATE_UNTRACKED = True\n");
  writeFileSync(resolve(fixture.repo, "candidate-new.py"), "CANDIDATE_NEW = True\n");
  writeFileSync(resolve(fixture.repo, "generated", "_version.py"), "VERSION = 'candidate'\n");
  rmSync(resolve(fixture.repo, "generated", "version-link"));
  writeFileSync(resolve(fixture.repo, "setup-output.txt"), "candidate setup output\n");
  writeFileSync(resolve(fixture.repo, "model-only.txt"), "candidate ignored output\n");
  writeFileSync(resolve(fixture.repo, ".omega", "candidate.json"), "{}\n");
  writeFileSync(resolve(fixture.repo, ".swebench-env", "candidate.txt"), "candidate env\n");
  run("git", ["-C", fixture.repo, "add", "--force", ".omega/candidate.json", ".swebench-env/candidate.txt"]);

  const task = makeTask({
    baseCommit: fixture.baseCommit,
    environmentSetupCommit: fixture.baseCommit,
    testPatch: hiddenTestPatch,
  });
  const context = {
    metadata: { baseCommit: fixture.baseCommit, version: "4.2" },
    paths: fixture.paths,
    setup: {
      repository: { head: fixture.baseCommit },
      evaluationTemplate: fixture.evaluationTemplate,
      installCommand: "python setup.py develop",
    },
  };
  let installCalls = 0;
  const candidateArtifactPath = resolve(root, "artifacts", "candidate.patch");
  const prepared = prepareSWEbenchEvaluationRepository(task, context, {
    candidateArtifactPath,
    runPreparation(_context, command) {
      installCalls += 1;
      assert.equal(command, "python setup.py develop");
      const evaluation = fixture.paths.evaluationRepoPath;
      assert.match(readFileSync(resolve(evaluation, "tests", "test_existing.py"), "utf8"), /CANDIDATE_POISON/);
      assert.doesNotMatch(readFileSync(resolve(evaluation, "tests", "test_existing.py"), "utf8"), /OFFICIAL_EXISTING/);
      assert.equal(existsSync(resolve(evaluation, "tests", "test_deleted.py")), false);
      assert.equal(readFileSync(resolve(evaluation, "tests", "test_new_staged.py"), "utf8"), "CANDIDATE_STAGED = True\n");
      assert.equal(readFileSync(resolve(evaluation, "tests", "test_new_untracked.py"), "utf8"), "CANDIDATE_UNTRACKED = True\n");
      writeFileSync(resolve(evaluation, "tests", "test_existing.py"), "INSTALL_POISON = True\n");
      writeFileSync(resolve(evaluation, "tests", "test_new_staged.py"), "INSTALL_POISON = True\n");
      return { status: 0, signal: null, stdout: "", stderr: "" };
    },
  });

  assert.equal(prepared.ready, true);
  assert.equal(installCalls, 1);
  assert.equal(prepared.candidateArtifact.path, candidateArtifactPath);
  assert.equal(prepared.candidateArtifact.empty, false);
  assert.equal(existsSync(prepared.candidateArtifact.receiptPath), true);
  const candidatePatch = readFileSync(candidateArtifactPath, "utf8");
  assert.match(candidatePatch, /CANDIDATE_POISON/);
  assert.match(candidatePatch, /candidate-new\.py/);
  assert.doesNotMatch(candidatePatch, /OFFICIAL_EXISTING|OFFICIAL_DELETED|OFFICIAL_STAGED|OFFICIAL_UNTRACKED/);
  assert.deepEqual(prepared.hiddenPaths.sort(), [
    "tests/test_deleted.py",
    "tests/test_existing.py",
    "tests/test_new_staged.py",
    "tests/test_new_untracked.py",
  ]);
  const evaluation = fixture.paths.evaluationRepoPath;
  assert.equal(readFileSync(resolve(evaluation, "tests", "test_deleted.py"), "utf8"), "OFFICIAL_DELETED = True\n");
  assert.equal(readFileSync(resolve(evaluation, "tests", "test_existing.py"), "utf8"), "BASE = True\nOFFICIAL_EXISTING = True\n");
  assert.equal(readFileSync(resolve(evaluation, "tests", "test_new_staged.py"), "utf8"), "OFFICIAL_STAGED = True\n");
  assert.equal(readFileSync(resolve(evaluation, "tests", "test_new_untracked.py"), "utf8"), "OFFICIAL_UNTRACKED = True\n");
  assert.equal(readFileSync(resolve(evaluation, "generated", "_version.py"), "utf8"), "VERSION = 'trusted'\n");
  assert.equal(readlinkSync(resolve(evaluation, "generated", "version-link")), "_version.py");
  assert.equal(readFileSync(resolve(evaluation, "setup-output.txt"), "utf8"), "trusted setup output\n");
  assert.equal(readFileSync(resolve(evaluation, "candidate-new.py"), "utf8"), "CANDIDATE_NEW = True\n");
  assert.equal(existsSync(resolve(evaluation, "model-only.txt")), false);
  assert.equal(existsSync(resolve(evaluation, ".omega")), false);
  assert.equal(existsSync(resolve(evaluation, ".swebench-env")), false);

  const legacyArtifactPath = resolve(root, "artifacts", "legacy-candidate.patch");
  const legacyArtifact = reconstructLegacySWEbenchCandidateArtifact({
    paths: fixture.paths,
    setup: { repository: { head: fixture.baseCommit } },
  }, hiddenTestPatch, legacyArtifactPath);
  const legacyPatch = readFileSync(legacyArtifactPath, "utf8");
  assert.equal(legacyArtifact.fidelity, "legacy-evaluated-repository-reconstruction");
  assert.match(legacyArtifact.limitation, /original model workspace was unavailable/i);
  assert.match(legacyPatch, /candidate-new\.py/);
  assert.doesNotMatch(legacyPatch, /OFFICIAL_EXISTING|OFFICIAL_DELETED|OFFICIAL_STAGED|OFFICIAL_UNTRACKED/);

  writeFileSync(resolve(evaluation, "generated", "_version.py"), "VERSION = 'mutated evaluation'\n");
  writeFileSync(resolve(fixture.paths.evaluationEnvironmentPath, "sentinel.txt"), "mutated env\n");
  const repeated = prepareSWEbenchEvaluationRepository(task, context, {
    runPreparation() {
      return { status: 0, signal: null, stdout: "", stderr: "" };
    },
  });
  assert.equal(repeated.ready, true);
  assert.equal(readFileSync(resolve(evaluation, "generated", "_version.py"), "utf8"), "VERSION = 'trusted'\n");
  assert.equal(readFileSync(resolve(fixture.paths.evaluationEnvironmentPath, "sentinel.txt"), "utf8"), "trusted env\n");
});

test("post-oracle retention preserves the candidate artifact and template while removing disposable copies", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-retention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = initializeEvaluationFixture(root);
  writeFileSync(resolve(fixture.repo, "setup.py"), "print('candidate')\n");
  mkdirSync(fixture.paths.evaluationEnvironmentPath, { recursive: true });
  writeFileSync(resolve(fixture.paths.evaluationEnvironmentPath, "sentinel.txt"), "evaluation env\n");
  mkdirSync(fixture.paths.evaluationRepoPath, { recursive: true });
  writeFileSync(resolve(fixture.paths.evaluationRepoPath, "sentinel.txt"), "evaluation repo\n");
  const artifactPath = resolve(root, "artifacts", "candidate.patch");
  const artifact = captureSWEbenchCandidateArtifact({
    paths: fixture.paths,
    setup: { evaluationTemplate: fixture.evaluationTemplate },
  }, artifactPath);

  const receipt = cleanupSWEbenchDisposables({ paths: fixture.paths });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.retained, false);
  assert.equal(receipt.targets.length, 5);
  assert.equal(existsSync(fixture.paths.workspace), false);
  assert.equal(existsSync(fixture.paths.evaluationEnvironmentTemplatePath), false);
  assert.equal(existsSync(fixture.paths.evaluationEnvironmentPath), false);
  assert.equal(existsSync(fixture.paths.evaluationRepoPath), false);
  assert.equal(existsSync(fixture.paths.evaluationTemplatePath), true);
  assert.equal(artifact.empty, false);
  assert.match(readFileSync(artifactPath, "utf8"), /print\('candidate'\)/);
});

test("retention debug mode records targets without deleting them", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-retain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = initializeEvaluationFixture(root);

  const receipt = cleanupSWEbenchDisposables({ paths: fixture.paths }, { retain: true });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.retained, true);
  assert.equal(existsSync(fixture.paths.workspace), true);
  assert.equal(existsSync(fixture.paths.evaluationEnvironmentTemplatePath), true);
});

test("private template rejects setup symlinks that escape the repository", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-symlink-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = initializeEvaluationFixture(root);
  symlinkSync("../../outside", resolve(fixture.repo, "generated", "escape"));
  assert.throws(
    () => createSWEbenchEvaluationTemplate(
      fixture.repo,
      resolve(root, "private", "unsafe-template.bundle"),
      fixture.baseCommit,
    ),
    /symlink escapes the repository/,
  );
});

test("hidden evaluation preserves the injected venv PATH with a non-login shell", () => {
  const context = provisionSWEbenchEnvironment(makeTask(), "/tmp/swebench-hidden-evaluation", {
    dryRun: true,
    containerImage: "fixture-image",
  });
  const args = swebenchHiddenEvaluationDockerArgs(context, "python -m pytest tests/test_regression.py");
  const bashIndex = args.indexOf("/bin/bash");

  assert.deepEqual(args.slice(0, 6), ["run", "--rm", "--init", "--platform", "linux/amd64", "--read-only"]);
  assert.deepEqual(args.slice(bashIndex), [
    "/bin/bash",
    "-c",
    "python -m pytest tests/test_regression.py",
  ]);
  assert.equal(args[bashIndex + 1], "-c");
  assert.doesNotMatch(args[bashIndex + 1], /l/);
  assert.ok(args.includes("PATH=/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin"));
  assert.ok(args.includes("PYTHONDONTWRITEBYTECODE=1"));
  assert.ok(args.includes("PYTEST_ADDOPTS=-o cache_dir=/tmp/pytest-cache"));
  assert.ok(args.includes("SETUPTOOLS_SCM_PRETEND_VERSION=4.2"));
  assert.ok(args.includes(`${context.paths.evaluationRepoPath}:/workspace:ro`));
  assert.ok(args.includes(`${context.paths.evaluationEnvironmentPath}:/workspace/.swebench-env:ro`));

  const preparation = swebenchHiddenPreparationDockerArgs(context, "python -m pip install -e .");
  assert.ok(preparation.includes("PIP_NO_BUILD_ISOLATION=1"));
  assert.ok(preparation.includes("PIP_NO_INDEX=1"));
  assert.ok(preparation.includes(`${context.paths.evaluationRepoPath}:/workspace`));
  assert.equal(preparation.includes(`${context.paths.evaluationRepoPath}:/workspace:ro`), false);
  assert.deepEqual(preparation.slice(-3), ["/bin/bash", "-c", "python -m pip install -e ."]);
  assert.equal(
    swebenchOfflineEvaluationInstallCommand("python -m pip install -e ."),
    "python -m pip install --no-build-isolation --force-reinstall --no-deps -e .",
  );
  assert.equal(
    swebenchOfflineEvaluationInstallCommand("python setup.py develop"),
    "python setup.py develop",
  );
});

test("batch fixture plan exposes SWE-bench provisioning artifacts and prompt context", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-batch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const specPath = resolve(root, "spec.json");
  const stalePrompt = "Fix the regression.\n\nWhen running Python tests, run them from the checkout with PYTHONPATH=$PWD PYTHONNOUSERSITE=1 so old editable installs from other simulation workspaces cannot be imported.";
  writeFileSync(specPath, `${JSON.stringify([{ ...makeTask(), turns: [stalePrompt] }])}\n`);
  const result = spawnSync("node", [resolve(here, "batch-drive.mjs"), specPath, "dry"], {
    cwd: here,
    env: {
      ...process.env,
      TUI_SIM_FIXTURE_PLAN_ONLY: "1",
      TUI_SIM_RUN_DIR: resolve(root, "run"),
      TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const publicOutput = JSON.parse(result.stdout);
  assert.equal(publicOutput.results[0].environment, undefined);
  assert.equal(publicOutput.results[0].turns, undefined);
  const privateOutput = JSON.parse(readFileSync(resolve(root, "run", ".private", "result.json"), "utf8"));
  const planned = privateOutput.results[0];
  assert.equal(planned.environment.status, "dry-run");
  assert.match(planned.turns[0], /exact historical checkout/);
  assert.match(planned.turns[0], /PYTHONPATH cleared and PYTHONNOUSERSITE=1/);
  assert.doesNotMatch(planned.turns[0], /PYTHONPATH=\$PWD/);
  assert.doesNotMatch(planned.turns[0], /command-context\.json|\.tui-sim-fixture/);
  assert.equal(JSON.parse(readFileSync(planned.environment.paths.commandContextPath, "utf8")).status, "dry-run");
});

test("official pre_install runs as root during provisioning while agent-phase execs stay non-root", () => {
  // Fake official TestSpec: apt-based system prep that the hardened non-root
  // identity cannot perform (the official harness runs it as root at
  // env-image build time).
  const spec = {
    python: "3.9",
    packages: "requirements.txt",
    pre_install: ["apt-get update && apt-get install -y locales libxml2-dev"],
    install: "python -m pip install -e .",
  };

  const steps = swebenchPreInstallExecSteps(spec);
  assert.equal(steps.length, 1);
  assert.deepEqual(steps[0], {
    command: "apt-get update && apt-get install -y locales libxml2-dev",
    asRoot: true,
    phase: "provisioning",
  });
  assert.deepEqual(swebenchPreInstallExecSteps({}), []);
  assert.deepEqual(swebenchPreInstallExecSteps(null), []);

  const plan = {
    containerImage: "omega-test-sandbox:latest",
    metadata: { version: "1.5" },
    paths: {
      repoPath: "/tmp/swe-fake/repo",
      fixtureDirectory: "/tmp/swe-fake/fixture",
      environmentPath: "/tmp/swe-fake/repo/.swebench-env",
    },
  };

  // Provisioning exec for the pre_install step: root, package managers can
  // write system paths (no cap-drop), receipts keep the full argv.
  const rootArgs = swebenchContainerRunArgs(plan, "/bin/bash", swebenchContainerShellArgs(steps[0].command), {
    cwd: plan.paths.repoPath,
    asRoot: steps[0].asRoot,
  });
  const rootUser = rootArgs[rootArgs.indexOf("--user") + 1];
  assert.equal(rootUser, "0:0");
  assert.equal(rootArgs.includes("--cap-drop"), false);
  assert.equal(rootArgs.includes("no-new-privileges"), true);

  // Every other provisioning exec (and anything not explicitly asRoot, i.e.
  // the agent-phase posture) stays hardened non-root with ALL caps dropped.
  const hardenedArgs = swebenchContainerRunArgs(plan, "/bin/bash", swebenchContainerShellArgs(spec.install), {
    cwd: plan.paths.repoPath,
  });
  assert.equal(hardenedArgs.includes("--cap-drop"), true);
  assert.equal(hardenedArgs[hardenedArgs.indexOf("--cap-drop") + 1], "ALL");
  if (typeof process.getuid === "function") {
    const hardenedUser = hardenedArgs[hardenedArgs.indexOf("--user") + 1];
    assert.equal(hardenedUser, `${process.getuid()}:${process.getgid()}`);
    assert.notEqual(hardenedUser, "0:0");
  }
});

// A restarting docker daemon is a fact about the host, not about SWE-bench.
// Measured on the live corpus-10k campaign: 4 of 25 non-terminal attempts were
// `swebench-environment-setup-failed`, and this module was the last container
// entry point in the harness still probing docker exactly once.
function fakeDockerOnPath(t, script) {
  const binDir = mkdtempSync(resolve(tmpdir(), "omega-swebench-fakedocker-"));
  const counter = resolve(binDir, "attempts");
  writeFileSync(resolve(binDir, "docker"), script.replace(/__COUNTER__/g, counter));
  chmodSync(resolve(binDir, "docker"), 0o755);
  const previousPath = process.env.PATH;
  const previousBackoff = process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS;
  process.env.PATH = `${binDir}:${previousPath}`;
  // The retry policy is the unit under test, not the sleep: run it at zero delay.
  process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS = "0";
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousBackoff === undefined) delete process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS;
    else process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS = previousBackoff;
    rmSync(binDir, { recursive: true, force: true });
  });
  return { binDir, counter };
}

test("a docker daemon that is momentarily gone is waited out, not recorded as a SWE-bench setup failure", (t) => {
  const { counter } = fakeDockerOnPath(t, [
    "#!/bin/sh",
    'n=$(cat "__COUNTER__" 2>/dev/null || echo 0)',
    "n=$((n+1))",
    'printf %s "$n" > "__COUNTER__"',
    'if [ "$n" -lt 3 ]; then',
    '  echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2',
    "  exit 1",
    "fi",
    'echo "29.2.1"',
    "exit 0",
    "",
  ].join("\n"));

  const readiness = swebenchDockerReadiness(process.env);

  assert.equal(readiness.ok, true);
  assert.equal(readiness.attempts, 3);
  assert.equal(readFileSync(counter, "utf8"), "3");
});

test("a structurally broken docker fails on the FIRST attempt — a real misconfiguration is never papered over", (t) => {
  const { counter } = fakeDockerOnPath(t, [
    "#!/bin/sh",
    'n=$(cat "__COUNTER__" 2>/dev/null || echo 0)',
    'printf %s "$((n+1))" > "__COUNTER__"',
    'echo "permission denied while trying to connect to the Docker daemon socket" >&2',
    "exit 1",
    "",
  ].join("\n"));

  const readiness = swebenchDockerReadiness(process.env);

  assert.equal(readiness.ok, false);
  assert.equal(readiness.transient, false);
  assert.equal(readiness.attempts, 1);
  assert.equal(readFileSync(counter, "utf8"), "1");
});

test("provisioning refuses to clone a repo into a host that cannot run containers", (t) => {
  fakeDockerOnPath(t, [
    "#!/bin/sh",
    'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2',
    "exit 1",
    "",
  ].join("\n"));
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-daemon-down-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // One attempt, so the test asserts the GATE and not the backoff schedule.
  const previousAttempts = process.env.TUI_SIM_DOCKER_READY_ATTEMPTS;
  process.env.TUI_SIM_DOCKER_READY_ATTEMPTS = "1";
  t.after(() => {
    if (previousAttempts === undefined) delete process.env.TUI_SIM_DOCKER_READY_ATTEMPTS;
    else process.env.TUI_SIM_DOCKER_READY_ATTEMPTS = previousAttempts;
  });

  const workspace = resolve(root, "workspace");
  const context = provisionSWEbenchEnvironment(makeTask(), workspace, {
    containerImage: "fixture-image",
    repositoryUrl: resolve(root, "never-cloned"),
  });

  assert.equal(context.status, "failed");
  assert.match(context.error, /requires a reachable docker daemon/);
  // The gate ran BEFORE the checkout: nothing was cloned.
  assert.equal(existsSync(context.paths.repoPath), false);
});

// A CONTAINER MUST NOT OUTLIVE THE ATTEMPT. Measured live 2026-07-27: two
// orphaned `conda create` containers survived their runners by 85 and 45
// minutes; while they ran, `docker ps`, `docker kill` and `colima ssh` each
// exceeded 120 s and VM available memory fell 15.7 GiB -> 7.8 GiB. That
// saturation is the mechanism behind the campaign's `spawnSync docker ETIMEDOUT`
// setup failures, so every orphan makes the next attempt likelier to be orphaned.
function recordingDockerOnPath(t, script) {
  const binDir = mkdtempSync(resolve(tmpdir(), "omega-swebench-dockerlog-"));
  const logPath = resolve(binDir, "invocations");
  writeFileSync(resolve(binDir, "docker"), script.replace(/__LOG__/g, logPath));
  chmodSync(resolve(binDir, "docker"), 0o755);
  const previousPath = process.env.PATH;
  const previousBackoff = process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS;
  const previousAttempts = process.env.TUI_SIM_DOCKER_READY_ATTEMPTS;
  process.env.PATH = `${binDir}:${previousPath}`;
  process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS = "0";
  process.env.TUI_SIM_DOCKER_READY_ATTEMPTS = "1";
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousBackoff === undefined) delete process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS;
    else process.env.TUI_SIM_DOCKER_READY_BACKOFF_MS = previousBackoff;
    if (previousAttempts === undefined) delete process.env.TUI_SIM_DOCKER_READY_ATTEMPTS;
    else process.env.TUI_SIM_DOCKER_READY_ATTEMPTS = previousAttempts;
    rmSync(binDir, { recursive: true, force: true });
  });
  return { logPath, invocations: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n") : []) };
}

test("every SWE-bench container carries a task-scoped lease, so a dead runner still leaves a handle", () => {
  const plan = makeSWEbenchEnvironmentPlan(makeTask(), "/tmp/swebench-lease", { containerImage: "fixture-image" });
  const scope = swebenchLeaseScope(plan);

  assert.match(scope, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
  const lease = swebenchLeaseArgs(scope, `omega-swebench-${scope}-1`);
  assert.deepEqual(lease, [
    "--name",
    `omega-swebench-${scope}-1`,
    "--label",
    `${SWEBENCH_LEASE_LABEL}=${scope}`,
  ]);
  // The lease is injected by the RUNNER, so the pure argv builder — and every
  // security assertion pinned against it — is unchanged.
  const args = swebenchContainerRunArgs(plan, "/bin/bash", swebenchContainerShellArgs("true"), {});
  assert.equal(args.includes("--name"), false);
  assert.equal(args[0], "run");
});

test("the lease scope is stable for a task and distinct between tasks", () => {
  const first = makeSWEbenchEnvironmentPlan(makeTask(), "/tmp/swebench-scope-a", { containerImage: "fixture-image" });
  const second = makeSWEbenchEnvironmentPlan(makeTask(), "/tmp/swebench-scope-b", { containerImage: "fixture-image" });

  assert.equal(swebenchLeaseScope(first), swebenchLeaseScope(first));
  assert.notEqual(swebenchLeaseScope(first), swebenchLeaseScope(second));
});

test("orphaned lease containers are force-removed, and a clean host is a no-op", (t) => {
  const docker = recordingDockerOnPath(t, [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "__LOG__"',
    'if [ "$1" = "ps" ]; then',
    '  case "$*" in',
    '    *orphaned-scope*) echo "cafebabe0001"; echo "cafebabe0002" ;;',
    "  esac",
    "  exit 0",
    "fi",
    "exit 0",
    "",
  ].join("\n"));

  const removed = reapSWEbenchContainers("orphaned-scope");
  assert.deepEqual(removed, ["cafebabe0001", "cafebabe0002"]);
  const calls = docker.invocations();
  assert.equal(calls.filter((line) => line.startsWith("rm --force")).length, 2);
  assert.ok(calls.some((line) => line.includes(`label=${SWEBENCH_LEASE_LABEL}=orphaned-scope`)));

  assert.deepEqual(reapSWEbenchContainers("quiet-scope"), []);
  assert.deepEqual(reapSWEbenchContainers(""), []);
});

test("provisioning sweeps a previous run's orphan before it adds load to the host", (t) => {
  const docker = recordingDockerOnPath(t, [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "__LOG__"',
    'if [ "$1" = "ps" ]; then echo "deadbeef0001"; exit 0; fi',
    'if [ "$1" = "version" ]; then echo "29.2.1"; exit 0; fi',
    "exit 0",
    "",
  ].join("\n"));
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-reap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const context = provisionSWEbenchEnvironment(makeTask(), resolve(root, "workspace"), {
    containerImage: "fixture-image",
    repositoryUrl: resolve(root, "missing-source"),
  });

  const calls = docker.invocations();
  const reapIndex = calls.findIndex((line) => line.startsWith("rm --force deadbeef0001"));
  const versionIndex = calls.findIndex((line) => line.startsWith("version"));
  assert.notEqual(reapIndex, -1, "the orphan sweep must run");
  assert.notEqual(versionIndex, -1, "the readiness probe must run");
  assert.ok(reapIndex < versionIndex, "the sweep happens before any new work is started");
  assert.ok(
    context.commandLog.some((entry) => String(entry.command).includes("orphaned lease container")),
    "the sweep is recorded in the command log",
  );
});

test("a provisioning container whose client dies is force-removed by its lease", (t) => {
  const docker = recordingDockerOnPath(t, [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "__LOG__"',
    'if [ "$1" = "ps" ]; then exit 0; fi',
    'if [ "$1" = "version" ]; then echo "29.2.1"; exit 0; fi',
    'if [ "$1" = "rm" ]; then exit 0; fi',
    '# every real container run fails the way a killed client does',
    'echo "unexpected EOF" >&2',
    "exit 137",
    "",
  ].join("\n"));
  const root = mkdtempSync(resolve(tmpdir(), "omega-swebench-leasekill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "source");
  run("git", ["init", source]);
  run("git", ["-C", source, "config", "user.email", "test@example.com"]);
  run("git", ["-C", source, "config", "user.name", "Test"]);
  writeFileSync(resolve(source, "state.txt"), "base\n");
  run("git", ["-C", source, "add", "state.txt"]);
  run("git", ["-C", source, "commit", "-m", "base"]);
  const baseCommit = run("git", ["-C", source, "rev-parse", "HEAD"]);

  const workspace = resolve(root, "workspace");
  const context = provisionSWEbenchEnvironment(
    makeTask({ baseCommit, environmentSetupCommit: baseCommit }),
    workspace,
    {
      containerImage: "fixture-image",
      repositoryUrl: source,
      officialSpec: {
        spec: { python: "3.9", packages: "", install: "python -m pip install -e .", test_cmd: "pytest -rA" },
        requirementPaths: [],
        environmentYmlPaths: [],
      },
    },
  );

  assert.equal(context.status, "failed");
  const calls = docker.invocations();
  const leased = calls.find((line) => line.startsWith("run ") && line.includes("--name omega-swebench-"));
  assert.ok(leased, `a container run must carry a lease name; saw: ${JSON.stringify(calls)}`);
  const name = leased.split(/\s+/)[leased.split(/\s+/).indexOf("--name") + 1];
  assert.ok(
    calls.includes(`rm --force ${name}`),
    `the failed run's container must be force-removed by name; saw: ${JSON.stringify(calls)}`,
  );
});
