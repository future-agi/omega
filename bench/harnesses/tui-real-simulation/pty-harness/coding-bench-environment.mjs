// Coding bundle (LiveCodeBench / BigCodeBench / EvalPlus) grading environments.
// One concern: provision a nonce-labelled python grading container lease, write
// the model's final-answer code plus the official deterministic test material
// into it, run the official checker, and return {kind, required, pass, evidence}.
//
// Official checkers, per sub-bench:
// - livecodebench: the vendored, byte-identical official
//   lcb_runner/evaluation/testing_util.py `run_test` (pass iff every test is
//   True). Reference test material is loaded operator-side from the pinned
//   dataset cache slice and never appears in results.
// - bigcodebench: the row's official `test` unittest.TestCases executed via
//   unittest (pass iff wasSuccessful()), exactly the official evaluate rule.
// - evalplus (HumanEval+ / MBPP+): the row's official augmented `test` code;
//   HumanEval+ additionally invokes check(entry_point). Pass iff the program
//   raises nothing.
//
// Mirrors terminal-bench-environment.mjs discipline: content-addressed
// material, nonce-labelled container lease with owned-label assertion before
// any touch, deterministic evaluator, flag-gated gold self-check, and
// public receipts that never carry reference material.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dockerReadinessPolicy,
  isDockerDaemonUnreachable,
  retryDescription,
  retryTransientDocker,
} from "./docker-readiness.mjs";

export const CODING_BENCH_SUBBENCHES = Object.freeze(["livecodebench", "bigcodebench", "evalplus"]);
export const CODING_BENCH_RUNTIME = "coding-bench-answer-runtime/v1";
export const CODING_BENCH_ENVIRONMENT_KIND = "coding-bench-environment/v1";
export const LIVECODEBENCH_TESTS_KIND = "livecodebench-tests/v1";
export const BIGCODEBENCH_TESTS_KIND = "bigcodebench-tests/v1";
export const EVALPLUS_TESTS_KIND = "evalplus-tests/v1";
export const CODING_BENCH_GOLD_CHECK_KIND = "coding-bench-gold-check/v1";
export const CODING_BENCH_GOLD_ENV = "TUI_SIM_CODING_BENCH_GOLD";
export const CODING_BENCH_CACHE_ENV = "TUI_SIM_CORPUS_CACHE";
export const CODING_BENCH_MANAGED_LABEL = "omega.tui-sim.coding-bench.factory";
export const CODING_BENCH_MANAGED_LABEL_VALUE = "docker-lease-v1";
export const CODING_BENCH_NONCE_LABEL = "omega.tui-sim.coding-bench.nonce";
export const CODING_BENCH_TASK_LABEL = "omega.tui-sim.coding-bench.task-id";
export const CODING_BENCH_LEASE_LABEL = "omega.tui-sim.coding-bench.lease-id";

const CONTAINER_GRADER_DIR = "/omega-grader";
const CONTAINER_RESULT_PATH = "/omega-grader/result.json";
const here = dirname(fileURLToPath(import.meta.url));
export const LCB_TESTING_UTIL_PATH = resolve(here, "coding-bench-lcb-testing-util.py");

// BigCodeBench rows declare import names; pip needs distribution names. Import
// names missing from this map are assumed stdlib (python 3.11) and installed
// nothing; a genuinely missing module then fails the official tests loudly
// rather than silently passing.
export const BIGCODEBENCH_PIP_NAME_MAP = Object.freeze({
  Crypto: "pycryptodome",
  Levenshtein: "Levenshtein",
  PIL: "Pillow",
  blake3: "blake3",
  bs4: "beautifulsoup4",
  chardet: "chardet",
  cryptography: "cryptography",
  cv2: "opencv-python-headless",
  dateutil: "python-dateutil",
  django: "Django",
  docx: "python-docx",
  faker: "Faker",
  flask: "Flask",
  flask_login: "Flask-Login",
  flask_mail: "Flask-Mail",
  flask_restful: "Flask-RESTful",
  flask_wtf: "Flask-WTF",
  folium: "folium",
  gensim: "gensim",
  geopandas: "geopandas",
  geopy: "geopy",
  holidays: "holidays",
  keras: "keras",
  librosa: "librosa",
  lxml: "lxml",
  matplotlib: "matplotlib",
  mechanize: "mechanize",
  mpl_toolkits: "matplotlib",
  natsort: "natsort",
  nltk: "nltk",
  numpy: "numpy",
  openpyxl: "openpyxl",
  pandas: "pandas",
  prettytable: "prettytable",
  psutil: "psutil",
  pyquery: "pyquery",
  pytesseract: "pytesseract",
  python_http_client: "python-http-client",
  pytz: "pytz",
  regex: "regex",
  requests: "requests",
  rsa: "rsa",
  scipy: "scipy",
  seaborn: "seaborn",
  sendgrid: "sendgrid",
  shapely: "shapely",
  skimage: "scikit-image",
  sklearn: "scikit-learn",
  soundfile: "soundfile",
  statsmodels: "statsmodels",
  sympy: "sympy",
  tensorflow: "tensorflow",
  textblob: "textblob",
  texttable: "texttable",
  werkzeug: "Werkzeug",
  wikipedia: "wikipedia",
  wordcloud: "wordcloud",
  wordninja: "wordninja",
  wtforms: "WTForms",
  xlwt: "xlwt",
  xmltodict: "xmltodict",
  yaml: "PyYAML",
});

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function isCodingBenchTask(task) {
  return CODING_BENCH_SUBBENCHES.includes(String(task?.family ?? "")) && isRecord(task?.codingBench);
}

