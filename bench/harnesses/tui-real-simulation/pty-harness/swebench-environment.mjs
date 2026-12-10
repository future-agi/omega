import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dockerFailureDetail,
  dockerReadinessPolicy,
  isDockerDaemonUnreachable,
  retryDescription,
  retryTransientDocker,
} from "./docker-readiness.mjs";
import { MODEL_SANDBOX_PLATFORM } from "./model-isolation.mjs";

// Pinned so environment resolution cannot drift to setup added after the task.
export const SWEBENCH_HARNESS_COMMIT = "f7bbbb2ccdf479001d6467c9e34af59e44a840f9";
export const SWEBENCH_PYTHON_SPECS_SHA256 = "ce4f0e0f0939745944d84c51356530f5da57f486ac839523556d7ffdb2f9072b";
export const SWEBENCH_SETUP_TMPFS = "/tmp:rw,nosuid,nodev,size=4g";
const OFFICIAL_PYTHON_SPECS_URL = `https://raw.githubusercontent.com/SWE-bench/SWE-bench/${SWEBENCH_HARNESS_COMMIT}/swebench/harness/constants/python.py`;
const RAW_GITHUB = "https://raw.githubusercontent.com";
const NON_TEST_EXTENSIONS = [".json", ".png", "csv", ".txt", ".md", ".jpg", ".jpeg", ".pkl", ".yml", ".yaml", ".toml"];
const DEFAULT_REQUIREMENT_PATHS = [
  "requirements-dev.txt",
  "requirements_dev.txt",
  "requirements-test.txt",
  "requirements_test.txt",
  "requirements/testing.txt",
  "requirements/dev.txt",
  "tests/requirements/py3.txt",
  "requirements.txt",
];
const EVALUATION_TEMPLATE_REF = "refs/heads/omega-evaluation-template";
const TRUSTED_ARTIFACT_EXCLUDED_SEGMENTS = new Set([
  ".git",
  ".swebench-env",
  ".omega",
  ".tui-sim-fixture",
  ".cache",
  ".hypothesis",
  ".mypy_cache",
  ".nox",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "__pycache__",
  "node_modules",
]);
const TRUSTED_ARTIFACT_EXCLUDED_FILES = /^(?:\.coverage(?:\..*)?|coverage\.xml|\.DS_Store|.*\.(?:pyc|pyo))$/;

function containerModelEnvironment(version) {
  return {
    VIRTUAL_ENV: "/workspace/.swebench-env",
    PATH: "/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin",
    PYTHONNOUSERSITE: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/workspace",
    ...taskVersionEnvironment(version),
  };
}

function dockerTaskVersionArgs(version) {
  const taskVersion = cleanText(version);
  return taskVersion === undefined ? [] : ["--env", `SETUPTOOLS_SCM_PRETEND_VERSION=${taskVersion}`];
}

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function taskVersionEnvironment(version) {
  const taskVersion = cleanText(version);
  return taskVersion === undefined ? {} : { SETUPTOOLS_SCM_PRETEND_VERSION: taskVersion };
}

function assertRepo(repo) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`invalid SWE-bench repo: ${repo}`);
  }
}

function assertCommit(name, commit) {
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error(`invalid SWE-bench ${name}; expected a full 40-character commit: ${commit}`);
  }
}

export function isSWEbenchTask(task) {
  return /^swe-bench/i.test(String(task?.family ?? "")) && task?.swebench !== undefined;
}

export function normalizeSWEbenchMetadata(task) {
  if (!isSWEbenchTask(task)) return null;
  const input = task.swebench ?? {};
  const repo = cleanText(input.repo);
  const baseCommit = cleanText(input.baseCommit ?? input.base_commit);
  if (repo === undefined || baseCommit === undefined) {
    throw new Error("SWE-bench task requires swebench.repo and swebench.baseCommit");
  }
  assertRepo(repo);
  assertCommit("baseCommit", baseCommit);
  const environmentSetupCommit = cleanText(input.environmentSetupCommit ?? input.environment_setup_commit) ?? baseCommit;
  assertCommit("environmentSetupCommit", environmentSetupCommit);
  return {
    instanceId: cleanText(input.instanceId ?? input.instance_id) ?? cleanText(task.id) ?? `${repo.replace("/", "__")}-${baseCommit.slice(0, 12)}`,
    repo,
    baseCommit,
    environmentSetupCommit,
    version: cleanText(input.version),
    failToPass: Array.isArray(input.failToPass ?? input.fail_to_pass ?? input.FAIL_TO_PASS)
      ? (input.failToPass ?? input.fail_to_pass ?? input.FAIL_TO_PASS).map(String)
      : [],
    passToPass: Array.isArray(input.passToPass ?? input.pass_to_pass ?? input.PASS_TO_PASS)
      ? (input.passToPass ?? input.pass_to_pass ?? input.PASS_TO_PASS).map(String)
      : [],
  };
}

function taskTestPatch(task) {
  const value = task?.swebench?.testPatch ?? task?.swebench?.test_patch;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function repoDirectoryName(repo) {
  return basename(repo).replace(/\.git$/i, "");
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\"'\"'`)}'`;
}

function commandDisplay(command, args) {
  return [command, ...args].map(shellQuote).join(" ");
}

function contextPaths(workspace, meta, options = {}) {
  const repoPath = resolve(workspace, repoDirectoryName(meta.repo));
  const fixtureDirectory = resolve(options.privateDir ?? resolve(workspace, ".tui-sim-fixture", "swebench"));
  return {
    workspace: resolve(workspace),
    repoPath,
    fixtureDirectory,
    environmentPath: options.containerImage
      ? resolve(repoPath, ".swebench-env")
      : resolve(fixtureDirectory, "env"),
    evaluationEnvironmentTemplatePath: resolve(fixtureDirectory, "evaluation-env-template"),
    evaluationEnvironmentPath: resolve(fixtureDirectory, "evaluation-env"),
    evaluationTemplatePath: resolve(fixtureDirectory, "evaluation-template.bundle"),
    evaluationRepoPath: resolve(fixtureDirectory, "evaluation-repo"),
    commandContextPath: resolve(fixtureDirectory, "command-context.json"),
    officialSpecsPath: resolve(fixtureDirectory, `swebench-python-specs-${SWEBENCH_HARNESS_COMMIT}.py`),
  };
}

export function makeSWEbenchEnvironmentPlan(task, workspace, options = {}) {
  const meta = normalizeSWEbenchMetadata(task);
  if (meta === null) return null;
  const paths = contextPaths(workspace, meta, options);
  const repositoryUrl = cleanText(options.repositoryUrl) ?? `https://github.com/${meta.repo}.git`;
  const rawFileBaseUrl = (cleanText(options.rawFileBaseUrl) ?? RAW_GITHUB).replace(/\/+$/, "");
  const testPatch = taskTestPatch(task);
  const testDirectives = testPatch === undefined
    ? fallbackTestDirectives(meta)
    : testPatchDirectives(meta, testPatch);
  const checkoutCommands = [
    ["git", ["init", paths.repoPath]],
    ["git", ["-C", paths.repoPath, "remote", "add", "origin", repositoryUrl]],
    ["git", ["-C", paths.repoPath, "fetch", "--no-tags", "--depth=1", "origin", meta.baseCommit]],
    ["git", ["-C", paths.repoPath, "checkout", "--detach", meta.baseCommit]],
    ["git", ["-C", paths.repoPath, "remote", "remove", "origin"]],
    ["git", ["-C", paths.repoPath, "reflog", "expire", "--expire=now", "--all"]],
    ["git", ["-C", paths.repoPath, "gc", "--prune=now"]],
  ].map(([command, args]) => ({ command, args, display: commandDisplay(command, args) }));
  return {
    kind: "swebench-task-environment/v1",
    metadata: meta,
    paths,
    repositoryUrl,
    rawFileBaseUrl,
    testDirectiveSource: testPatch === undefined ? "fail-to-pass-fallback" : "test-patch",
    testDirectives,
    checkoutCommands,
    setupStrategy: meta.version === undefined ? "isolated-python-fallback" : "official-testspec-pinned",
    containerImage: cleanText(options.containerImage) ?? null,
    officialSpecSource: meta.version === undefined ? null : {
      commit: SWEBENCH_HARNESS_COMMIT,
      sha256: SWEBENCH_PYTHON_SPECS_SHA256,
      url: OFFICIAL_PYTHON_SPECS_URL,
    },
    dependencySourceCommit: meta.environmentSetupCommit,
    runEnvironment: {
      PYTHONPATH: null,
      PYTHONNOUSERSITE: "1",
      VIRTUAL_ENV: paths.environmentPath,
      PATHPrefix: resolve(paths.environmentPath, "bin"),
      ...taskVersionEnvironment(meta.version),
    },
  };
}

function spawnRecorded(command, args, options = {}) {
  const startedAt = new Date().toISOString();
  const run = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 20 * 60 * 1000,
    // SIGKILL, not the default SIGTERM.
    //
    // MEASURED 2026-07-27 on the live campaign: `spawnSync`'s timeout sends
    // SIGTERM to the docker CLIENT and then WAITS for it to exit. A `docker run`
    // client that is proxying signals into an emulated amd64 container does not
    // exit on SIGTERM, so the "20 minute" bound became unbounded — the campaign
    // sat inside ONE provisioning call for 52 minutes on a task whose declared
    // budget was 230 s, and nothing above it could tell the difference between
    // that and progress. SIGKILL cannot be proxied or ignored, so the timeout is
    // a real bound again. The container the client left behind is reaped by
    // `reapSWEbenchContainers` — see the lease comment below.
    killSignal: "SIGKILL",
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    run,
    result: {
      command: commandDisplay(command, args),
      cwd: options.cwd,
      startedAt,
      status: run.status,
      signal: run.signal,
      error: run.error?.message,
      stdout: String(run.stdout ?? "").slice(-4000),
      stderr: String(run.stderr ?? "").slice(-4000),
    },
  };
}

function commandFailureDetail(result) {
  return result.error ?? result.stderr.trim() ?? result.stdout.trim() ?? `exit ${result.status}`;
}

function commandFailed(run) {
  return run?.error !== undefined || run?.status !== 0;
}

function commandResult(command, args, options = {}) {
  const { run, result } = spawnRecorded(command, args, options);
  if (commandFailed(run)) {
    const error = new Error(`${result.command} failed: ${commandFailureDetail(result)}`);
    error.commandResult = result;
    throw error;
  }
  return result;
}

