import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BIGCODEBENCH_TESTS_KIND,
  BIGCODEBENCH_VERSION_PINS,
  EVALPLUS_TESTS_KIND,
  bigcodebenchCompletePrologue,
  bigcodebenchPipPackages,
  codingBenchLeaseLabels,
  codingBenchSubbench,
  codingBenchTestsKind,
  evaluateCodingBenchTask,
  extractCodingBenchAnswerCode,
  isCodingBenchTask,
  makeCodingBenchEnvironmentPlan,
  runCodingBenchGoldCheck,
  CODING_BENCH_LEASE_LABEL,
  CODING_BENCH_NONCE_LABEL,
  CODING_BENCH_TASK_LABEL,
} from "./coding-bench-environment.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator, sanitizePublicResult } from "./public-result.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const clean = (v) => { const t = String(v ?? "").trim(); return t.length > 0 ? t : undefined; };
const IMAGE = "python:3.11-slim@sha256:" + "a".repeat(64);

function bigcodebenchTask(overrides = {}) {
  const test = "import unittest\nclass TestCases(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(task_func(3), 9)\n";
  const entryPoint = "task_func";
  return {
    id: "bigcodebench-BigCodeBench-0",
    family: "bigcodebench",
    codingBench: {
      subbench: "bigcodebench",
      variant: "v0.1.4",
      problemId: "BigCodeBench/0",
      entryPoint,
      libs: ["math", "numpy"],
      test,
      canonicalSolution: "def task_func(x):\n    return x * x\n",
    },
    evaluator: {
      kind: BIGCODEBENCH_TESTS_KIND,
      gradingImage: IMAGE,
      testsSha256: sha(`${entryPoint} ${clean(test)}`),
    },
    ...overrides,
  };
}

function readyContext(plan) {
  return {
    ...plan,
    status: "ready",
    lease: { leaseId: plan.leaseId, nonce: plan.nonce, containerId: "cid", createdAt: "2026-07-13T00:00:00Z" },
    image: { reference: plan.image, pinnedBy: "digest", digest: IMAGE },
  };
}