export function codingBenchSubbench(task) {
  const subbench = cleanText(task?.codingBench?.subbench) ?? cleanText(task?.family);
  if (!CODING_BENCH_SUBBENCHES.includes(subbench)) {
    throw new Error(`unknown coding-bench sub-bench: ${String(subbench)}`);
  }
  return subbench;
}

export function codingBenchTestsKind(subbench) {
  if (subbench === "livecodebench") return LIVECODEBENCH_TESTS_KIND;
  if (subbench === "bigcodebench") return BIGCODEBENCH_TESTS_KIND;
  return EVALPLUS_TESTS_KIND;
}

/**
 * The model's final answer IS the solution. Take the last fenced python code
 * block; fall back to the last generic fence, then to the raw text. The turn
 * text states this contract explicitly.
 */
export function extractCodingBenchAnswerCode(answer) {
  const text = String(answer ?? "");
  const fences = [...text.matchAll(/```([A-Za-z0-9_+-]*)[^\S\n]*\n([\s\S]*?)```/gu)];
  const python = fences.filter((match) => /^(python|py|python3)$/iu.test(match[1] ?? ""));
  const pick = python.at(-1) ?? fences.at(-1);
  const code = (pick?.[2] ?? text).trim();
  if (code.length === 0) throw new Error("the final answer contains no code to grade");
  return code;
}

export function defaultCodingBenchCacheDir(env = process.env) {
  return resolve(
    env[CODING_BENCH_CACHE_ENV] ??
    resolve(env.XDG_CACHE_HOME ?? resolve(homedir(), ".cache"), "omega", "tui-real-simulation"),
  );
}

/**
 * LiveCodeBench reference tests stay by-reference: the record pins the pinned
 * cache jsonl file plus the exact byte slice and its sha256. Read exactly that
 * slice, verify the hash, and hand back the raw official test strings.
 */
export function loadLiveCodeBenchRowMaterial(task, options = {}) {
  const ref = task?.codingBench?.testsRef;
  if (!isRecord(ref)) throw new Error("LiveCodeBench task has no codingBench.testsRef");
  const cacheDir = resolve(options.cacheDir ?? defaultCodingBenchCacheDir(options.env ?? process.env));
  const file = resolve(cacheDir, cleanText(ref.cacheFile) ?? "");
  if (!existsSync(file)) throw new Error(`LiveCodeBench dataset cache file is missing: ${file}`);
  const byteOffset = Number(ref.byteOffset);
  const byteLength = Number(ref.byteLength);
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || !Number.isInteger(byteLength) || byteLength < 2) {
    throw new Error("LiveCodeBench testsRef byte slice is invalid");
  }
  const buffer = Buffer.alloc(byteLength);
  const fd = openSync(file, "r");
  try {
    const read = readSync(fd, buffer, 0, byteLength, byteOffset);
    if (read !== byteLength) throw new Error(`LiveCodeBench row slice truncated: read ${read}/${byteLength} bytes`);
  } finally {
    closeSync(fd);
  }
  if (sha256Hex(buffer) !== ref.rowSha256) {
    throw new Error(`LiveCodeBench row slice does not match its locked sha256 for ${task.id}`);
  }
  const row = JSON.parse(buffer.toString("utf8"));
  const publicRaw = String(row.public_test_cases ?? "");
  const privateRaw = String(row.private_test_cases ?? "");
  const testsSha256 = sha256Hex(`${publicRaw}\n${privateRaw}`);
  const lockedTestsSha256 = cleanText(ref.testsSha256) ?? cleanText(task.evaluator?.testsSha256);
  if (lockedTestsSha256 !== undefined && lockedTestsSha256 !== testsSha256) {
    throw new Error(`LiveCodeBench test material drifted from its locked hash for ${task.id}`);
  }
  let metadata = {};
  try {
    metadata = JSON.parse(String(row.metadata ?? "{}"));
  } catch {
    metadata = {};
  }
  return {
    questionId: String(row.question_id ?? ""),
    publicTestCasesRaw: publicRaw,
    privateTestCasesRaw: privateRaw,
    fnName: cleanText(metadata.func_name) ?? null,
    testsSha256,
  };
}

function normalizedRun(result) {
  return {
    status: Number.isInteger(result?.status) ? result.status : (result?.error === undefined ? 0 : null),
    signal: result?.signal ?? null,
    stdout: String(result?.stdout ?? ""),
    stderr: String(result?.stderr ?? ""),
    error: result?.error,
  };
}

export function runDocker(args, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  return normalizedRun(spawn(options.dockerBin ?? "docker", args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    timeout: options.timeout ?? 10 * 60_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  }));
}