/**
 * A docker invocation that survives a daemon which is momentarily gone.
 *
 * DEFECT this closes, measured on the live corpus-10k campaign. SWE-bench
 * provisioning was the LAST container entry point in this harness still probing
 * docker exactly once: `model-isolation.mjs` and `coding-bench-environment.mjs`
 * were both moved onto the shared readiness gate, `swebench-environment.mjs` was
 * not. Every docker command here — the checkout container, `conda create`, the
 * pip installs — threw on its first error, and the caller turned that into
 * `swebench-environment-setup-failed`: 4 of the 25 non-terminal attempts, the
 * whole of swe-bench's and swe-bench-verified's host-failure loss.
 *
 * RETRY SCOPE is deliberately narrower than the readiness probe's. These are
 * MUTATING commands (`docker run` creating a conda prefix on a bind mount), so
 * only `isDockerDaemonUnreachable` — the signatures that PROVE the call never
 * reached the daemon and therefore had no effect — is replayed. A client-side
 * `spawnSync docker ETIMEDOUT` is NOT replayed: the container may well have run
 * half of a `conda create` before the client gave up, and re-running it would
 * fail on the half-built prefix. That case stays a failure, and stays
 * `retryable`/`deferred` in the campaign record so the task is re-selected in a
 * later shard against a quieter host.
 *
 * BORROWED DESIGN: docker-readiness.mjs, whose transient-vs-structural split and
 * capped backoff came from the campaign supervisor's own preflight. Nothing here
 * is benchmark-aware.
 */
function dockerCommandResult(args, options = {}) {
  let record;
  const outcome = retryTransientDocker({
    policy: dockerReadinessPolicy(options.env ?? process.env),
    retryable: isDockerDaemonUnreachable,
    attempt: () => {
      const spawned = spawnRecorded("docker", args, options);
      record = spawned.result;
      return spawned.run;
    },
    succeeded: (run) => !commandFailed(run),
  });
  if (outcome.ok) return record;
  const error = new Error(
    `${record.command} failed: ${commandFailureDetail(record)}${retryDescription(outcome)}`,
  );
  error.commandResult = record;
  throw error;
}

function runRecorded(log, command, args, options) {
  try {
    const result = command === "docker"
      ? dockerCommandResult(args, options)
      : commandResult(command, args, options);
    log.push(result);
    return result;
  } catch (error) {
    if (error.commandResult !== undefined) log.push(error.commandResult);
    throw error;
  }
}

/**
 * Bounded readiness gate run BEFORE provisioning touches the host at all.
 *
 * Without it a daemon that is restarting is only discovered after the git clone
 * — minutes of work and disk thrown away to learn a fact that costs one 30 s
 * probe. Read-only, so it uses the full transient set rather than the
 * unreachable-only subset. Returns the probe outcome; the caller decides what a
 * failure means.
 */
export function swebenchDockerReadiness(env = process.env) {
  return retryTransientDocker({
    policy: dockerReadinessPolicy(env),
    attempt: () => spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      encoding: "utf8",
      timeout: 30_000,
    }),
    succeeded: (run) => run?.status === 0 && String(run?.stdout ?? "").trim().length > 0,
  });
}

function commandExists(command) {
  const result = spawnSync("/bin/sh", ["-c", `command -v ${shellQuote(command)}`], { encoding: "utf8" });
  return result.status === 0 ? String(result.stdout).trim() : undefined;
}

function resolvePythonCommand(version, options = {}) {
  const override = cleanText(options.pythonCommand ?? process.env.TUI_SIM_SWEBENCH_PYTHON);
  if (override !== undefined) return override;
  if (version !== undefined) {
    const versioned = commandExists(`python${version}`);
    if (versioned !== undefined) return versioned;
  }
  return commandExists("python3") ?? commandExists("python") ?? "python3";
}

function majorMinorPythonVersion(value, constraint = false) {
  const text = cleanText(value);
  if (text === undefined) return undefined;
  const pattern = constraint
    ? /(?:^|[,\s])(?:==|~=|>=)\s*(\d+)\.(\d+)/
    : /^(?:python-)?(\d+)\.(\d+)(?:\.\d+)?$/i;
  const match = text.match(pattern);
  return match === null ? undefined : `${Number(match[1])}.${Number(match[2])}`;
}

function staticPythonConstraint(path, pattern) {
  if (!existsSync(path)) return undefined;
  const match = readFileSync(path, "utf8").match(pattern);
  if (match === null) return undefined;
  const version = majorMinorPythonVersion(match[1], true);
  return version === undefined ? undefined : { version, constraint: match[1].trim() };
}

/**
 * Read only repository-authored, static Python compatibility declarations. Setup files are never
 * executed: environment discovery must not run code from the candidate checkout.
 */