function fakeDocker(plan, { verdict = { pass: true, testsRun: 1 }, verdictMissing = false, calls = [] } = {}) {
  const labels = codingBenchLeaseLabels({ taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId });
  const docker = (args) => {
    calls.push(args);
    if (args[0] === "inspect") {
      return { status: 0, stdout: JSON.stringify([{ Id: "cid", State: { Running: true, Status: "running" }, Config: { Labels: labels } }]), stderr: "" };
    }
    if (args[0] === "cp" || args[0] === "rm") return { status: 0, stdout: "", stderr: "" };
    if (args[0] === "exec") {
      const command = args.slice(1).join(" ");
      if (command.includes("cat /omega-grader/result.json")) {
        return verdictMissing
          ? { status: 1, stdout: "", stderr: "No such file or directory" }
          : { status: 0, stdout: JSON.stringify(verdict), stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected docker invocation: ${args.join(" ")}`);
  };
  docker.calls = calls;
  return docker;
}

test("extractCodingBenchAnswerCode prefers the last python fence, then falls back", () => {
  assert.equal(extractCodingBenchAnswerCode("```python\nreturn 1\n```"), "return 1");
  assert.equal(extractCodingBenchAnswerCode("prose ```py\nx=1\n``` more ```python\ny=2\n```"), "y=2");
  assert.equal(extractCodingBenchAnswerCode("def f():\n    return 2"), "def f():\n    return 2");
  assert.throws(() => extractCodingBenchAnswerCode("```python\n\n```"), /no code/u);
});

test("isCodingBenchTask / subbench / testsKind routing", () => {
  const task = bigcodebenchTask();
  assert.ok(isCodingBenchTask(task));
  assert.equal(codingBenchSubbench(task), "bigcodebench");
  assert.equal(codingBenchTestsKind("bigcodebench"), BIGCODEBENCH_TESTS_KIND);
  assert.equal(codingBenchTestsKind("evalplus"), EVALPLUS_TESTS_KIND);
  assert.ok(!isCodingBenchTask({ family: "swe-bench" }));
});

test("bigcodebenchPipPackages maps import names to distributions, drops stdlib", () => {
  assert.deepEqual(bigcodebenchPipPackages(["math", "numpy", "cv2", "PIL"]), ["Pillow", "numpy", "opencv-python-headless"]);
});

test("environment plan binds nonce-labelled lease identity + pins the grading image", () => {
  const plan = makeCodingBenchEnvironmentPlan(bigcodebenchTask(), "/tmp/ws", { nonce: "nonce-1" });
  assert.equal(plan.subbench, "bigcodebench");
  assert.equal(plan.testsKind, BIGCODEBENCH_TESTS_KIND);
  assert.equal(plan.image, IMAGE);
  assert.match(plan.leaseId, /^omega-codebench-bigcodebench-/u);
  assert.equal(plan.labels[CODING_BENCH_NONCE_LABEL], "nonce-1");
  assert.equal(plan.labels[CODING_BENCH_TASK_LABEL], "bigcodebench-BigCodeBench-0");
  assert.equal(plan.labels[CODING_BENCH_LEASE_LABEL], plan.leaseId);
  assert.ok(plan.pipInstalls.includes("numpy==1.26.4"));
});

test("evaluation grades on the driver verdict, redacts reference values", () => {
  const task = bigcodebenchTask();
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-2" });
  const context = readyContext(plan);

  const pass = evaluateCodingBenchTask(task, context, { code: "def task_func(x):\n    return x*x\n", docker: fakeDocker(plan, { verdict: { pass: true, testsRun: 1 } }) });
  assert.equal(pass.kind, BIGCODEBENCH_TESTS_KIND);
  assert.equal(pass.required, true);
  assert.equal(pass.pass, true);
  assert.equal(pass.evidence.referenceValuesRedacted, true);
  assert.equal(pass.evidence.verdict.pass, true);

  const fail = evaluateCodingBenchTask(task, context, { code: "def task_func(x):\n    return 0\n", docker: fakeDocker(plan, { verdict: { pass: false, failures: 1 } }) });
  assert.equal(fail.pass, false);

  const missing = evaluateCodingBenchTask(task, context, { code: "x", docker: fakeDocker(plan, { verdictMissing: true }) });
  assert.equal(missing.pass, false);
  assert.equal(missing.evidence.verdict.missing, true);
});

test("evaluation never leaks the embedded test material into the result", () => {
  const task = bigcodebenchTask();
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-3" });
  const oracle = evaluateCodingBenchTask(task, readyContext(plan), { code: "def task_func(x):\n    return x*x\n", docker: fakeDocker(plan) });
  const serialized = JSON.stringify(oracle);
  assert.ok(!serialized.includes("assertEqual"));
  assert.ok(!serialized.includes("canonicalSolution"));
});

test("evaluation fails closed on a not-ready env, a foreign lease, and material drift", () => {
  const task = bigcodebenchTask();
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-4" });

  const notReady = evaluateCodingBenchTask(task, { status: "failed" }, { code: "x" });
  assert.equal(notReady.pass, false);
  assert.match(notReady.error, /not ready/u);

  const foreign = evaluateCodingBenchTask(task, readyContext(plan), {
    code: "x",
    docker: (args) => args[0] === "inspect"
      ? { status: 0, stdout: JSON.stringify([{ Id: "cid", State: { Running: true }, Config: { Labels: {} } }]), stderr: "" }
      : { status: 0, stdout: "", stderr: "" },
  });
  assert.equal(foreign.pass, false);
  assert.match(foreign.error, /label .* does not match the lease/u);

  const drifted = { ...task, evaluator: { ...task.evaluator, testsSha256: "0".repeat(64) } };
  const driftResult = evaluateCodingBenchTask(drifted, readyContext(plan), { code: "x", docker: fakeDocker(plan) });
  assert.equal(driftResult.pass, false);
  assert.match(driftResult.error, /drifted from its locked hash/u);
});

test("gold self-check is flag-gated and carries statuses only, never the solution", () => {
  const task = bigcodebenchTask();
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-5" });
  const context = readyContext(plan);
  assert.throws(() => runCodingBenchGoldCheck(task, context, { env: {}, docker: fakeDocker(plan) }), /gated/u);
  const gold = runCodingBenchGoldCheck(task, context, { confirmGold: true, env: {}, docker: fakeDocker(plan) });
  assert.equal(gold.pass, true);
  assert.ok(!JSON.stringify(gold).includes("return x * x"));
});

test("livecodebench gold self-check refuses (no reference solutions in the lite split)", () => {
  const task = {
    id: "livecodebench-abc",
    family: "livecodebench",
    codingBench: { subbench: "livecodebench", problemId: "abc", testsRef: { cacheFile: "x", byteOffset: 0, byteLength: 10, rowSha256: "0", testsSha256: "0" } },
    evaluator: { kind: "livecodebench-tests/v1", gradingImage: IMAGE },
  };
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-6" });
  assert.throws(() => runCodingBenchGoldCheck(task, readyContext(plan), { confirmGold: true, env: {} }), /no official reference solutions|no canonical/u);
});

test("pip installs pin the official BigCodeBench scientific-stack versions", () => {
  // Grading determinism: an unpinned pandas installs 3.x, whose datetime
  // .astype("int64") drift false-fails tasks the official env (pandas 2.2.3)
  // passes. Declared libs must resolve to the pinned official versions.
  const task = bigcodebenchTask({
    codingBench: {
      ...bigcodebenchTask().codingBench,
      libs: ["pandas", "numpy", "matplotlib", "sklearn", "requests"],
    },
  });
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "pins" });
  assert.ok(plan.pipInstalls.includes("numpy==1.26.4"));
  assert.ok(plan.pipInstalls.includes("pandas==2.2.3"));
  assert.ok(plan.pipInstalls.includes("scikit-learn==1.3.1"));
  assert.ok(plan.pipInstalls.includes("matplotlib==3.7.0"));
  // Libraries without a known-sensitive pin install unpinned (latest).
  assert.ok(plan.pipInstalls.includes("requests"));
  assert.equal(BIGCODEBENCH_VERSION_PINS.pandas, "2.2.3");
});

test("bigcodebenchCompletePrologue prefers complete_prompt, falls back to canonical prologue, never the body", () => {
  const completePrompt = "import pandas as pd\nimport numpy as np\n\ndef task_func(df):\n    \"\"\"doc\"\"\"\n";
  const canonicalSolution = completePrompt + "    return pd.DataFrame(df) # SECRET_BODY\n";
  // Full record: the exact complete_prompt is used.
  assert.equal(bigcodebenchCompletePrologue({ codingBench: { completePrompt, canonicalSolution } }), completePrompt);
  // Compact spec (completePrompt dropped by the allowlist): fall back to the
  // leading module prologue of canonicalSolution — imports only, stopping before
  // the first def, so the canonical body is NEVER included.
  const prologue = bigcodebenchCompletePrologue({ codingBench: { canonicalSolution } });
  assert.ok(prologue.includes("import pandas as pd"));
  assert.ok(prologue.includes("import numpy as np"));
  assert.ok(!prologue.includes("def task_func"));
  assert.ok(!prologue.includes("SECRET_BODY"));
  // Neither present: empty prologue (grade the model answer alone).
  assert.equal(bigcodebenchCompletePrologue({ codingBench: {} }), "");
});

test("bigcodebench grading prepends complete_prompt to the model answer (official complete mode)", () => {
  const completePrompt = "import pandas as pd\nimport numpy as np\n\ndef task_func(df):\n    \"\"\"doc\"\"\"\n";
  const task = bigcodebenchTask({ codingBench: { ...bigcodebenchTask().codingBench, completePrompt } });
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "prepend" });
  const context = readyContext(plan);
  let stagedSolution;
  const labels = codingBenchLeaseLabels({ taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId });
  const docker = (args) => {
    if (args[0] === "inspect") {
      return { status: 0, stdout: JSON.stringify([{ Id: "cid", State: { Running: true }, Config: { Labels: labels } }]), stderr: "" };
    }
    if (args[0] === "cp") {
      // args[1] is "<staging>/."; read what the grader staged as solution.py.
      stagedSolution = readFileSync(`${args[1].replace(/\/\.$/u, "")}/solution.py`, "utf8");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "exec" && args.slice(1).join(" ").includes("cat /omega-grader/result.json")) {
      return { status: 0, stdout: JSON.stringify({ pass: true, testsRun: 1 }), stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const oracle = evaluateCodingBenchTask(task, context, { code: "def task_func(df):\n    return df\n", docker });
  assert.equal(oracle.evidence.completePromptPrepended, true);
  // The staged program is exactly complete_prompt + the model's code.
  assert.ok(stagedSolution.startsWith(completePrompt));
  assert.ok(stagedSolution.includes("def task_func(df):\n    return df"));
});

test("oracle survives the public-artifact projection with no test leak", () => {
  const task = bigcodebenchTask();
  const plan = makeCodingBenchEnvironmentPlan(task, "/tmp/ws", { nonce: "nonce-7" });
  const oracle = evaluateCodingBenchTask(task, readyContext(plan), { code: "def task_func(x):\n    return x*x\n", docker: fakeDocker(plan) });
  const publicOracle = sanitizePublicEvaluator(oracle);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.equal(publicOracle.pass, true);

  const publicResult = sanitizePublicResult({ id: task.id, family: task.family, oracle });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
  const serialized = JSON.stringify(publicResult);
  assert.ok(!serialized.includes("assertEqual"));
  assert.ok(!serialized.includes("testsSha256"));
});