function dockerRunner(options) {
  if (typeof options.docker === "function") return options.docker;
  return (args, runOptions = {}) => runDocker(args, { ...options, ...runOptions });
}

function dockerCommand(docker, log, args, options = {}) {
  // A daemon that is momentarily unreachable is a host fact, not a benchmark
  // result: two live bigcodebench/evalplus attempts were burned by a single
  // `dial unix /var/run/docker.sock: connect: no such file or directory`. Only
  // UNREACHABLE failures are retried — those provably never reached the daemon,
  // so replaying them is safe even for a mutating `docker run`. A client-side
  // timeout is NOT retried here; it may have left a container behind.
  const attempted = retryTransientDocker({
    policy: dockerReadinessPolicy(options.env ?? process.env),
    retryable: isDockerDaemonUnreachable,
    attempt: () => normalizedRun(docker(args, options)),
    succeeded: (candidate) => candidate.status === 0 && candidate.error === undefined,
  });
  const run = attempted.result;
  log.push({
    command: ["docker", ...args].join(" ").slice(0, 2000),
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stderr: run.stderr.slice(-1000),
    ...(attempted.attempts > 1 ? { attempts: attempted.attempts, retryWaitedMs: attempted.waitedMs } : {}),
  });
  if (!options.allowFailure && (run.status !== 0 || run.error !== undefined)) {
    const detail = run.error?.message ?? cleanText(run.stderr) ?? cleanText(run.stdout) ?? `exit ${run.status}`;
    throw new Error(`Docker command failed: ${detail.slice(-2000)}${retryDescription(attempted)}`);
  }
  return run;
}

export function codingBenchLeaseLabels({ taskId, nonce, leaseId }) {
  return {
    [CODING_BENCH_MANAGED_LABEL]: CODING_BENCH_MANAGED_LABEL_VALUE,
    [CODING_BENCH_NONCE_LABEL]: nonce,
    [CODING_BENCH_TASK_LABEL]: taskId,
    [CODING_BENCH_LEASE_LABEL]: leaseId,
  };
}

export function codingBenchContainerName(taskId, nonce) {
  const slug = String(taskId).toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").slice(0, 32) || "task";
  return `omega-codebench-${slug}-${sha256Hex(String(taskId)).slice(0, 8)}-${sha256Hex(nonce).slice(0, 12)}`;
}

function assertOwnedCodingBenchContainer(inspected, expected) {
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(codingBenchLeaseLabels(expected))) {
    if (labels[key] !== value) {
      throw new Error(`refusing to touch coding-bench container: label ${key} does not match the lease`);
    }
  }
  const id = cleanText(inspected?.Id);
  if (id === undefined) throw new Error("coding-bench container inspect result has no id");
  return id;
}

function inspectOne(docker, log, target, options = {}) {
  const run = dockerCommand(docker, log, ["inspect", target], { allowFailure: true, timeout: 30_000 });
  if (run.status !== 0 || run.error !== undefined) {
    if (options.allowMissing === true) return undefined;
    const detail = run.error?.message ?? cleanText(run.stderr) ?? `exit ${run.status}`;
    throw new Error(`could not inspect ${target}: ${detail}`);
  }
  const values = JSON.parse(run.stdout);
  if (!Array.isArray(values) || values.length !== 1) {
    throw new Error(`docker inspect did not return exactly one entry for ${target}`);
  }
  return values[0];
}

function imagePinRecord(reference, inspected) {
  const digests = Array.isArray(inspected?.RepoDigests) ? inspected.RepoDigests.map(String) : [];
  const pinnedByDigest = /@sha256:[0-9a-f]{64}$/u.test(reference);
  return {
    reference,
    pinnedBy: pinnedByDigest ? "digest" : "exact-tag",
    digest: pinnedByDigest ? reference : (digests[0] ?? null),
    imageId: cleanText(inspected?.Id) ?? null,
    architecture: cleanText(inspected?.Architecture) ?? null,
  };
}

export function bigcodebenchPipPackages(libs) {
  const packages = new Set();
  for (const lib of Array.isArray(libs) ? libs : []) {
    const mapped = BIGCODEBENCH_PIP_NAME_MAP[String(lib)];
    if (mapped !== undefined) packages.add(mapped);
  }
  return [...packages].sort();
}

// Grading determinism requires the same library versions the official
// BigCodeBench checker uses: an unpinned install drifts (e.g. pandas 3.x changed
// datetime `.astype("int64")` semantics, false-failing tasks the official env —
// pandas 2.2.3 / numpy 1.26.4 — grades as pass). These are the version-sensitive
// core of the scientific stack, pinned to versions that install on
// python:3.11-slim alongside numpy 1.26.4 (the official numpy 1.21.2 / scipy
// 1.7.2 predate py3.11 wheels, so the project pins the closest working majors).
// Keyed by pip DISTRIBUTION name (what BIGCODEBENCH_PIP_NAME_MAP resolves to).
export const BIGCODEBENCH_VERSION_PINS = Object.freeze({
  numpy: "1.26.4",
  pandas: "2.2.3",
  "scikit-learn": "1.3.1",
  matplotlib: "3.7.0",
});