export function detectSWEbenchPythonMetadata(repoPath) {
  for (const name of ["runtime.txt", ".python-version"]) {
    const path = resolve(repoPath, name);
    if (!existsSync(path)) continue;
    const declared = cleanText(readFileSync(path, "utf8").split(/\r?\n/, 1)[0]);
    const version = majorMinorPythonVersion(declared);
    if (version !== undefined) return { version, source: name, constraint: declared };
  }

  const constraints = [
    ["pyproject.toml", /^\s*requires-python\s*=\s*["']([^"']+)["']/mi],
    ["setup.cfg", /^\s*python_requires\s*=\s*([^#\r\n]+)/mi],
    ["setup.py", /\bpython_requires\s*=\s*["']([^"']+)["']/m],
  ];
  for (const [name, pattern] of constraints) {
    const detected = staticPythonConstraint(resolve(repoPath, name), pattern);
    if (detected !== undefined) return { ...detected, source: name };
  }

  const toxPath = resolve(repoPath, "tox.ini");
  if (existsSync(toxPath)) {
    const match = readFileSync(toxPath, "utf8").match(/^\s*envlist\s*=\s*([^#\r\n]+)/mi)?.[1]
      ?.match(/\bpy(\d)(\d)\b/i);
    if (match !== undefined) {
      return { version: `${Number(match[1])}.${Number(match[2])}`, source: "tox.ini", constraint: `py${match[1]}${match[2]}` };
    }
  }
  return null;
}

function selectedPythonMetadata(plan, spec) {
  const officialVersion = cleanText(spec?.python);
  if (officialVersion !== undefined) {
    return {
      version: majorMinorPythonVersion(officialVersion) ?? officialVersion,
      source: "official SWE-bench TestSpec",
      constraint: officialVersion,
    };
  }
  return detectSWEbenchPythonMetadata(plan.paths.repoPath);
}

const PYTHON_DEVELOPMENT_PROBE = [
  "import json, os, sys, sysconfig",
  "expected, source = sys.argv[1:3]",
  "actual = f'{sys.version_info.major}.{sys.version_info.minor}'",
  "include = sysconfig.get_path('include') or ''",
  "header = os.path.join(include, 'Python.h')",
  "evidence = {'expected': expected or None, 'actual': actual, 'source': source, 'executable': sys.executable, 'include': include, 'pythonHeader': header, 'pythonHeaderExists': os.path.isfile(header)}",
  "problems = ([] if not expected or actual == expected else [f'expected Python {expected} from {source}, found {actual}']) + ([] if evidence['pythonHeaderExists'] else [f'Python development header is missing: {header}'])",
  "print(json.dumps(evidence), file=sys.stderr if problems else sys.stdout)",
  "print('SWE-bench interpreter is incompatible: ' + '; '.join(problems) + '. Install/select the declared Python with its development headers, or configure TUI_SIM_SWEBENCH_CONDA/TUI_SIM_SWEBENCH_PYTHON.', file=sys.stderr) if problems else None",
  "raise SystemExit(1 if problems else 0)",
].join("; ");

function verifyPythonDevelopmentEnvironment(log, command, pythonMetadata, options = {}) {
  const version = cleanText(pythonMetadata?.version) ?? "";
  const source = cleanText(pythonMetadata?.source) ?? "no static Python metadata found in checkout";
  if (options.containerPlan !== undefined) {
    return runContainerRecorded(log, options.containerPlan, command, ["-c", PYTHON_DEVELOPMENT_PROBE, version, source], options);
  }
  return runRecorded(log, command, ["-c", PYTHON_DEVELOPMENT_PROBE, version, source], options);
}

function fileSha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function loadOfficialSpec(plan, log, options) {
  if (options.officialSpec !== undefined) return options.officialSpec;
  const { metadata: meta, paths } = plan;
  if (meta.version === undefined) return null;
  mkdirSync(paths.fixtureDirectory, { recursive: true });
  if (existsSync(paths.officialSpecsPath) && fileSha256(paths.officialSpecsPath) !== SWEBENCH_PYTHON_SPECS_SHA256) {
    rmSync(paths.officialSpecsPath, { force: true });
  }
  if (!existsSync(paths.officialSpecsPath)) {
    runRecorded(log, "curl", ["-fsSL", OFFICIAL_PYTHON_SPECS_URL, "-o", paths.officialSpecsPath]);
  }
  const actualSha256 = fileSha256(paths.officialSpecsPath);
  if (actualSha256 !== SWEBENCH_PYTHON_SPECS_SHA256) {
    throw new Error(`pinned SWE-bench Python specs failed SHA-256 verification: ${actualSha256}`);
  }
  const resolver = [
    "import json, runpy, sys",
    "g = runpy.run_path(sys.argv[1])",
    "repo, version = sys.argv[2], sys.argv[3]",
    "spec = g['MAP_REPO_VERSION_TO_SPECS_PY'].get(repo, {}).get(version)",
    "out = {'spec': spec, 'requirementPaths': g['MAP_REPO_TO_REQS_PATHS'].get(repo, []), 'environmentYmlPaths': g['MAP_REPO_TO_ENV_YML_PATHS'].get(repo, [])}",
    "print(json.dumps(out))",
  ].join("; ");
  const resolved = runRecorded(log, resolvePythonCommand(undefined, options), ["-c", resolver, paths.officialSpecsPath, meta.repo, meta.version]);
  const output = JSON.parse(resolved.stdout);
  if (output.spec === null || output.spec === undefined) {
    throw new Error(`official SWE-bench TestSpec has no entry for ${meta.repo} version ${meta.version}`);
  }
  return output;
}

function repositoryPath(path, base = "") {
  const text = cleanText(path)?.replaceAll("\\", "/");
  if (text === undefined || posix.isAbsolute(text)) {
    throw new Error(`invalid repository-relative dependency path: ${path}`);
  }
  const normalized = posix.normalize(posix.join(base, text)).replace(/^\.\//, "");
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`dependency path escapes repository root: ${path}`);
  }
  return normalized;
}

function rawFileUrl(plan, commit, path) {
  const encodedPath = repositoryPath(path).split("/").map(encodeURIComponent).join("/");
  return `${plan.rawFileBaseUrl}/${plan.metadata.repo}/${commit}/${encodedPath}`;
}

function downloadFile(log, plan, commit, sourcePath, destinationPath, required = false) {
  mkdirSync(dirname(destinationPath), { recursive: true });
  const url = rawFileUrl(plan, commit, sourcePath);
  const run = spawnSync("curl", ["-fsSL", url, "-o", destinationPath], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const result = {
    command: commandDisplay("curl", ["-fsSL", url, "-o", destinationPath]),
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stdout: String(run.stdout ?? "").slice(-1000),
    stderr: String(run.stderr ?? "").slice(-1000),
  };
  log.push(result);
  if (run.status === 0 && run.error === undefined) return true;
  rmSync(destinationPath, { force: true });
  if (required) {
    throw new Error(`could not fetch ${sourcePath} at ${commit}: ${result.error ?? result.stderr.trim()}`);
  }
  return false;
}

function cleanRequirementFile(path) {
  const cleaned = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith("-e .")
        && !trimmed.startsWith("--editable .")
        && !trimmed.startsWith("--editable=.")
        && !trimmed.startsWith(".[test]");
    })
    .map((line) => line.replace(/^types-pkg_resources(?:[<>=!~].*)?$/, "types-setuptools"))
    .join("\n");
  writeFileSync(path, cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`);
}

function requirementReference(line) {
  const match = line.match(/^\s*(?:-r\s*|--requirement(?:\s+|=))(["']?)([^\s#"']+)\1(?:\s*(?:#.*)?)?$/);
  return match?.[2];
}

function fetchRequirementsTree(plan, paths, log, candidates) {
  const { environmentSetupCommit } = plan.metadata;
  const requirementsRoot = resolve(paths.fixtureDirectory, "requirements");
  let selected;
  for (const candidate of candidates) {
    const sourcePath = repositoryPath(candidate);
    const destination = resolve(requirementsRoot, sourcePath);
    if (downloadFile(log, plan, environmentSetupCommit, sourcePath, destination)) {
      selected = { sourcePath, localPath: destination };
      break;
    }
  }
  if (selected === undefined) return null;
  const queue = [selected];
  const seen = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current.sourcePath)) continue;
    seen.add(current.sourcePath);
    cleanRequirementFile(current.localPath);
    for (const line of readFileSync(current.localPath, "utf8").split("\n")) {
      const reference = requirementReference(line);
      if (reference === undefined) continue;
      const sourcePath = repositoryPath(reference, posix.dirname(current.sourcePath));
      const localPath = resolve(requirementsRoot, sourcePath);
      downloadFile(log, plan, environmentSetupCommit, sourcePath, localPath, true);
      queue.push({ sourcePath, localPath });
    }
  }
  return selected;
}

function condaCommand(options, setupEnv) {
  if (options.condaCommand === null) return { command: undefined, probe: null };
  const configured = cleanText(options.condaCommand ?? process.env.TUI_SIM_SWEBENCH_CONDA);
  const candidate = configured ?? commandExists("conda");
  if (candidate === undefined) return { command: undefined, probe: null };
  const run = spawnSync(candidate, ["--version"], {
    encoding: "utf8",
    env: setupEnv,
    timeout: 30_000,
  });
  const probe = {
    command: commandDisplay(candidate, ["--version"]),
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stdout: String(run.stdout ?? "").trim(),
    stderr: String(run.stderr ?? "").trim(),
  };
  if (run.status === 0 && run.error === undefined) return { command: candidate, probe };
  if (configured !== undefined) {
    throw new Error(`configured SWE-bench conda is unusable: ${probe.error ?? probe.stderr ?? `exit ${probe.status}`}`);
  }
  return { command: undefined, probe };
}

function testPatchDirectives(meta, testPatch) {
  if (meta.repo === "swe-bench/humaneval") return ["test.py"];
  const directives = [...testPatch.matchAll(/^diff --git a\/.* b\/(.*)$/gm)]
    .map((match) => match[1])
    .filter((path) => !NON_TEST_EXTENSIONS.some((extension) => path.endsWith(extension)));
  if (meta.repo !== "django/django") return directives;
  return directives.map((path) => {
    const withoutExtension = path.endsWith(".py") ? path.slice(0, -3) : path;
    const withoutTests = withoutExtension.startsWith("tests/") ? withoutExtension.slice(6) : withoutExtension;
    return withoutTests.replaceAll("/", ".");
  });
}

function fallbackTestDirectives(meta) {
  if (meta.repo !== "django/django") return meta.failToPass;
  return meta.failToPass.flatMap((label) => {
    const match = label.match(/^([^\s()]+)\s+\(([^()]+)\)$/);
    return match === null ? [] : [`${match[2]}.${match[1]}`];
  });
}

function benchmarkTestCommand(spec, testDirectives) {
  const testCommand = cleanText(spec?.test_cmd);
  if (testCommand === undefined) return { command: null, directives: [] };
  const command = [testCommand, ...testDirectives.map(shellQuote)].join(" ");
  const evalCommands = Array.isArray(spec.eval_commands) ? spec.eval_commands.map(String) : [];
  return {
    command: [...evalCommands, command].join("; "),
    directives: testDirectives,
  };
}

function recordRepositorySetup(plan, log, runEnv) {
  const sourceCommit = plan.metadata.baseCommit;
  const currentHead = runRecorded(log, "git", ["-C", plan.paths.repoPath, "rev-parse", "HEAD"]).stdout.trim();
  if (currentHead !== sourceCommit) {
    throw new Error(`SWE-bench setup changed repository HEAD before setup recording: ${currentHead}`);
  }
  const trackedStatus = runRecorded(log, "git", ["-C", plan.paths.repoPath, "status", "--short", "--untracked-files=no"])
    .stdout.trim();
  if (trackedStatus.length === 0) {
    return { sourceCommit, head: sourceCommit, committed: false, trackedChanges: [] };
  }
  const commitEnv = {
    ...runEnv,
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  runRecorded(log, "git", [
    "-C", plan.paths.repoPath,
    "-c", "user.name=SWE-bench",
    "-c", "user.email=setup@swebench.config",
    "commit", "--no-verify", "--allow-empty", "-am", "SWE-bench environment setup",
  ], { env: commitEnv });
  const head = runRecorded(log, "git", ["-C", plan.paths.repoPath, "rev-parse", "HEAD"]).stdout.trim();
  const parent = runRecorded(log, "git", ["-C", plan.paths.repoPath, "rev-parse", "HEAD^"]).stdout.trim();
  const remaining = runRecorded(log, "git", ["-C", plan.paths.repoPath, "status", "--short", "--untracked-files=no"])
    .stdout.trim();
  if (parent !== sourceCommit || remaining.length > 0) {
    throw new Error("SWE-bench setup commit did not preserve a clean base-commit boundary");
  }
  return {
    sourceCommit,
    head,
    committed: true,
    trackedChanges: trackedStatus.split("\n"),
  };
}

function dockerIdentityArgs() {
  return typeof process.getuid === "function" && typeof process.getgid === "function"
    ? ["--user", `${process.getuid()}:${process.getgid()}`]
    : [];
}

function containerValue(plan, value) {
  return String(value)
    .replaceAll(plan.paths.environmentPath, "/workspace/.swebench-env")
    .replaceAll(plan.paths.repoPath, "/workspace")
    .replaceAll(plan.paths.fixtureDirectory, "/private");
}

/**
 * Full docker argv for one provisioning-phase container command. By default the
 * command runs as the hardened non-root harness identity with ALL capabilities
 * dropped. `asRoot: true` is for PROVISIONING-ONLY environment-prep steps that
 * the official SWE-bench harness runs as root at env-image build time (e.g. the
 * TestSpec's pre_install `apt-get install ...`): the step runs as uid 0 with
 * default container capabilities so package managers can write system paths.
 * The agent's own session never uses this path — its execs stay non-root.
 */
export function swebenchContainerRunArgs(plan, command, args, options = {}) {
  const cwd = options.cwd === undefined ? "/workspace" : containerValue(plan, options.cwd);
  return [
    "run",
    "--rm",
    "--init",
    "--platform",
    MODEL_SANDBOX_PLATFORM,
    ...(options.asRoot === true ? [] : ["--cap-drop", "ALL"]),
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--tmpfs",
    SWEBENCH_SETUP_TMPFS,
    "--network",
    options.network ?? "bridge",
    ...(options.asRoot === true ? ["--user", "0:0"] : dockerIdentityArgs()),
    "--env",
    "HOME=/tmp",
    "--env",
    "PYTHONNOUSERSITE=1",
    "--env",
    "VIRTUAL_ENV=/workspace/.swebench-env",
    "--env",
    "PATH=/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin",
    "--env",
    "CONDA_PKGS_DIRS=/tmp/conda-pkgs",
    ...dockerTaskVersionArgs(plan.metadata.version),
    "-v",
    `${plan.paths.repoPath}:/workspace`,
    "-v",
    `${plan.paths.fixtureDirectory}:/private`,
    "-w",
    cwd,
    plan.containerImage,
    containerValue(plan, command),
    ...args.map((arg) => containerValue(plan, arg)),
  ];
}

// A CONTAINER MUST NOT OUTLIVE THE ATTEMPT THAT STARTED IT.
//
// DEFECT this closes, observed live on 2026-07-27. Every other container entry
// point in this harness leases its containers by name — `coding-bench-environment.mjs`,
// `webarena-docker-factory.mjs`, `mcp-atlas-environment.mjs` and
// `terminal-bench-environment.mjs` all run `--detach --name <leaseId>`, so a
// crashed runner leaves a handle behind that cleanup can find. SWE-bench
// provisioning was the exception: `docker run --rm` in the foreground with NO
// name. Kill the runner (a crash, a SIGKILL, a `spawnSync` timeout) and the
// client dies while the CONTAINER keeps running, with nothing left that can
// name it.
//
// The consequence is not one lost attempt, it is a cascade. Two orphaned
// `conda create` containers were measured still running 85 and 45 minutes after
// their runners were gone; while they ran, `docker ps`, `docker kill` and
// `colima ssh` all exceeded 120 s, and the VM's available memory fell from
// 15.7 GiB to 7.8 GiB. That saturation is exactly what produces the campaign's
// `spawnSync docker ETIMEDOUT` setup failures — 4 of the 25 non-terminal
// attempts — so every orphan makes the NEXT attempt more likely to be orphaned
// too. The operator's 25 containers share this daemon.
//
// FIX: give every SWE-bench container the same lease the rest of the harness
// already uses — a unique `--name` plus a task-scoped `--label` — reap leftovers
// before provisioning starts, and force-remove the container whenever its client
// did not exit cleanly. BORROWED from coding-bench-environment.mjs's lease
// naming and from the Terminal-Bench lease receipt in batch-drive.mjs.
export const SWEBENCH_LEASE_LABEL = "omega-swebench-lease";

let swebenchContainerSequence = 0;

/**
 * Docker-safe label value scoped to ONE attempt: `[a-zA-Z0-9][a-zA-Z0-9_.-]*`.
 *
 * Derived from the task workspace, because that is the thing that is unique per
 * attempt and is also what the container bind-mounts. Scoping any wider would
 * make the reaper capable of force-removing a DIFFERENT task's live container,
 * which is a worse failure than the orphan it exists to clean up.
 */
export function swebenchLeaseScope(plan) {
  const workspace = String(plan?.paths?.workspace ?? "").trim();
  if (workspace.length === 0) return "swebench";
  return createHash("sha256").update(workspace).digest("hex").slice(0, 16);
}

function swebenchLeaseName(scope) {
  swebenchContainerSequence += 1;
  return `omega-swebench-${scope}-${swebenchContainerSequence}`;
}

/** Lease flags injected by the RUNNER, so the pure argv builders (and every
 *  test that pins their exact shape) are untouched. */
export function swebenchLeaseArgs(scope, name) {
  return ["--name", name, "--label", `${SWEBENCH_LEASE_LABEL}=${scope}`];
}

function removeContainer(name) {
  // Best effort by design: the container may already be gone (`--rm`), and a
  // reaper that throws would convert cleanup into a second failure.
  try {
    spawnSync("docker", ["rm", "--force", name], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  } catch {
    // Nothing to do: the lease is advisory and the next reap sweeps by label.
  }
}

/**
 * Force-remove every container still holding this task's lease.
 *
 * Called before provisioning (to clear a previous crashed run's orphan) and
 * from cleanup (so a finished attempt leaves nothing behind). Returns the
 * container ids it removed, so a receipt can record that the sweep ran.
 */
export function reapSWEbenchContainers(scope) {
  const safe = String(scope ?? "").trim();
  if (safe.length === 0) return [];
  const listed = spawnSync(
    "docker",
    ["ps", "--all", "--quiet", "--filter", `label=${SWEBENCH_LEASE_LABEL}=${safe}`],
    { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" },
  );
  if (listed.status !== 0) return [];
  const ids = String(listed.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  for (const id of ids) removeContainer(id);
  return ids;
}

function runContainerRecorded(log, plan, command, args, options = {}) {
  const scope = swebenchLeaseScope(plan);
  const name = swebenchLeaseName(scope);
  const dockerArgs = swebenchContainerRunArgs(plan, command, args, options);
  // `run` stays first; the lease rides immediately behind it.
  dockerArgs.splice(1, 0, ...swebenchLeaseArgs(scope, name));
  try {
    return runRecorded(log, "docker", dockerArgs, { timeout: options.timeout ?? 20 * 60_000 });
  } catch (error) {
    // The client is gone; the container is not. This is the whole point of the
    // lease — without a name there is nothing here to remove.
    removeContainer(name);
    throw error;
  }
}

/**
 * Provisioning-phase environment-prep steps from the official TestSpec. The
 * spec's pre_install commands require root (the official harness runs them as
 * root while building the env image), so they are tagged asRoot and executed
 * during provisioning only — before the hardened agent session starts.
 */
export function swebenchPreInstallExecSteps(spec) {
  const commands = Array.isArray(spec?.pre_install) ? spec.pre_install.map(String) : [];
  return commands.map((command) => ({ command, asRoot: true, phase: "provisioning" }));
}

export function swebenchContainerShellArgs(command) {
  // `bash -l` rewrites PATH in the minimal sandbox image and hides the task venv. The harness
  // already supplies the complete deterministic environment, so use a non-login shell.
  return ["-c", command];
}

function fetchEnvironmentManifest(plan, official, log) {
  const environmentPaths = official?.environmentYmlPaths ?? [];
  for (const candidate of environmentPaths) {
    const sourcePath = repositoryPath(candidate);
    const destination = resolve(plan.paths.fixtureDirectory, "manifests", sourcePath);
    if (!downloadFile(log, plan, plan.metadata.environmentSetupCommit, sourcePath, destination)) continue;
    const cleanedEnvironment = readFileSync(destination, "utf8")
      .replace(/^(\s*-\s*)types-pkg_resources(?:[<>=!~].*)?$/gm, "$1types-setuptools");
    writeFileSync(destination, cleanedEnvironment);
    return destination;
  }
  throw new Error("official TestSpec environment.yml was not found at environmentSetupCommit");
}

function createContainerCondaEnvironment(plan, official, log, spec) {
  const conda = "/opt/miniconda3/bin/conda";
  const pythonVersion = cleanText(spec.python) ?? "3";
  const packages = cleanText(spec.packages);
  if (packages === "environment.yml") {
    const environmentFile = fetchEnvironmentManifest(plan, official, log);
    if (spec.no_use_env === true) {
      runContainerRecorded(log, plan, conda, ["create", "--channel", "conda-forge", "--prefix", plan.paths.environmentPath, `python=${pythonVersion}`, "-y"]);
      runContainerRecorded(log, plan, conda, ["env", "update", "--prefix", plan.paths.environmentPath, "--file", environmentFile]);
    } else {
      runContainerRecorded(log, plan, conda, ["env", "create", "--prefix", plan.paths.environmentPath, "--file", environmentFile]);
      runContainerRecorded(log, plan, conda, ["install", "--prefix", plan.paths.environmentPath, `python=${pythonVersion}`, "-y"]);
    }
    return;
  }

  const directPackages = packages !== undefined && packages !== "requirements.txt" ? ` ${packages}` : "";
  const create = `${shellQuote(conda)} create --prefix ${shellQuote(plan.paths.environmentPath)} python=${shellQuote(pythonVersion)}${directPackages} -y`;
  runContainerRecorded(log, plan, "/bin/bash", swebenchContainerShellArgs(create));
  if (packages === "requirements.txt") {
    const requirements = fetchRequirementsTree(plan, plan.paths, log, official?.requirementPaths ?? DEFAULT_REQUIREMENT_PATHS);
    if (requirements === null) throw new Error("official TestSpec requirements file was not found at environmentSetupCommit");
    const environmentPython = resolve(plan.paths.environmentPath, "bin", "python");
    runContainerRecorded(log, plan, environmentPython, ["-m", "pip", "install", "-r", requirements.localPath]);
  }
}

function createContainerFallbackEnvironment(plan, log, pythonMetadata) {
  const conda = "/opt/miniconda3/bin/conda";
  const pythonVersion = cleanText(pythonMetadata?.version) ?? "3";
  try {
    runContainerRecorded(log, plan, conda, [
      "create",
      "--channel", "conda-forge",
      "--prefix", plan.paths.environmentPath,
      `python=${pythonVersion}`,
      "-y",
    ]);
  } catch (error) {
    const source = cleanText(pythonMetadata?.source) ?? "no static Python metadata found in checkout";
    throw new Error(
      `could not build the SWE-bench fallback interpreter Python ${pythonVersion} selected from ${source}; `
      + `the sandbox needs a usable Conda installation and network access to build a compatible interpreter with development headers: ${error.message}`,
    );
  }
}

function setupContainerEnvironment(plan, official, log, options) {
  const { paths } = plan;
  const spec = official?.spec ?? null;
  const pythonMetadata = selectedPythonMetadata(plan, spec);
  const benchmark = benchmarkTestCommand(spec, plan.testDirectives);
  if (options.skipEnvironmentSetup === true) {
    return {
      mode: "container-checkout-only",
      python: null,
      activate: null,
      testCommand: benchmark.command,
      testDirectives: benchmark.directives,
      containerImage: plan.containerImage,
      modelSandboxEnvironment: {},
    };
  }
  rmSync(paths.environmentPath, { recursive: true, force: true });
  mkdirSync(paths.fixtureDirectory, { recursive: true });
  if (spec !== null) createContainerCondaEnvironment(plan, official, log, spec);
  else createContainerFallbackEnvironment(plan, log, pythonMetadata);
  const environmentPython = resolve(paths.environmentPath, "bin", "python");
  verifyPythonDevelopmentEnvironment(log, environmentPython, pythonMetadata, {
    cwd: paths.repoPath,
    timeout: 60_000,
    containerPlan: plan,
  });
  if (spec === null) {
    const requirements = fetchRequirementsTree(plan, paths, log, official?.requirementPaths ?? DEFAULT_REQUIREMENT_PATHS);
    if (requirements !== null) {
      runContainerRecorded(log, plan, environmentPython, ["-m", "pip", "install", "-r", requirements.localPath]);
    }
  }
  if (Array.isArray(spec?.pip_packages) && spec.pip_packages.length > 0) {
    runContainerRecorded(log, plan, environmentPython, ["-m", "pip", "install", ...spec.pip_packages.map(String)]);
  }
  // Official pre_install steps run as root during provisioning only (the
  // official harness runs them as root at env-image build time; the hardened
  // non-root identity cannot run e.g. `apt-get install`). Receipts are
  // preserved: each exec is recorded in the command log with its full argv.
  const preInstallSteps = swebenchPreInstallExecSteps(spec);
  // The official SWE-bench base images ship wget/curl; our minimal sandbox does
  // not, and many spec setup scripts assume them (e.g. matplotlib fetches the
  // LaTeX toolchain via wget). Best-effort, root, before pre_install; the
  // trailing `|| true` keeps non-apt images from failing provisioning.
  if (preInstallSteps.length > 0) {
    runContainerRecorded(log, plan, "/bin/bash", swebenchContainerShellArgs(
      "command -v wget >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 || " +
      "{ apt-get update >/dev/null 2>&1 && apt-get install -y --no-install-recommends wget curl ca-certificates >/dev/null 2>&1; } || true",
    ), { asRoot: true });
  }
  for (const step of preInstallSteps) {
    runContainerRecorded(log, plan, "/bin/bash", swebenchContainerShellArgs(step.command), {
      cwd: paths.repoPath,
      asRoot: step.asRoot,
    });
  }
  const preInstallCommands = preInstallSteps.map((step) => step.command);
  if (preInstallSteps.length > 0 && typeof process.getuid === "function" && typeof process.getgid === "function") {
    // Root steps can leave root-owned files in the mounted checkout (e.g.
    // `sed -i` recreates files). Restore harness ownership so every later
    // provisioning step and the agent session stay strictly non-root.
    runContainerRecorded(log, plan, "chown", ["-R", `${process.getuid()}:${process.getgid()}`, "/workspace"], { asRoot: true });
  }
  const install = spec === null ? "python -m pip install -e ." : cleanText(spec.install);
  if (install !== undefined) {
    runContainerRecorded(log, plan, "/bin/bash", swebenchContainerShellArgs(install), { cwd: paths.repoPath });
  }

  const hostRunEnv = { ...process.env, PYTHONNOUSERSITE: "1" };
  delete hostRunEnv.PYTHONPATH;
  const repository = recordRepositorySetup(plan, log, hostRunEnv);
  copySWEbenchEvaluationEnvironment(paths.environmentPath, paths.evaluationEnvironmentTemplatePath);
  return {
    mode: spec === null ? "isolated-conda-fallback-docker" : "official-testspec-docker",
    python: "/workspace/.swebench-env/bin/python",
    pythonVersion: cleanText(pythonMetadata?.version),
    pythonMetadata,
    repository,
    activate: "export VIRTUAL_ENV=/workspace/.swebench-env; export PATH=/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin; unset PYTHONPATH; export PYTHONNOUSERSITE=1",
    installCommand: install,
    preInstallCommands,
    evalCommands: Array.isArray(spec?.eval_commands) ? spec.eval_commands.map(String) : [],
    testCommand: benchmark.command,
    testDirectives: benchmark.directives,
    containerImage: plan.containerImage,
    modelSandboxEnvironment: containerModelEnvironment(plan.metadata.version),
  };
}

export function copySWEbenchEvaluationEnvironment(source, destination) {
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
}

function setupEnvironment(plan, official, log, options) {
  if (plan.containerImage !== null) return setupContainerEnvironment(plan, official, log, options);
  const { paths } = plan;
  const spec = official?.spec ?? null;
  const pythonMetadata = selectedPythonMetadata(plan, spec);
  const benchmark = benchmarkTestCommand(spec, plan.testDirectives);
  if (options.skipEnvironmentSetup === true) {
    return {
      mode: "checkout-only",
      python: null,
      activate: null,
      testCommand: benchmark.command,
      testDirectives: benchmark.directives,
    };
  }
  const pythonVersion = cleanText(pythonMetadata?.version);
  // Detached depth-one checkouts intentionally retain no tags or refs. Projects that derive their
  // package version through setuptools-scm would otherwise install as a low fallback version and
  // can reject their own test configuration. The locked SWE-bench task version supplies the same
  // source identity without exposing history or evaluator data.
  const setupEnv = {
    ...process.env,
    PYTHONNOUSERSITE: "1",
    ...taskVersionEnvironment(plan.metadata.version),
  };
  delete setupEnv.PYTHONPATH;
  if (cleanText(plan.metadata.version) === undefined) {
    delete setupEnv.SETUPTOOLS_SCM_PRETEND_VERSION;
  }
  const conda = condaCommand(options, setupEnv);
  rmSync(paths.environmentPath, { recursive: true, force: true });
  mkdirSync(paths.fixtureDirectory, { recursive: true });

  const packages = cleanText(spec?.packages);
  if (conda.command !== undefined) {
    if (packages === "environment.yml") {
      const environmentFile = fetchEnvironmentManifest(plan, official, log);
      if (spec.no_use_env === true) {
        runRecorded(log, conda.command, ["create", "--channel", "conda-forge", "--prefix", paths.environmentPath, `python=${pythonVersion}`, "-y"], { env: setupEnv });
        runRecorded(log, conda.command, ["env", "update", "--prefix", paths.environmentPath, "--file", environmentFile], { env: setupEnv });
      } else {
        runRecorded(log, conda.command, ["env", "create", "--prefix", paths.environmentPath, "--file", environmentFile], { env: setupEnv });
        runRecorded(log, conda.command, ["install", "--prefix", paths.environmentPath, `python=${pythonVersion}`, "-y"], { env: setupEnv });
      }
    } else {
      const channel = spec === null ? "--channel conda-forge " : "";
      const create = `${shellQuote(conda.command)} create ${channel}--prefix ${shellQuote(paths.environmentPath)} python=${shellQuote(pythonVersion ?? "3")} ${packages !== undefined && packages !== "requirements.txt" ? packages : ""} -y`;
      runRecorded(log, "/bin/bash", ["-c", create], { env: setupEnv });
    }
    const environmentPython = resolve(paths.environmentPath, "bin", "python");
    verifyPythonDevelopmentEnvironment(log, environmentPython, pythonMetadata, { env: setupEnv });
    if (packages === "requirements.txt" || spec === null) {
      const requirements = fetchRequirementsTree(plan, paths, log, official?.requirementPaths ?? DEFAULT_REQUIREMENT_PATHS);
      if (requirements === null && packages === "requirements.txt") {
        throw new Error("official TestSpec requirements file was not found at environmentSetupCommit");
      }
      if (requirements !== null) {
        runRecorded(log, environmentPython, ["-m", "pip", "install", "-r", requirements.localPath], { env: setupEnv });
      }
    }
    if (Array.isArray(spec?.pip_packages) && spec.pip_packages.length > 0) {
      runRecorded(log, environmentPython, ["-m", "pip", "install", ...spec.pip_packages.map(String)], { env: setupEnv });
    }
  } else {
    if (spec?.packages === "environment.yml") {
      const detail = conda.probe?.stderr || conda.probe?.error || "conda was not found";
      throw new Error(`official TestSpec requires environment.yml but no usable conda is available: ${detail}`);
    }
    const python = resolvePythonCommand(pythonVersion, options);
    // Validate the selected interpreter before asking it to create a venv. Otherwise an unavailable
    // historical Python can fail inside ensurepip with no evidence that the wrong host minor was
    // selected, which obscures the actionable prerequisite and may execute setup with the wrong ABI.
    verifyPythonDevelopmentEnvironment(log, python, pythonMetadata, { env: setupEnv });
    runRecorded(log, python, ["-m", "venv", paths.environmentPath], { env: setupEnv });
    const environmentPython = resolve(paths.environmentPath, "bin", "python");
    verifyPythonDevelopmentEnvironment(log, environmentPython, pythonMetadata, { env: setupEnv });
    if (packages === "requirements.txt" || spec === null) {
      const requirements = fetchRequirementsTree(plan, paths, log, official?.requirementPaths ?? DEFAULT_REQUIREMENT_PATHS);
      if (requirements === null && packages === "requirements.txt") {
        throw new Error("official TestSpec requirements file was not found at environmentSetupCommit");
      }
      if (requirements !== null) {
        runRecorded(log, environmentPython, ["-m", "pip", "install", "-r", requirements.localPath], { env: setupEnv });
      }
    } else if (packages !== undefined) {
      const installPackages = `${shellQuote(environmentPython)} -m pip install ${packages}`;
      runRecorded(log, "/bin/bash", ["-c", installPackages], { env: setupEnv });
    }
    if (Array.isArray(spec?.pip_packages) && spec.pip_packages.length > 0) {
      runRecorded(log, environmentPython, ["-m", "pip", "install", ...spec.pip_packages.map(String)], { env: setupEnv });
    }
  }

  const runEnv = {
    ...setupEnv,
    VIRTUAL_ENV: paths.environmentPath,
    PATH: `${resolve(paths.environmentPath, "bin")}:${process.env.PATH ?? ""}`,
  };
  const preInstallCommands = Array.isArray(spec?.pre_install) ? spec.pre_install.map(String) : [];
  for (const command of preInstallCommands) {
    runRecorded(log, "/bin/bash", ["-c", command], { cwd: paths.repoPath, env: runEnv });
  }
  const install = spec === null ? "python -m pip install -e ." : cleanText(spec.install);
  if (install !== undefined) {
    runRecorded(log, "/bin/bash", ["-c", install], { cwd: paths.repoPath, env: runEnv });
  }
  const repository = recordRepositorySetup(plan, log, runEnv);
  return {
    mode: spec === null
      ? (conda.command === undefined ? "isolated-venv-fallback" : "isolated-conda-fallback")
      : (conda.command === undefined ? "official-testspec-venv-fallback" : "official-testspec-conda-prefix"),
    python: resolve(paths.environmentPath, "bin", "python"),
    pythonVersion,
    pythonMetadata,
    condaProbe: conda.probe,
    repository,
    activate: activationCommand(plan),
    installCommand: install,
    preInstallCommands,
    evalCommands: Array.isArray(spec?.eval_commands) ? spec.eval_commands.map(String) : [],
    testCommand: benchmark.command,
    testDirectives: benchmark.directives,
  };
}

function verifyCheckout(plan, log) {
  const { repoPath } = plan.paths;
  const head = runRecorded(log, "git", ["-C", repoPath, "rev-parse", "HEAD"]).stdout.trim();
  const remotes = runRecorded(log, "git", ["-C", repoPath, "remote"]).stdout.trim().split("\n").filter(Boolean);
  const refs = runRecorded(log, "git", ["-C", repoPath, "for-each-ref", "--format=%(refname)"]).stdout.trim().split("\n").filter(Boolean);
  if (head !== plan.metadata.baseCommit && !head.startsWith(plan.metadata.baseCommit)) {
    throw new Error(`checkout HEAD ${head} does not match baseCommit ${plan.metadata.baseCommit}`);
  }
  if (remotes.length > 0) throw new Error(`SWE-bench checkout retained remotes: ${remotes.join(", ")}`);
  if (refs.length > 0) throw new Error(`SWE-bench checkout retained refs: ${refs.join(", ")}`);
  return { head, detached: true, remotes, refs };
}

function contextEnvironment(plan) {
  return {
    PYTHONPATH: null,
    PYTHONNOUSERSITE: "1",
    VIRTUAL_ENV: plan.paths.environmentPath,
    PATH: `${resolve(plan.paths.environmentPath, "bin")}:${process.env.PATH ?? ""}`,
    ...taskVersionEnvironment(plan.metadata.version),
  };
}

function activationCommand(plan) {
  const binPath = resolve(plan.paths.environmentPath, "bin");
  const taskVersion = cleanText(plan.metadata.version);
  const versionExport = taskVersion === undefined
    ? ""
    : `; export SETUPTOOLS_SCM_PRETEND_VERSION=${shellQuote(taskVersion)}`;
  return `export VIRTUAL_ENV=${shellQuote(plan.paths.environmentPath)}; export PATH=${shellQuote(binPath)}:"$PATH"; unset PYTHONPATH; export PYTHONNOUSERSITE=1${versionExport}`;
}

function writeContext(plan, context) {
  mkdirSync(plan.paths.fixtureDirectory, { recursive: true });
  writeFileSync(plan.paths.commandContextPath, `${JSON.stringify(context, null, 2)}\n`);
}

export function provisionSWEbenchEnvironment(task, workspace, options = {}) {
  const plan = makeSWEbenchEnvironmentPlan(task, workspace, options);
  if (plan === null) return null;
  const commandLog = [];
  const context = {
    ...plan,
    status: options.dryRun === true ? "dry-run" : "provisioning",
    commandLog,
    createdAt: new Date().toISOString(),
    modelSandboxEnvironment: plan.containerImage === null ? {} : containerModelEnvironment(plan.metadata.version),
    commandContext: {
      cwd: plan.paths.repoPath,
      activate: activationCommand(plan),
      test: null,
      environment: contextEnvironment(plan),
    },
  };
  writeContext(plan, context);
  if (options.dryRun === true) return context;
  try {
    if (existsSync(plan.paths.repoPath)) {
      throw new Error(`refusing to overwrite existing SWE-bench checkout: ${plan.paths.repoPath}`);
    }
    // Ask the host whether it can run containers at all BEFORE cloning a repo
    // into it. A restarting daemon otherwise costs a full checkout before it is
    // discovered, and is then reported as a SWE-bench setup failure rather than
    // as the host event it is.
    if (plan.containerImage !== null) {
      // Clear any container a previous crashed run left holding this task's
      // lease, before adding more load to a host that may already be saturated
      // by exactly that.
      const reaped = reapSWEbenchContainers(swebenchLeaseScope(plan));
      if (reaped.length > 0) {
        commandLog.push({
          command: `docker rm --force (${reaped.length} orphaned lease container(s))`,
          startedAt: new Date().toISOString(),
          status: 0,
          stdout: reaped.join(" "),
          stderr: "",
        });
      }
      const readiness = swebenchDockerReadiness(options.env ?? process.env);
      if (!readiness.ok) {
        throw new Error(
          `SWE-bench provisioning requires a reachable docker daemon: ${dockerFailureDetail(readiness.result)}${retryDescription(readiness)}`,
        );
      }
      commandLog.push({
        command: "docker version --format {{.Server.Version}}",
        startedAt: new Date().toISOString(),
        status: 0,
        stdout: String(readiness.result?.stdout ?? "").trim().slice(0, 200),
        stderr: "",
        attempts: readiness.attempts,
        waitedMs: readiness.waitedMs,
      });
    }
    mkdirSync(plan.paths.workspace, { recursive: true });
    for (const item of plan.checkoutCommands) {
      runRecorded(commandLog, item.command, item.args);
      if (item.args.includes("checkout")) rmSync(resolve(plan.paths.repoPath, ".git", "FETCH_HEAD"), { force: true });
    }
    const checkout = verifyCheckout(plan, commandLog);
    const official = loadOfficialSpec(plan, commandLog, options);
    const setup = setupEnvironment(plan, official, commandLog, options);
    if (setup.repository !== undefined) {
      setup.evaluationTemplate = createSWEbenchEvaluationTemplate(
        plan.paths.repoPath,
        plan.paths.evaluationTemplatePath,
        setup.repository.head,
        plan.metadata.baseCommit,
      );
    }
    Object.assign(context, {
      status: "ready",
      checkout,
      setup,
      modelSandboxEnvironment: setup.modelSandboxEnvironment ?? {},
      officialSpec: official === null ? null : {
        sourceCommit: SWEBENCH_HARNESS_COMMIT,
        sourceSha256: SWEBENCH_PYTHON_SPECS_SHA256,
        python: official.spec.python,
        packages: official.spec.packages,
        pipPackages: official.spec.pip_packages,
        preInstallCommands: official.spec.pre_install,
        install: official.spec.install,
        evalCommands: official.spec.eval_commands,
        testCommand: official.spec.test_cmd,
        requirementPaths: official.requirementPaths,
        environmentYmlPaths: official.environmentYmlPaths,
      },
      commandContext: {
        cwd: plan.paths.repoPath,
        activate: setup.activate,
        test: setup.testCommand,
        environment: contextEnvironment(plan),
      },
    });
  } catch (error) {
    context.status = "failed";
    context.error = error instanceof Error ? error.message : String(error);
  }
  writeContext(plan, context);
  return context;
}

export function swebenchChildEnvironment(context, baseEnv = process.env) {
  if (context?.status !== "ready") return {};
  if (context.containerImage !== null) {
    return {
      PYTHONNOUSERSITE: "1",
    };
  }
  const env = {
    VIRTUAL_ENV: context.paths.environmentPath,
    PYTHONNOUSERSITE: "1",
    PATH: `${resolve(context.paths.environmentPath, "bin")}:${baseEnv.PATH ?? ""}`,
    OMEGA_SWEBENCH_COMMAND_CONTEXT: context.paths.commandContextPath,
    ...taskVersionEnvironment(context.metadata?.version),
  };
  return env;
}

export function swebenchPromptContext(context) {
  if (context?.status !== "ready" && context?.status !== "dry-run") return "";
  return [
    "The harness has prepared the exact historical checkout as the current workspace; do not clone another copy.",
    "A task-specific isolated environment is already first on PATH with PYTHONPATH cleared and PYTHONNOUSERSITE=1.",
    "Run relevant repository tests, but do not search for benchmark metadata or hidden evaluator tests.",
  ].join(" ");
}

function gitOutput(args, options = {}) {
  const run = spawnSync("git", args, {
    cwd: options.cwd,
    env: options.env,
    env: options.env,
    encoding: options.encoding ?? "utf8",
    input: options.input,
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run.status !== 0 || run.error !== undefined) {
    const detail = run.error?.message ?? String(run.stderr || run.stdout || "").trim().slice(-2000);
    throw new Error(`git ${args.join(" ")} failed: ${detail || `exit ${run.status}`}`);
  }
  return run.stdout;
}

function splitNulPaths(output) {
  return Buffer.from(output).toString("utf8").split("\0").filter(Boolean);
}

function excludedRepositoryArtifact(path) {
  const normalized = repositoryPath(path);
  const segments = normalized.split("/");
  return segments.some((segment) => TRUSTED_ARTIFACT_EXCLUDED_SEGMENTS.has(segment))
    || TRUSTED_ARTIFACT_EXCLUDED_FILES.test(segments.at(-1) ?? "");
}

function repositoryOtherFiles(repo, { ignored }) {
  const args = [
    "ls-files",
    "--others",
    ...(ignored ? ["--ignored"] : []),
    "--exclude-standard",
    "-z",
    "--",
    ".",
    ":(exclude).swebench-env",
    ":(exclude).swebench-env/**",
    ":(exclude).omega",
    ":(exclude).omega/**",
    ":(glob,exclude)**/node_modules/**",
    ":(glob,exclude)**/__pycache__/**",
  ];
  return splitNulPaths(gitOutput(args, { cwd: repo, encoding: "buffer" }))
    .map((path) => repositoryPath(path))
    .filter((path) => !excludedRepositoryArtifact(path));
}

function assertSafeRepositorySymlink(path, target) {
  if (posix.isAbsolute(target)) {
    throw new Error(`repository artifact symlink is absolute: ${path} -> ${target}`);
  }
  const resolvedTarget = posix.normalize(posix.join(posix.dirname(path), target));
  if (resolvedTarget === ".." || resolvedTarget.startsWith("../")) {
    throw new Error(`repository artifact symlink escapes the repository: ${path} -> ${target}`);
  }
}

function copyRepositoryArtifact(sourceRepo, destinationRepo, path) {
  const normalized = repositoryPath(path);
  const source = resolve(sourceRepo, normalized);
  const destination = resolve(destinationRepo, normalized);
  const stat = lstatSync(source);
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error(`unsupported repository artifact type: ${normalized}`);
  }
  if (stat.isSymbolicLink()) assertSafeRepositorySymlink(normalized, readlinkSync(source));
  if (existsSync(destination)) {
    throw new Error(`repository artifact would overwrite an existing template path: ${normalized}`);
  }
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, {
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
}

export function createSWEbenchEvaluationTemplate(sourceRepo, bundlePath, baseline, sourceBaseCommit = baseline) {
  assertCommit("post-setup baseline", baseline);
  assertCommit("source base commit", sourceBaseCommit);
  const stagingPath = `${bundlePath}.staging`;
  rmSync(stagingPath, { recursive: true, force: true });
  rmSync(bundlePath, { force: true });
  mkdirSync(dirname(bundlePath), { recursive: true });
  try {
    gitOutput(["clone", "--quiet", "--no-hardlinks", sourceRepo, stagingPath]);
    gitOutput(["checkout", "--quiet", "--detach", baseline], { cwd: stagingPath });
    const artifactPaths = [...new Set([
      ...repositoryOtherFiles(sourceRepo, { ignored: false }),
      ...repositoryOtherFiles(sourceRepo, { ignored: true }),
    ])].sort();
    for (const path of artifactPaths) copyRepositoryArtifact(sourceRepo, stagingPath, path);
    gitOutput(["add", "--all", "--force", "--", "."], { cwd: stagingPath });
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "SWE-bench",
      GIT_AUTHOR_EMAIL: "setup@swebench.config",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "SWE-bench",
      GIT_COMMITTER_EMAIL: "setup@swebench.config",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    };
    const sourceBaseTree = String(gitOutput(["rev-parse", `${sourceBaseCommit}^{tree}`], { cwd: stagingPath })).trim();
    const baseSnapshot = String(gitOutput(["commit-tree", sourceBaseTree], {
      cwd: stagingPath,
      env: commitEnv,
      input: "SWE-bench trusted source snapshot\n",
    })).trim();
    const templateTree = String(gitOutput(["write-tree"], { cwd: stagingPath })).trim();
    const head = String(gitOutput(["commit-tree", templateTree, "-p", baseSnapshot], {
      cwd: stagingPath,
      env: commitEnv,
      input: "SWE-bench private evaluation template\n",
    })).trim();
    gitOutput(["reset", "--quiet", "--hard", head], { cwd: stagingPath });
    gitOutput(["branch", "--force", EVALUATION_TEMPLATE_REF.slice("refs/heads/".length), head], { cwd: stagingPath });
    gitOutput(["bundle", "create", bundlePath, EVALUATION_TEMPLATE_REF], { cwd: stagingPath });
    gitOutput(["bundle", "verify", bundlePath], { cwd: stagingPath });
    chmodSync(bundlePath, 0o444);
    return {
      kind: "swebench-evaluation-template/v1",
      baseline,
      sourceBaseCommit,
      baseSnapshot,
      head,
      ref: EVALUATION_TEMPLATE_REF,
      artifactCount: artifactPaths.length,
      artifactPaths,
    };
  } finally {
    rmSync(stagingPath, { recursive: true, force: true });
  }
}

function pathsCollide(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function copyAgentUntrackedFiles(sourceRepo, evaluationRepo, protectedPaths = []) {
  const output = gitOutput([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
    ":(exclude).swebench-env",
    ":(exclude).swebench-env/**",
    ":(exclude).omega",
    ":(exclude).omega/**",
  ], {
    cwd: sourceRepo,
    encoding: "buffer",
  });
  for (const entry of splitNulPaths(output)) {
    const normalized = repositoryPath(entry);
    if (excludedRepositoryArtifact(normalized)) continue;
    if (protectedPaths.some((path) => pathsCollide(normalized, path))) continue;
    copyRepositoryArtifact(sourceRepo, evaluationRepo, normalized);
  }
}

export function swebenchHiddenEvaluationDockerArgs(context, command) {
  return [
    "run",
    "--rm",
    "--init",
    "--platform",
    MODEL_SANDBOX_PLATFORM,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=1g",
    "--network",
    "none",
    ...dockerIdentityArgs(),
    "--env",
    "HOME=/tmp",
    "--env",
    "PYTHONNOUSERSITE=1",
    "--env",
    "PYTHONDONTWRITEBYTECODE=1",
    "--env",
    "PYTEST_ADDOPTS=-o cache_dir=/tmp/pytest-cache",
    "--env",
    "VIRTUAL_ENV=/workspace/.swebench-env",
    "--env",
    "PATH=/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin",
    ...dockerTaskVersionArgs(context.metadata?.version),
    "-v",
    `${context.paths.evaluationRepoPath}:/workspace:ro`,
    "-v",
    `${context.paths.evaluationEnvironmentPath}:/workspace/.swebench-env:ro`,
    "-w",
    "/workspace",
    context.containerImage,
    "/bin/bash",
    ...swebenchContainerShellArgs(command),
  ];
}

export function swebenchHiddenPreparationDockerArgs(context, command) {
  return [
    "run",
    "--rm",
    "--init",
    "--platform",
    MODEL_SANDBOX_PLATFORM,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--tmpfs",
    SWEBENCH_SETUP_TMPFS,
    "--network",
    "none",
    ...dockerIdentityArgs(),
    "--env",
    "HOME=/tmp",
    "--env",
    "PYTHONNOUSERSITE=1",
    "--env",
    "PIP_NO_BUILD_ISOLATION=1",
    "--env",
    "PIP_NO_INDEX=1",
    "--env",
    "VIRTUAL_ENV=/workspace/.swebench-env",
    "--env",
    "PATH=/workspace/.swebench-env/bin:/usr/local/bin:/usr/bin:/bin",
    ...dockerTaskVersionArgs(context.metadata?.version),
    "-v",
    `${context.paths.evaluationRepoPath}:/workspace`,
    "-v",
    `${context.paths.evaluationEnvironmentPath}:/workspace/.swebench-env`,
    "-w",
    "/workspace",
    context.containerImage,
    "/bin/bash",
    ...swebenchContainerShellArgs(command),
  ];
}

export function swebenchOfflineEvaluationInstallCommand(command) {
  return String(command).replace(
    /^(\s*(?:(?:python\S*)\s+-m\s+pip|pip)\s+install)\b/,
    "$1 --no-build-isolation --force-reinstall --no-deps",
  );
}

/**
 * A docker run in the GRADING phase, retried on the same unreachable-only
 * subset as provisioning.
 *
 * This one matters more than provisioning: the agent has already done the whole
 * task by the time these run, so a daemon blip here destroys completed work and
 * records the attempt as ungraded (`evaluator_ran:false`) rather than as a
 * result. Same narrow contract — only signatures that PROVE the call never
 * reached the daemon are replayed, because an evaluation container that half-ran
 * must not be silently repeated.
 */
function runGradingDocker(context, args, env = process.env) {
  const scope = swebenchLeaseScope(context);
  const name = swebenchLeaseName(scope);
  const leased = [...args];
  leased.splice(1, 0, ...swebenchLeaseArgs(scope, name));
  const outcome = retryTransientDocker({
    policy: dockerReadinessPolicy(env),
    retryable: isDockerDaemonUnreachable,
    attempt: () => spawnSync("docker", leased, {
      encoding: "utf8",
      timeout: 20 * 60_000,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    }),
    succeeded: (run) => run?.error === undefined && run?.status === 0,
  });
  if (!outcome.ok) removeContainer(name);
  return outcome.result;
}

function runHiddenContainerPreparation(context, command) {
  return runGradingDocker(context, swebenchHiddenPreparationDockerArgs(context, command));
}

function runHiddenContainerEvaluation(context, command) {
  return runGradingDocker(context, swebenchHiddenEvaluationDockerArgs(context, command));
}

function cloneSWEbenchEvaluationTemplate(context, destination) {
  const template = context.setup?.evaluationTemplate;
  if (template?.kind !== "swebench-evaluation-template/v1" || !existsSync(context.paths.evaluationTemplatePath)) {
    throw new Error("private SWE-bench evaluation template is missing");
  }
  const branch = String(template.ref ?? EVALUATION_TEMPLATE_REF).replace(/^refs\/heads\//, "");
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(dirname(destination), { recursive: true });
  gitOutput([
    "clone",
    "--quiet",
    "--no-hardlinks",
    "--single-branch",
    "--branch",
    branch,
    context.paths.evaluationTemplatePath,
    destination,
  ]);
  gitOutput(["checkout", "--quiet", "--detach", template.head], { cwd: destination });
  const actualHead = String(gitOutput(["rev-parse", "HEAD"], { cwd: destination })).trim();
  if (actualHead !== template.head) throw new Error("private SWE-bench evaluation template head changed");
}

function applySWEbenchCandidateChanges(context) {
  const baseline = context.setup?.evaluationTemplate?.baseline ?? context.setup?.repository?.head;
  if (typeof baseline !== "string" || baseline.length === 0) {
    throw new Error("missing post-setup baseline commit");
  }
  const patch = gitOutput([
    "diff",
    "--binary",
    baseline,
    "--",
    ".",
    ":(exclude).swebench-env",
    ":(exclude).swebench-env/**",
    ":(exclude).omega",
    ":(exclude).omega/**",
    ":(exclude).tui-sim-fixture",
    ":(exclude).tui-sim-fixture/**",
  ], { cwd: context.paths.repoPath });
  if (String(patch).length > 0) {
    gitOutput(["apply", "--binary", "--whitespace=nowarn", "-"], {
      cwd: context.paths.evaluationRepoPath,
      input: patch,
    });
  }
  copyAgentUntrackedFiles(
    context.paths.repoPath,
    context.paths.evaluationRepoPath,
    context.setup?.evaluationTemplate?.artifactPaths ?? [],
  );
}

function hiddenPatchPaths(context, hiddenTestPatch) {
  const probePath = `${context.paths.evaluationRepoPath}.hidden-patch-probe`;
  try {
    cloneSWEbenchEvaluationTemplate(context, probePath);
    gitOutput(["checkout", "--quiet", "--detach", context.setup.evaluationTemplate.baseSnapshot], { cwd: probePath });
    gitOutput(["apply", "--binary", "--index", "--whitespace=nowarn", "-"], {
      cwd: probePath,
      input: hiddenTestPatch,
    });
    return splitNulPaths(gitOutput([
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "-z",
    ], { cwd: probePath, encoding: "buffer" })).map((path) => {
      const normalized = repositoryPath(path);
      if (normalized === ".") throw new Error("hidden test patch targets the repository root");
      return normalized;
    });
  } finally {
    rmSync(probePath, { recursive: true, force: true });
  }
}

function baseCommitContainsPath(context, path) {
  return Buffer.from(gitOutput([
    "ls-tree",
    "-z",
    "--full-tree",
    context.setup.evaluationTemplate.baseSnapshot,
    "--",
    path,
  ], { cwd: context.paths.evaluationRepoPath, encoding: "buffer" })).length > 0;
}

function canonicalizeHiddenPatchPaths(context, hiddenTestPatch) {
  const paths = hiddenPatchPaths(context, hiddenTestPatch);
  for (const path of paths) {
    if (baseCommitContainsPath(context, path)) {
      gitOutput(["checkout", "--quiet", context.setup.evaluationTemplate.baseSnapshot, "--", path], {
        cwd: context.paths.evaluationRepoPath,
      });
      continue;
    }
    gitOutput(["rm", "--quiet", "-r", "--force", "--ignore-unmatch", "--", path], {
      cwd: context.paths.evaluationRepoPath,
    });
    rmSync(resolve(context.paths.evaluationRepoPath, path), { recursive: true, force: true });
  }
  gitOutput(["apply", "--binary", "--whitespace=nowarn", "-"], {
    cwd: context.paths.evaluationRepoPath,
    input: hiddenTestPatch,
  });
  return paths;
}

export function prepareSWEbenchEvaluationRepository(task, context, options = {}) {
  cloneSWEbenchEvaluationTemplate(context, context.paths.evaluationRepoPath);
  if (!existsSync(context.paths.evaluationEnvironmentTemplatePath)) {
    throw new Error("private SWE-bench evaluation environment template is missing");
  }
  copySWEbenchEvaluationEnvironment(
    context.paths.evaluationEnvironmentTemplatePath,
    context.paths.evaluationEnvironmentPath,
  );
  applySWEbenchCandidateChanges(context);
  const candidateArtifact = options.candidateArtifactPath === undefined
    ? undefined
    : writeSWEbenchCandidateArtifact(context, options.candidateArtifactPath);

  const evaluationInstall = cleanText(context.setup?.installCommand);
  let preparationRun;
  if (evaluationInstall !== undefined) {
    preparationRun = (options.runPreparation ?? runHiddenContainerPreparation)(
      context,
      swebenchOfflineEvaluationInstallCommand(evaluationInstall),
    );
    if (preparationRun.status !== 0 || preparationRun.error !== undefined) {
      return {
        ready: false,
        hiddenPatchApplied: false,
        evaluationEnvironmentPrepared: false,
        preparationRun,
        candidateArtifact,
      };
    }
  }

  const hiddenTestPatch = taskTestPatch(task);
  const hiddenPaths = hiddenTestPatch === undefined
    ? []
    : canonicalizeHiddenPatchPaths(context, hiddenTestPatch);
  return {
    ready: true,
    hiddenPatchApplied: hiddenTestPatch !== undefined,
    hiddenPaths,
    evaluationEnvironmentPrepared: evaluationInstall !== undefined,
    preparationRun,
    candidateArtifact,
  };
}

function writeRepositoryCandidateArtifact(repoPath, baseline, destination, metadata = {}) {
  gitOutput(["add", "--all", "--force", "--", "."], { cwd: repoPath });
  const patch = Buffer.from(gitOutput([
    "diff",
    "--cached",
    "--binary",
    "--full-index",
    "--no-renames",
    baseline,
    "--",
    ".",
  ], { cwd: repoPath, encoding: "buffer" }));
  const path = resolve(destination);
  const receiptPath = `${path}.json`;
  const receipt = {
    kind: "swebench-candidate-artifact/v1",
    path,
    receiptPath,
    sha256: createHash("sha256").update(patch).digest("hex"),
    bytes: patch.length,
    empty: patch.length === 0,
    baseline,
    ...metadata,
    createdAt: new Date().toISOString(),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, patch);
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function writeSWEbenchCandidateArtifact(context, destination) {
  const template = context.setup?.evaluationTemplate;
  if (template?.kind !== "swebench-evaluation-template/v1") {
    throw new Error("private SWE-bench evaluation template metadata is missing");
  }
  return writeRepositoryCandidateArtifact(
    context.paths.evaluationRepoPath,
    template.head,
    destination,
    { fidelity: "exact-pre-hidden-evaluation-snapshot" },
  );
}

export function captureSWEbenchCandidateArtifact(context, destination) {
  const temporaryRepoPath = `${context.paths.evaluationRepoPath}.candidate-artifact-${process.pid}`;
  const captureContext = {
    ...context,
    paths: { ...context.paths, evaluationRepoPath: temporaryRepoPath },
  };
  try {
    cloneSWEbenchEvaluationTemplate(captureContext, temporaryRepoPath);
    applySWEbenchCandidateChanges(captureContext);
    return writeSWEbenchCandidateArtifact(captureContext, destination);
  } finally {
    rmSync(temporaryRepoPath, { recursive: true, force: true });
  }
}

export function reconstructLegacySWEbenchCandidateArtifact(context, hiddenTestPatch, destination) {
  const configuredBaseline = cleanText(context?.setup?.repository?.head);
  const evaluationRepoPath = cleanText(context?.paths?.evaluationRepoPath);
  if (configuredBaseline === undefined || evaluationRepoPath === undefined || !existsSync(evaluationRepoPath)) {
    throw new Error("legacy SWE-bench candidate reconstruction requires the evaluated repository and baseline");
  }
  assertCommit("legacy evaluation baseline", configuredBaseline);
  let baseline = configuredBaseline;
  try {
    gitOutput(["rev-parse", "--verify", `${configuredBaseline}^{commit}`], { cwd: evaluationRepoPath });
  } catch {
    baseline = String(gitOutput(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: evaluationRepoPath })).trim();
  }
  const temporaryRepoPath = `${evaluationRepoPath}.candidate-reconstruction-${process.pid}`;
  rmSync(temporaryRepoPath, { recursive: true, force: true });
  try {
    gitOutput(["clone", "--quiet", "--no-hardlinks", evaluationRepoPath, temporaryRepoPath]);
    gitOutput(["checkout", "--quiet", "--detach", baseline], { cwd: temporaryRepoPath });
    const evaluatedPatch = gitOutput([
      "diff",
      "--binary",
      "--full-index",
      "--no-renames",
      baseline,
      "--",
      ".",
      ":(exclude).omega",
      ":(exclude).omega/**",
      ":(exclude).swebench-env",
      ":(exclude).swebench-env/**",
    ], { cwd: evaluationRepoPath, encoding: "buffer" });
    if (Buffer.from(evaluatedPatch).length > 0) {
      gitOutput(["apply", "--binary", "--whitespace=nowarn", "-"], {
        cwd: temporaryRepoPath,
        input: evaluatedPatch,
      });
    }
    copyAgentUntrackedFiles(evaluationRepoPath, temporaryRepoPath);
    const hiddenPatch = typeof hiddenTestPatch === "string" ? hiddenTestPatch : "";
    if (hiddenPatch.length > 0) {
      gitOutput(["apply", "--reverse", "--binary", "--whitespace=nowarn", "-"], {
        cwd: temporaryRepoPath,
        input: hiddenPatch,
      });
    }
    return writeRepositoryCandidateArtifact(
      temporaryRepoPath,
      baseline,
      destination,
      {
        fidelity: "legacy-evaluated-repository-reconstruction",
        limitation: "The original model workspace was unavailable; setup-time mutations and candidate edits to evaluator-owned test paths may not be recoverable.",
      },
    );
  } finally {
    rmSync(temporaryRepoPath, { recursive: true, force: true });
  }
}

function disposableSWEbenchTargets(context) {
  const paths = context?.paths ?? {};
  const workspace = resolve(String(paths.workspace ?? ""));
  const repoPath = resolve(String(paths.repoPath ?? ""));
  const fixtureDirectory = resolve(String(paths.fixtureDirectory ?? ""));
  if (workspace === resolve("/") || repoPath === resolve("/") || !repoPath.startsWith(`${workspace}/`)) {
    throw new Error("refusing unsafe SWE-bench workspace cleanup paths");
  }
  const privateTargets = [
    ["conda-package-cache", resolve(fixtureDirectory, "conda-pkgs")],
    ["evaluation-environment-template", paths.evaluationEnvironmentTemplatePath],
    ["evaluation-environment", paths.evaluationEnvironmentPath],
    ["evaluation-repository", paths.evaluationRepoPath],
  ]
    .filter(([, value]) => cleanText(value) !== undefined)
    .map(([name, value]) => [name, resolve(String(value))]);
  if (fixtureDirectory === resolve("/") || privateTargets.some(([, path]) => !path.startsWith(`${fixtureDirectory}/`))) {
    throw new Error("refusing unsafe SWE-bench private cleanup paths");
  }
  return [
    ...privateTargets.map(([name, path]) => ({ name, path })),
    { name: "model-workspace", path: workspace },
  ];
}

export function cleanupSWEbenchDisposables(context, options = {}) {
  if (context === null || context === undefined) return undefined;
  const retained = options.retain === true;
  const receipt = {
    kind: "swebench-disposable-retention/v1",
    retained,
    ok: true,
    targets: [],
    completedAt: new Date().toISOString(),
  };
  try {
    // Containers first: a live container holding this task's workspace as a
    // bind mount is why an orphan is not merely wasted CPU. Always swept, even
    // when the disposables are RETAINED for inspection — retention is about
    // files on disk, never about leaving a container running on a shared daemon.
    if (context.containerImage !== null && context.containerImage !== undefined) {
      receipt.reapedContainers = reapSWEbenchContainers(swebenchLeaseScope(context));
    }
    for (const target of disposableSWEbenchTargets(context)) {
      const existed = existsSync(target.path);
      if (existed && !retained) rmSync(target.path, { recursive: true, force: true });
      const removed = existed && !retained && !existsSync(target.path);
      const targetReceipt = { ...target, existed, removed, retained: existed && retained };
      receipt.targets.push(targetReceipt);
      if (existed && !retained && !removed) receipt.ok = false;
    }
  } catch (error) {
    receipt.ok = false;
    receipt.error = error instanceof Error ? error.message : String(error);
  }
  return receipt;
}

export function evaluateSWEbenchEnvironment(task, context, options = {}) {
  if (!isSWEbenchTask(task)) return undefined;
  if (context?.status !== "ready" || context.containerImage === null) {
    return {
      kind: "swebench-hidden-tests/v1",
      required: true,
      pass: false,
      error: "isolated SWE-bench environment was not ready for post-agent evaluation",
    };
  }
  const testCommand = cleanText(context.commandContext?.test);
  if (testCommand === undefined) {
    return {
      kind: "swebench-hidden-tests/v1",
      required: true,
      pass: false,
      error: "the pinned TestSpec did not provide a hidden test command",
    };
  }
  try {
    const prepared = prepareSWEbenchEvaluationRepository(task, context, {
      candidateArtifactPath: options.candidateArtifactPath,
    });
    if (!prepared.ready) {
      const run = prepared.preparationRun;
      return {
        kind: "swebench-hidden-tests/v1",
        required: true,
        pass: false,
        status: run?.status,
        signal: run?.signal,
        error: run?.error?.message ?? "private evaluation install failed",
        hiddenPatchApplied: false,
        evaluationEnvironmentPrepared: false,
        candidateArtifact: prepared.candidateArtifact,
        stdoutPreview: String(run?.stdout ?? "").slice(-4000),
        stderrPreview: String(run?.stderr ?? "").slice(-4000),
      };
    }
    const run = runHiddenContainerEvaluation(context, testCommand);
    return {
      kind: "swebench-hidden-tests/v1",
      required: true,
      pass: run.status === 0 && run.error === undefined,
      status: run.status,
      signal: run.signal,
      error: run.error?.message,
      hiddenPatchApplied: prepared.hiddenPatchApplied,
      evaluationEnvironmentPrepared: prepared.evaluationEnvironmentPrepared,
      candidateArtifact: prepared.candidateArtifact,
      stdoutPreview: String(run.stdout ?? "").slice(-4000),
      stderrPreview: String(run.stderr ?? "").slice(-4000),
    };
  } catch (error) {
    return {
      kind: "swebench-hidden-tests/v1",
      required: true,
      pass: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args[0] === "--dry-run";
  const offset = dryRun ? 1 : 0;
  const specPath = args[offset];
  const workspace = args[offset + 1];
  if (specPath === undefined || workspace === undefined) {
    console.error("usage: node swebench-environment.mjs [--dry-run] <task.json> <workspace>");
    process.exit(2);
  }
  const task = JSON.parse(readFileSync(specPath, "utf8"));
  const result = provisionSWEbenchEnvironment(task, workspace, { dryRun });
  console.log(JSON.stringify(result, null, 2));
  if (result?.status === "failed") process.exitCode = 1;
}