function pinnedInstall(distName, pins) {
  const version = pins[distName];
  return version ? `${distName}==${version}` : distName;
}

function pipInstallsFor(task, subbench, pipPins) {
  const pins = { ...BIGCODEBENCH_VERSION_PINS, ...(isRecord(pipPins) ? pipPins : {}) };
  // The official LCB checker and the official EvalPlus test code both import
  // numpy; BigCodeBench needs the row's declared third-party libraries, each
  // pinned to its official grading version when one is known.
  const installs = new Set([pinnedInstall("numpy", pins)]);
  if (subbench === "bigcodebench") {
    for (const pkg of bigcodebenchPipPackages(task.codingBench?.libs)) {
      installs.add(pinnedInstall(pkg, pins));
    }
  }
  return [...installs].sort();
}

export function makeCodingBenchEnvironmentPlan(task, workspace, options = {}) {
  if (!isCodingBenchTask(task)) return null;
  const subbench = codingBenchSubbench(task);
  const image = cleanText(task.evaluator?.gradingImage) ?? cleanText(options.image);
  if (image === undefined) throw new Error(`coding-bench task ${String(task?.id)} has no evaluator.gradingImage`);
  const taskId = cleanText(task.id);
  if (taskId === undefined) throw new Error("coding-bench task has no id");
  const nonce = cleanText(options.nonce) ?? randomUUID();
  const leaseId = codingBenchContainerName(taskId, nonce);
  return {
    kind: CODING_BENCH_ENVIRONMENT_KIND,
    subbench,
    testsKind: codingBenchTestsKind(subbench),
    taskId,
    nonce,
    leaseId,
    labels: codingBenchLeaseLabels({ taskId, nonce, leaseId }),
    image,
    pipInstalls: pipInstallsFor(task, subbench, options.pipPins),
    // LCB and EvalPlus grade fully offline; BigCodeBench keeps bridge because
    // a minority of official tests exercise network-adjacent libraries.
    detachNetworkAfterProvision: subbench !== "bigcodebench",
    material: {
      testsSha256: cleanText(task.evaluator?.testsSha256) ?? null,
    },
    paths: {
      workspace: resolve(workspace),
      containerGraderDir: CONTAINER_GRADER_DIR,
      containerResultPath: CONTAINER_RESULT_PATH,
    },
  };
}

/**
 * Provision the grading lease: verify/pull the pinned python image, start a
 * nonce-labelled keepalive container, install the pinned grading dependencies,
 * then (except BigCodeBench) detach it from the network so model code is
 * graded offline. Always returns a context with status "ready" | "failed" |
 * "dry-run", mirroring provisionTerminalBenchEnvironment.
 */
export function provisionCodingBenchEnvironment(task, workspace, options = {}) {
  if (!isCodingBenchTask(task)) return null;
  const commandLog = [];
  let plan;
  try {
    plan = makeCodingBenchEnvironmentPlan(task, workspace, options);
  } catch (error) {
    return {
      kind: CODING_BENCH_ENVIRONMENT_KIND,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      commandLog,
    };
  }
  const context = { ...plan, status: options.dryRun === true ? "dry-run" : "provisioning", commandLog, createdAt: new Date().toISOString() };
  if (options.dryRun === true) return context;

  const docker = dockerRunner(options);
  try {
    let inspectedImage = inspectOne(docker, commandLog, plan.image, { allowMissing: true });
    if (inspectedImage === undefined) {
      if (options.pull === false) {
        throw new Error(`coding-bench grading image is not available locally: ${plan.image}`);
      }
      dockerCommand(docker, commandLog, ["pull", plan.image], { timeout: 30 * 60_000 });
      inspectedImage = inspectOne(docker, commandLog, plan.image);
    }
    context.image = imagePinRecord(plan.image, inspectedImage);

    const runArgs = ["run", "--detach", "--name", plan.leaseId, "--init"];
    for (const [key, value] of Object.entries(plan.labels)) runArgs.push("--label", `${key}=${value}`);
    runArgs.push("--pids-limit", "2048", "--memory", options.memory ?? "4g");
    runArgs.push("--network", "bridge");
    runArgs.push("--entrypoint", "/bin/sh", plan.image, "-c", "sleep infinity");
    dockerCommand(docker, commandLog, runArgs, { timeout: 5 * 60_000 });

    const expected = { taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId };
    const inspected = inspectOne(docker, commandLog, plan.leaseId);
    assertOwnedCodingBenchContainer(inspected, expected);
    if (inspected?.State?.Running !== true) throw new Error("coding-bench lease container is not running");
    context.lease = {
      leaseId: plan.leaseId,
      nonce: plan.nonce,
      containerId: cleanText(inspected.Id),
      createdAt: cleanText(inspected.Created) ?? context.createdAt,
    };

    if (plan.pipInstalls.length > 0) {
      dockerCommand(docker, commandLog, [
        "exec", plan.leaseId, "python3", "-m", "pip", "install", "--quiet", "--no-input",
        "--disable-pip-version-check", ...plan.pipInstalls,
      ], { timeout: options.pipTimeout ?? 20 * 60_000 });
    }
    const probe = dockerCommand(docker, commandLog, [
      "exec", plan.leaseId, "python3", "-c", "import numpy; print(numpy.__version__)",
    ], { timeout: 120_000 });
    context.numpyVersion = cleanText(probe.stdout) ?? null;

    // Fail LOUD if any declared BigCodeBench library is not importable after the
    // install. A missing dependency must surface as a provisioning failure (setup
    // error, excluded from scoring) — never as a silent false test-fail. Verifying
    // find_spec here also catches a pip name that resolved but did not import.
    if (plan.subbench === "bigcodebench") {
      const importNames = [...new Set(
        (Array.isArray(task.codingBench?.libs) ? task.codingBench.libs.map(String) : [])
          .map((name) => name.trim())
          .filter((name) => name.length > 0),
      )];
      if (importNames.length > 0) {
        const verify = dockerCommand(docker, commandLog, [
          "exec", plan.leaseId, "python3", "-c",
          "import importlib.util,sys\n" +
          `missing=[m for m in ${JSON.stringify(importNames)} if importlib.util.find_spec(m) is None]\n` +
          "sys.stderr.write('MISSING:'+','.join(missing)) or sys.exit(3) if missing else None\n",
        ], { allowFailure: true, timeout: 120_000 });
        if (verify.status !== 0) {
          throw new Error(
            `coding-bench grading dependencies unavailable after install for ${plan.taskId}: ` +
            `${cleanText(verify.stderr) ?? `exit ${verify.status}`}`,
          );
        }
        context.dependencyImportsVerified = importNames;
      }
    }

    if (plan.detachNetworkAfterProvision) {
      dockerCommand(docker, commandLog, ["network", "disconnect", "bridge", plan.leaseId], { timeout: 60_000 });
      context.networkDetached = true;
    }
    context.status = "ready";
    return context;
  } catch (error) {
    try {
      destroyCodingBenchEnvironment({ ...context, lease: context.lease ?? { leaseId: plan.leaseId, nonce: plan.nonce } }, options);
    } catch {
      // best-effort teardown; the provisioning failure is the actionable signal
    }
    context.status = "failed";
    context.error = error instanceof Error ? error.message : String(error);
    return context;
  }
}

// Container-side drivers. Operator-side material only; the model never sees
// these. Each writes a single JSON verdict to /omega-grader/result.json so a
// crashed driver is distinguishable from a graded failure.
const LCB_DRIVER = `import base64, json, pickle, sys, zlib
sys.path.insert(0, "/omega-grader")
import lcb_testing_util as testing_util

payload = json.load(open("/omega-grader/payload.json"))
code = open("/omega-grader/solution.py").read()

def decode_tests(raw):
    try:
        return json.loads(raw)
    except Exception:
        return json.loads(pickle.loads(zlib.decompress(base64.b64decode(raw.encode("utf-8")))))

tests = json.loads(payload["publicTestCasesRaw"]) + decode_tests(payload["privateTestCasesRaw"])
sample = {"input_output": json.dumps({
    "inputs": [t["input"] for t in tests],
    "outputs": [t["output"] for t in tests],
    "fn_name": payload.get("fnName"),
})}
verdict = {"pass": False, "testCount": len(tests)}
try:
    graded = testing_util.run_test(sample, test=code, timeout=int(payload.get("perTestTimeoutSec", 6)))
    results, metadata = graded if isinstance(graded, tuple) else (None, {"error_message": "checker returned no results"})
    if results is None:
        results, metadata = [], {"error_message": "solution did not compile"}
    verdict["gradedCount"] = len(results)
    verdict["pass"] = len(results) == len(tests) and all(r is True for r in results)
    verdict["metadata"] = {k: str(v)[:400] for k, v in (metadata or {}).items()}
except Exception as error:  # checker harness failure, not a graded failure
    verdict["error"] = repr(error)[:2000]
json.dump(verdict, open("/omega-grader/result.json", "w"))
`;

const BIGCODEBENCH_DRIVER = `import io, json, os, unittest
os.makedirs("/omega-grader/work", exist_ok=True)
os.chdir("/omega-grader/work")
solution = open("/omega-grader/solution.py").read()
test_code = open("/omega-grader/test_suite.py").read()
verdict = {"pass": False}
try:
    namespace = {"__name__": "__test__"}
    exec(compile(solution + "\\n\\n" + test_code, "solution_with_tests.py", "exec"), namespace)
    suite = unittest.TestLoader().loadTestsFromTestCase(namespace["TestCases"])
    stream = io.StringIO()
    outcome = unittest.TextTestRunner(stream=stream, verbosity=2).run(suite)
    verdict = {
        "pass": outcome.wasSuccessful() and outcome.testsRun > 0,
        "testsRun": outcome.testsRun,
        "failures": len(outcome.failures),
        "errors": len(outcome.errors),
        "log": stream.getvalue()[-4000:],
    }
except BaseException as error:
    verdict = {"pass": False, "error": repr(error)[:2000]}
json.dump(verdict, open("/omega-grader/result.json", "w"))
`;

const EVALPLUS_DRIVER = `import json
payload = json.load(open("/omega-grader/payload.json"))
solution = open("/omega-grader/solution.py").read()
test_code = open("/omega-grader/test_suite.py").read()
program = solution + "\\n\\n" + test_code
entry_point = payload.get("entryPoint")
if entry_point:
    program += "\\n\\ncheck(" + entry_point + ")\\n"
verdict = {"pass": False}
try:
    exec(compile(program, "eval_program.py", "exec"), {"__name__": "__test__"})
    verdict = {"pass": True}
except BaseException as error:
    verdict = {"pass": False, "error": repr(error)[:2000]}
json.dump(verdict, open("/omega-grader/result.json", "w"))
`;

/**
 * Official BigCodeBench "complete" grading evaluates `complete_prompt + completion`:
 * the model is shown `complete_prompt` (the third-party imports + the entry-point
 * signature + docstring) and its answer routinely omits those imports. To grade a
 * model that emits only the function body — or omits imports it was shown — exactly
 * as official does, the grader prepends `complete_prompt` to the model's code.
 *
 * When the full record is available we prepend the exact `complete_prompt`. When only
 * the compact spec survives (`completePrompt` dropped by the select-batch allowlist),
 * fall back to the leading prologue of `canonicalSolution` — its module-level imports
 * and setup up to (never including) the first top-level def/class. That is precisely
 * `complete_prompt`'s shown-to-the-model prologue and never the hidden canonical body,
 * so it cannot answer-bake: the model's own function is still the code under test.
 */
export function bigcodebenchCompletePrologue(task) {
  const completePrompt = cleanText(task?.codingBench?.completePrompt);
  if (completePrompt !== undefined) return String(task.codingBench.completePrompt);
  const canonical = task?.codingBench?.canonicalSolution;
  if (typeof canonical !== "string" || canonical.length === 0) return "";
  return leadingModulePrologue(canonical);
}

// Leading module-level lines (imports, from-imports, comments, blanks, simple
// module setup) up to but excluding the first top-level def/class/decorator. This
// stops before any function definition, so it can never carry a canonical function
// body — only the prologue that `complete_prompt` shows the model.
function leadingModulePrologue(source) {
  const out = [];
  for (const line of String(source).split("\n")) {
    if (/^(?:@|(?:async\s+)?def\s|class\s)/u.test(line)) break;
    out.push(line);
  }
  return out.join("\n");
}

function graderTimeoutMs(subbench, task) {
  if (subbench === "livecodebench") {
    const count = Number(task?.evaluator?.testCount);
    const perTest = Number(task?.evaluator?.perTestTimeoutSec) > 0 ? Number(task.evaluator.perTestTimeoutSec) : 6;
    const budget = 120_000 + (Number.isFinite(count) ? count : 50) * perTest * 1000;
    return Math.min(budget, 20 * 60_000);
  }
  return 6 * 60_000;
}

/**
 * Stage the grader material for one evaluation. Returns the staged host dir
 * (caller removes) plus payload facts for evidence.
 */
function stageGraderMaterial(task, subbench, code, options) {
  const staging = mkdtempSync(resolve(options.stagingDir ?? tmpdir(), "omega-codebench-"));
  const facts = {};
  // Default: the model's answer IS the graded program. BigCodeBench overrides this
  // below to prepend complete_prompt (official "complete" mode).
  let solutionSource = `${code}\n`;
  if (subbench === "livecodebench") {
    const material = loadLiveCodeBenchRowMaterial(task, options);
    facts.testsSha256 = material.testsSha256;
    writeFileSync(resolve(staging, "payload.json"), JSON.stringify({
      publicTestCasesRaw: material.publicTestCasesRaw,
      privateTestCasesRaw: material.privateTestCasesRaw,
      fnName: material.fnName,
      perTestTimeoutSec: Number(task?.evaluator?.perTestTimeoutSec) > 0 ? Number(task.evaluator.perTestTimeoutSec) : 6,
    }));
    writeFileSync(resolve(staging, "lcb_testing_util.py"), readFileSync(options.lcbTestingUtilPath ?? LCB_TESTING_UTIL_PATH));
    writeFileSync(resolve(staging, "driver.py"), LCB_DRIVER);
  } else if (subbench === "bigcodebench") {
    const test = cleanText(task.codingBench?.test);
    if (test === undefined) throw new Error(`BigCodeBench task ${task.id} carries no official test material`);
    facts.testsSha256 = sha256Hex(`${cleanText(task.codingBench?.entryPoint) ?? ""} ${test}`);
    // Official "complete" mode: graded program = complete_prompt + completion.
    const prologue = bigcodebenchCompletePrologue(task);
    facts.completePromptPrepended = prologue.length > 0;
    solutionSource = prologue.length > 0 ? `${prologue}\n${code}\n` : `${code}\n`;
    writeFileSync(resolve(staging, "test_suite.py"), test);
    writeFileSync(resolve(staging, "driver.py"), BIGCODEBENCH_DRIVER);
  } else {
    const test = cleanText(task.codingBench?.test);
    if (test === undefined) throw new Error(`EvalPlus task ${task.id} carries no official test material`);
    const entryPoint = cleanText(task.codingBench?.entryPoint) ?? null;
    facts.testsSha256 = sha256Hex(`${entryPoint ?? ""} ${test}`);
    writeFileSync(resolve(staging, "test_suite.py"), test);
    writeFileSync(resolve(staging, "payload.json"), JSON.stringify({ entryPoint }));
    writeFileSync(resolve(staging, "driver.py"), EVALPLUS_DRIVER);
  }
  const lockedSha = cleanText(task.evaluator?.testsSha256);
  if (lockedSha !== undefined && facts.testsSha256 !== lockedSha) {
    throw new Error(`coding-bench test material drifted from its locked hash for ${task.id}`);
  }
  writeFileSync(resolve(staging, "solution.py"), solutionSource);
  return { staging, facts };
}

function failedEvaluation(kind, error, extra = {}) {
  return { kind, required: true, pass: false, error, ...extra };
}

/**
 * Grade the model's final-answer code with the sub-bench's official checker
 * inside the owned lease. Pass is decided solely by the driver's verdict file
 * ({"pass": true}); reference test material never appears in the result.
 */
export function evaluateCodingBenchTask(task, context, options = {}) {
  if (!isCodingBenchTask(task)) return undefined;
  const subbench = codingBenchSubbench(task);
  const kind = codingBenchTestsKind(subbench);
  if (context?.status !== "ready" || cleanText(context?.lease?.leaseId) === undefined) {
    return failedEvaluation(kind, "isolated coding-bench grading environment was not ready for evaluation");
  }
  let code;
  try {
    code = cleanText(options.code) ?? extractCodingBenchAnswerCode(options.answer);
  } catch (error) {
    return failedEvaluation(kind, error instanceof Error ? error.message : String(error), {
      evidence: { referenceValuesRedacted: true, answerPresent: cleanText(options.answer) !== undefined },
    });
  }
  const docker = dockerRunner(options);
  const log = [];
  const lease = context.lease.leaseId;
  const expected = { taskId: context.taskId, nonce: context.nonce, leaseId: lease };
  let staging;
  try {
    const inspected = inspectOne(docker, log, lease);
    assertOwnedCodingBenchContainer(inspected, expected);
    if (inspected?.State?.Running !== true) throw new Error("coding-bench lease container is not running");

    const staged = stageGraderMaterial(task, subbench, code, options);
    staging = staged.staging;
    dockerCommand(docker, log, [
      "exec", lease, "/bin/sh", "-c", `rm -rf ${CONTAINER_GRADER_DIR} && mkdir -p ${CONTAINER_GRADER_DIR}`,
    ], { timeout: 60_000 });
    dockerCommand(docker, log, ["cp", `${staging}/.`, `${lease}:${CONTAINER_GRADER_DIR}`]);

    const timeoutMs = options.graderTimeoutMs ?? graderTimeoutMs(subbench, task);
    const startedAt = Date.now();
    const run = dockerCommand(docker, log, [
      "exec", "--workdir", CONTAINER_GRADER_DIR, lease, "python3", `${CONTAINER_GRADER_DIR}/driver.py`,
    ], { allowFailure: true, timeout: timeoutMs });
    const durationMs = Date.now() - startedAt;
    const timedOut = run.error !== undefined && /ETIMEDOUT|timed?.?out/iu.test(String(run.error.message ?? ""));

    const verdictRun = dockerCommand(docker, log, [
      "exec", lease, "cat", CONTAINER_RESULT_PATH,
    ], { allowFailure: true, timeout: 30_000 });
    let verdict = null;
    if (verdictRun.status === 0) {
      try {
        verdict = JSON.parse(verdictRun.stdout);
      } catch {
        verdict = null;
      }
    }
    return {
      kind,
      required: true,
      pass: verdict?.pass === true,
      evidence: {
        referenceValuesRedacted: true,
        subbench,
        driverExitStatus: run.status,
        driverSignal: run.signal,
        timedOut,
        durationMs,
        container: lease,
        image: context.image?.digest ?? context.image?.reference ?? null,
        testsSha256: staged.facts.testsSha256,
        ...(staged.facts.completePromptPrepended !== undefined
          ? { completePromptPrepended: staged.facts.completePromptPrepended }
          : {}),
        gradedCodeSha256: sha256Hex(code),
        verdict: verdict === null
          ? { missing: true, error: cleanText(verdictRun.stderr) ?? "verdict artifact missing" }
          : { pass: verdict.pass === true, ...redactedVerdictFacts(verdict) },
        stderrPreview: run.stderr.slice(-2000),
      },
      source: `${subbench} official deterministic tests for ${task.id}`,
    };
  } catch (error) {
    return failedEvaluation(kind, error instanceof Error ? error.message : String(error));
  } finally {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    dockerCommand(docker, log, [
      "exec", lease, "rm", "-rf", CONTAINER_GRADER_DIR,
    ], { allowFailure: true, timeout: 60_000 });
  }
}

// Verdict facts that are safe to publish: counts and coarse errors only.
// The official checkers put expected outputs in their metadata; drop them.
function redactedVerdictFacts(verdict) {
  const out = {};
  for (const key of ["testCount", "gradedCount", "testsRun", "failures", "errors"]) {
    if (Number.isFinite(verdict?.[key])) out[key] = verdict[key];
  }
  const errorMessage = verdict?.metadata?.error_message ?? verdict?.error;
  if (typeof errorMessage === "string" && errorMessage.length > 0) {
    out.errorClass = errorMessage.slice(0, 120);
  }
  return out;
}

/**
 * Flag-gated gold self-check for corpus validation only: grade the official
 * reference solution and expect pass. LiveCodeBench ships no reference
 * solutions in code_generation_lite, so it throws with that precise reason.
 */
export function runCodingBenchGoldCheck(task, context, options = {}) {
  const env = options.env ?? process.env;
  if (options.confirmGold !== true && env[CODING_BENCH_GOLD_ENV] !== "1") {
    throw new Error(`coding-bench gold self-check is gated: pass confirmGold or set ${CODING_BENCH_GOLD_ENV}=1`);
  }
  if (!isCodingBenchTask(task) || context?.status !== "ready") {
    throw new Error("coding-bench gold self-check requires a ready environment");
  }
  const subbench = codingBenchSubbench(task);
  const canonical = cleanText(task.codingBench?.canonicalSolution);
  if (canonical === undefined) {
    throw new Error(subbench === "livecodebench"
      ? "LiveCodeBench (code_generation_lite) ships no official reference solutions; gold self-check is impossible for this sub-bench"
      : `coding-bench task ${task.id} carries no canonical solution`);
  }
  const oracle = evaluateCodingBenchTask(task, context, { ...options, code: canonical, answer: undefined });
  return {
    kind: CODING_BENCH_GOLD_CHECK_KIND,
    subbench,
    taskId: task.id,
    image: context.image?.digest ?? context.image?.reference ?? null,
    oracle,
    pass: oracle?.pass === true,
  };
}

export function destroyCodingBenchEnvironment(context, options = {}) {
  if (context === null || context === undefined) return { ok: true, skipped: true };
  const leaseId = cleanText(context.lease?.leaseId) ?? cleanText(context.leaseId);
  if (leaseId === undefined) return { ok: true, skipped: true };
  const docker = dockerRunner(options);
  const log = [];
  try {
    const inspected = inspectOne(docker, log, leaseId, { allowMissing: true });
    if (inspected === undefined) return { ok: true, missing: true, leaseId };
    const id = assertOwnedCodingBenchContainer(inspected, {
      taskId: context.taskId,
      nonce: context.nonce ?? context.lease?.nonce,
      leaseId,
    });
    dockerCommand(docker, log, ["rm", "--force", id]);
    const remaining = inspectOne(docker, log, id, { allowMissing: true });
    if (remaining !== undefined) throw new Error(`Docker reported removal but lease container ${id} still exists`);
    return { ok: true, leaseId, destroyedAt: new Date().toISOString() };
  } catch (error) {
    return { ok: false, leaseId, error: error instanceof Error ? error.message : String(error) };
  }
}

export function publicCodingBenchLeaseReceipt(context) {
  if (context === null || context === undefined) return undefined;
  return {
    kind: "omega-tui-sim-coding-bench-lease-attestation/v1",
    subbench: context.subbench ?? null,
    taskId: context.taskId ?? null,
    leaseId: context.lease?.leaseId ?? context.leaseId ?? null,
    image: context.image?.digest ?? context.image?.reference ?? context.image ?? null,
    imagePinnedBy: context.image?.pinnedBy ?? null,
    testsSha256: context.material?.testsSha256 ?? null,
    networkDetached: context.networkDetached === true,
    createdAt: context.lease?.createdAt ?? context.createdAt ?? null,
    status: context.status ?? null,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const gold = args.includes("--gold");
  const keep = args.includes("--keep");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const [taskJsonPath, workspace, answerPath] = positional;
  if (taskJsonPath === undefined || workspace === undefined) {
    console.error("usage: node coding-bench-environment.mjs <task.json> <workspace> [answer.txt] [--gold] [--keep]");
    process.exit(2);
  }
  const task = JSON.parse(readFileSync(taskJsonPath, "utf8"));
  mkdirSync(resolve(workspace), { recursive: true });
  const context = provisionCodingBenchEnvironment(task, workspace, {});
  const output = { environment: publicCodingBenchLeaseReceipt(context), status: context.status, error: context.error };
  try {
    if (context.status === "ready" && gold) {
      output.goldCheck = runCodingBenchGoldCheck(task, context, { confirmGold: true });
    }
    if (context.status === "ready" && answerPath !== undefined) {
      output.oracle = evaluateCodingBenchTask(task, context, { answer: readFileSync(answerPath, "utf8") });
    }
  } finally {
    if (!keep) output.cleanup = destroyCodingBenchEnvironment(context);
  }
  console.log(JSON.stringify(output, null, 2));
  const graded = output.goldCheck?.pass ?? output.oracle?.pass;
  if (context.status !== "ready" || (gold && output.goldCheck?.pass !== true)) process.exitCode = 1;
  else if (answerPath !== undefined && graded !== true) process.exitCode = 1;
}
