import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  classifyToolathlonServers,
  destroyToolathlonEnvironment,
  evaluateToolathlonTask,
  isToolathlonTask,
  makeToolathlonEnvironmentPlan,
  provisionToolathlonEnvironment,
  readToolathlonTaskMaterial,
  runToolathlonGoldCheck,
  TOOLATHLON_FAMILY,
  TOOLATHLON_STATE_CHECK_KIND,
  toolathlonFixtureInstructions,
  toolathlonModulePath,
  toolathlonUnmetRequirement,
} from "./toolathlon-environment.mjs";
import { buildToolathlonTasks, toolathlonTask } from "./toolathlon-corpus.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator, sanitizePublicResult } from "./public-result.mjs";

// --- synthetic dataset scaffolding -------------------------------------------

const CHECKER = `from argparse import ArgumentParser
import os
if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("--agent_workspace", required=True)
    p.add_argument("--groundtruth_workspace", required=True)
    p.add_argument("--res_log_file", required=False)
    p.add_argument("--launch_time", required=False)
    a = p.parse_args()
    want = open(os.path.join(a.groundtruth_workspace, "answer.txt")).read().strip()
    path = os.path.join(a.agent_workspace, "answer.txt")
    if not os.path.exists(path):
        print("answer.txt missing"); raise SystemExit(1)
    got = open(path).read().strip()
    print("REFERENCE-ANSWER-42" if got == want else "mismatch")
    raise SystemExit(0 if got == want else 1)
`;

function makeSyntheticRoot(root) {
  mkdirSync(join(root, "configs"), { recursive: true });
  writeFileSync(join(root, "configs", "global_configs_example.py"),
    "podman_or_docker = 'docker'\nproxy = None\n");
  mkdirSync(join(root, "tasks", "finalpool"), { recursive: true });
  return root;
}

function makeSyntheticTask(root, name, { servers = ["filesystem", "terminal"], withPreprocess = false, initial = null } = {}) {
  const dir = join(root, "tasks", "finalpool", name);
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "evaluation"), { recursive: true });
  mkdirSync(join(dir, "groundtruth_workspace"), { recursive: true });
  writeFileSync(join(dir, "docs", "task.md"), `Write 42 into answer.txt for ${name}.\n`);
  writeFileSync(join(dir, "task_config.json"), `${JSON.stringify({ needed_mcp_servers: servers, needed_local_tools: ["claim_done"] })}\n`);
  writeFileSync(join(dir, "evaluation", "main.py"), CHECKER);
  writeFileSync(join(dir, "groundtruth_workspace", "answer.txt"), "42\n");
  if (initial !== null) {
    mkdirSync(join(dir, "initial_workspace"), { recursive: true });
    writeFileSync(join(dir, "initial_workspace", "seed.txt"), initial);
  }
  if (withPreprocess) {
    mkdirSync(join(dir, "preprocess"), { recursive: true });
    writeFileSync(join(dir, "preprocess", "main.py"), "print('preprocess ok')\n");
  }
  return dir;
}

function syntheticTask(material) {
  return {
    id: `toolathlon-${material.taskName}`,
    family: TOOLATHLON_FAMILY,
    toolathlon: { taskName: material.taskName, contentSha256: material.contentSha256 },
  };
}

// A runProcess double: python3-free grading of the synthetic checker by exit code.
function fakeRunner({ status = 0, stdout = "REFERENCE-ANSWER-42\n", stderr = "" } = {}, calls = []) {
  const run = (bin, args) => {
    calls.push({ bin, args });
    return { status, signal: null, stdout, stderr, error: undefined };
  };
  run.calls = calls;
  return run;
}

// --- classification ----------------------------------------------------------

test("classifyToolathlonServers applies the SaaS > live-web > docker > pure precedence", () => {
  assert.equal(classifyToolathlonServers(["filesystem", "terminal", "excel"]).classification, "local-pure");
  assert.equal(classifyToolathlonServers(["filesystem", "canvas"]).classification, "local-docker");
  assert.equal(classifyToolathlonServers(["filesystem", "yahoo-finance"]).classification, "live-web");
  assert.equal(classifyToolathlonServers(["canvas", "notion"]).classification, "external-saas");
  // A SaaS server taints a task even when it also needs a local docker service.
  assert.equal(classifyToolathlonServers(["canvas", "fetch", "github"]).classification, "external-saas");
  const pure = classifyToolathlonServers(["filesystem"]);
  assert.equal(pure.feasibilityClass, "a");
  assert.equal(classifyToolathlonServers(["notion"]).feasibilityClass, "b");
});

test("classifyToolathlonServers fails closed on an unknown server", () => {
  assert.throws(() => classifyToolathlonServers(["filesystem", "totally-new-server"]), /unknown Toolathlon MCP servers/u);
});

test("toolathlonUnmetRequirement is null only for local-pure and precise otherwise", () => {
  assert.equal(toolathlonUnmetRequirement(classifyToolathlonServers(["filesystem"])), undefined);
  assert.match(toolathlonUnmetRequirement(classifyToolathlonServers(["canvas"])), /deploy_containers\.sh/u);
  assert.match(toolathlonUnmetRequirement(classifyToolathlonServers(["notion"])), /external SaaS/u);
  assert.match(toolathlonUnmetRequirement(classifyToolathlonServers(["fetch"])), /live public-internet/u);
});

// --- material identity -------------------------------------------------------

test("content hash covers prompt + contract + checker and excludes groundtruth", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-mat-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "alpha");
  const before = readToolathlonTaskMaterial(dir);
  assert.equal(before.hasGroundtruth, true);
  assert.ok(before.evaluationFiles.includes("evaluation/main.py"));

  // Editing the reference answer must NOT move the published hash.
  writeFileSync(join(dir, "groundtruth_workspace", "answer.txt"), "999\n");
  assert.equal(readToolathlonTaskMaterial(dir).contentSha256, before.contentSha256);

  // Editing the checker (grading logic) MUST move the hash.
  writeFileSync(join(dir, "evaluation", "main.py"), `${CHECKER}\n# tweak\n`);
  assert.notEqual(readToolathlonTaskMaterial(dir).contentSha256, before.contentSha256);
});

test("environment plan binds a nonce lease to the locked material and drift-guards", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-plan-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "beta");
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  assert.ok(isToolathlonTask(task));

  const plan = makeToolathlonEnvironmentPlan(task, resolve(root, "ws"), { env: { TUI_SIM_TOOLATHLON_ROOT: root }, taskDir: dir, nonce: "nonce-1" });
  assert.equal(plan.classification, "local-pure");
  assert.match(plan.leaseId, /^omega-toolathlon-beta-/u);
  assert.equal(plan.material.contentSha256, material.contentSha256);

  const drifted = { ...task, toolathlon: { ...task.toolathlon, contentSha256: "f".repeat(64) } };
  assert.throws(
    () => makeToolathlonEnvironmentPlan(drifted, resolve(root, "ws"), { env: { TUI_SIM_TOOLATHLON_ROOT: root }, taskDir: dir }),
    /drifted from its locked content hash/u,
  );
});

test("makeToolathlonEnvironmentPlan refuses tasks that are not local-pure", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-refuse-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "gamma", { servers: ["filesystem", "notion"] });
  const material = readToolathlonTaskMaterial(dir);
  assert.throws(
    () => makeToolathlonEnvironmentPlan(syntheticTask(material), resolve(root, "ws"), { env: { TUI_SIM_TOOLATHLON_ROOT: root }, taskDir: dir }),
    /external SaaS/u,
  );
});

// --- module-mode invocation (grading-integrity fix) --------------------------

test("toolathlonModulePath mirrors the official path_to_module dotted mapping", () => {
  // The exact transform the official harness applies (task_config.py:104 →
  // helper.path_to_module): strip .py, join path parts with dots.
  assert.equal(
    toolathlonModulePath("tasks/finalpool/reimbursement-form-filler/evaluation/main.py"),
    "tasks.finalpool.reimbursement-form-filler.evaluation.main",
  );
  assert.equal(
    toolathlonModulePath("tasks/finalpool/some_task/preprocess/main.py"),
    "tasks.finalpool.some_task.preprocess.main",
  );
  // Leading "./" and backslash separators normalize the same way.
  assert.equal(toolathlonModulePath("./tasks/finalpool/t/evaluation/main.py"), "tasks.finalpool.t.evaluation.main");
});

test("evaluation and preprocess invoke the official checker in MODULE mode (python -m <module>)", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-modmode-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "modmode", { withPreprocess: true });
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  const env = { TUI_SIM_TOOLATHLON_ROOT: root };

  // Capture every process invocation the harness issues.
  const calls = [];
  const capturingRunner = fakeRunner({ status: 0 }, calls);

  const context = provisionToolathlonEnvironment(task, resolve(root, "ws"), {
    env, taskDir: dir, nonce: "nonce-mm", runProcess: capturingRunner,
  });
  assert.equal(context.status, "ready");
  // Provisioning ran the OFFICIAL preprocess entrypoint — must be module mode so
  // preprocess relative imports resolve exactly as official (uv run -m ...).
  const preprocessCall = calls.at(-1);
  const preMod = "tasks.finalpool.modmode.preprocess.main";
  assert.ok(preprocessCall.args.includes("-m"), "preprocess must use -m");
  assert.ok(preprocessCall.args.includes(preMod), `preprocess module ${preMod} expected`);
  // The loose script path must NOT be passed as a positional (that is script mode,
  // which crashes on `from .check_local import ...`).
  assert.ok(!preprocessCall.args.includes("tasks/finalpool/modmode/preprocess/main.py"));

  const evalCalls = [];
  evaluateToolathlonTask(task, context, { runProcess: fakeRunner({ status: 0 }, evalCalls), env });
  const evalCall = evalCalls.at(-1);
  const evalMod = "tasks.finalpool.modmode.evaluation.main";
  const dashM = evalCall.args.indexOf("-m");
  assert.ok(dashM >= 0, "evaluation must use -m");
  assert.equal(evalCall.args[dashM + 1], evalMod, "module name must immediately follow -m");
  assert.ok(!evalCall.args.includes("tasks/finalpool/modmode/evaluation/main.py"), "no loose script path");
  // The checker args the official evaluator passes must still ride after the module.
  assert.ok(evalCall.args.includes("--agent_workspace") && evalCall.args.includes("--groundtruth_workspace"));

  assert.equal(destroyToolathlonEnvironment(context).ok, true);
});

// --- provisioning + evaluation -----------------------------------------------

test("provision seeds the workspace and evaluation grades on the checker exit code", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-eval-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "delta", { initial: "hi\n" });
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  const env = { TUI_SIM_TOOLATHLON_ROOT: root };

  const context = provisionToolathlonEnvironment(task, resolve(root, "ws"), { env, taskDir: dir, nonce: "nonce-2" });
  assert.equal(context.status, "ready");
  assert.equal(readFileSync(join(context.paths.workspace, "seed.txt"), "utf8"), "hi\n");

  const passRunner = fakeRunner({ status: 0 });
  const passResult = evaluateToolathlonTask(task, context, { runProcess: passRunner, env });
  assert.equal(passResult.kind, TOOLATHLON_STATE_CHECK_KIND);
  assert.equal(passResult.required, true);
  assert.equal(passResult.pass, true);
  // The checker's stdout printed a reference answer; evidence must redact it to a hash.
  assert.equal(passResult.evidence.referenceValuesRedacted, true);
  assert.ok(!JSON.stringify(passResult).includes("REFERENCE-ANSWER-42"));
  assert.equal(typeof passResult.evidence.stdoutSha256, "string");

  const failResult = evaluateToolathlonTask(task, context, { runProcess: fakeRunner({ status: 1, stdout: "answer.txt missing\n" }), env });
  assert.equal(failResult.pass, false);
  assert.equal(failResult.evidence.verifierExitStatus, 1);

  assert.equal(destroyToolathlonEnvironment(context).ok, true);
});

test("evaluation fails closed when not ready or the lease is foreign", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-closed-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "epsilon");
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  const env = { TUI_SIM_TOOLATHLON_ROOT: root };

  const notReady = evaluateToolathlonTask(task, { status: "failed" }, { env });
  assert.equal(notReady.pass, false);
  assert.match(notReady.error, /not ready/u);

  const context = provisionToolathlonEnvironment(task, resolve(root, "ws"), { env, taskDir: dir, nonce: "nonce-3" });
  // Corrupt the lease manifest so ownership no longer matches.
  writeFileSync(join(context.paths.leaseDir, "manifest.json"), JSON.stringify({ kind: "x", leaseId: "other" }));
  const foreign = evaluateToolathlonTask(task, context, { runProcess: fakeRunner(), env });
  assert.equal(foreign.pass, false);
  assert.match(foreign.error, /does not match the lease/u);
});

test("gold self-check is flag-gated and reports statuses only (no groundtruth leak)", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-gold-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "zeta");
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  const env = { TUI_SIM_TOOLATHLON_ROOT: root };
  const context = provisionToolathlonEnvironment(task, resolve(root, "ws"), { env, taskDir: dir, nonce: "nonce-4" });

  assert.throws(() => runToolathlonGoldCheck(task, context, { env: {}, runProcess: fakeRunner() }), /gated/u);

  // Gold seeding copies groundtruth answer.txt into the workspace; the fake
  // runner then reports the checker's pass.
  const gold = runToolathlonGoldCheck(task, context, { confirmGold: true, env, runProcess: fakeRunner({ status: 0 }) });
  assert.equal(gold.pass, true);
  assert.equal(gold.oracle.pass, true);
  assert.equal(readFileSync(join(context.paths.workspace, "answer.txt"), "utf8").trim(), "42");
  const serialized = JSON.stringify(gold);
  assert.ok(!serialized.includes("REFERENCE-ANSWER-42"), "gold receipt must not carry checker stdout");
});

test("oracle survives the public-artifact projection with no reference-value leak", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-public-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTask(root, "eta");
  const material = readToolathlonTaskMaterial(dir);
  const task = syntheticTask(material);
  const env = { TUI_SIM_TOOLATHLON_ROOT: root };
  const context = provisionToolathlonEnvironment(task, resolve(root, "ws"), { env, taskDir: dir, nonce: "nonce-5" });
  const oracle = evaluateToolathlonTask(task, context, { runProcess: fakeRunner({ status: 0 }), env });

  const publicOracle = sanitizePublicEvaluator(oracle);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.equal(publicOracle.kind, TOOLATHLON_STATE_CHECK_KIND);
  assert.equal(publicOracle.pass, true);

  const publicResult = sanitizePublicResult({ id: task.id, family: task.family, oracle });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
  assert.ok(!JSON.stringify(publicResult).includes("REFERENCE-ANSWER-42"));
});

test("fixture instructions explain the workspace without leaking answers", () => {
  const text = toolathlonFixtureInstructions({ paths: { workspace: "/ws" } });
  assert.match(text, /Toolathlon/u);
  assert.match(text, /\/ws/u);
  assert.ok(!/groundtruth|answer\.txt|42/u.test(text));
});

// --- corpus builder ----------------------------------------------------------

test("buildToolathlonTasks projects records with distinct fingerprints and correct runnable flags", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-corpus-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pure = readToolathlonTaskMaterial(makeSyntheticTask(root, "pure-task", { servers: ["filesystem", "terminal"] }));
  const docker = readToolathlonTaskMaterial(makeSyntheticTask(root, "docker-task", { servers: ["filesystem", "canvas"] }));
  const saas = readToolathlonTaskMaterial(makeSyntheticTask(root, "saas-task", { servers: ["filesystem", "github"] }));

  const source = {
    path: "", // synthetic root already points at the checkout
    commit: "0".repeat(40),
    records: 3,
    tasks: {
      "pure-task": { contentSha256: pure.contentSha256 },
      "docker-task": { contentSha256: docker.contentSha256 },
      "saas-task": { contentSha256: saas.contentSha256 },
    },
  };
  const records = buildToolathlonTasks(root, source);
  assert.equal(records.length, 3);
  const byId = Object.fromEntries(records.map((r) => [r.id, r]));
  assert.equal(byId["toolathlon-pure-task"].runnable, true);
  assert.equal(byId["toolathlon-pure-task"].toolathlon.classification, "local-pure");
  assert.equal(byId["toolathlon-docker-task"].runnable, false);
  assert.equal(byId["toolathlon-docker-task"].toolathlon.feasibilityClass, "a");
  assert.match(byId["toolathlon-docker-task"].toolathlon.unmetRequirement, /deploy_containers\.sh/u);
  assert.equal(byId["toolathlon-saas-task"].runnable, false);
  assert.equal(byId["toolathlon-saas-task"].toolathlon.feasibilityClass, "b");
  for (const r of records) {
    assert.equal(r.family, TOOLATHLON_FAMILY);
    assert.equal(r.category, "tool-use");
    assert.equal(r.evaluator.kind, TOOLATHLON_STATE_CHECK_KIND);
    assert.equal(r.turns.length, 1);
    assert.equal(r.evaluator.referenceValuesRedacted, true);
  }
  const fps = new Set(records.map(materialTaskFingerprint));
  assert.equal(fps.size, 3);

  // Hash drift on a locked task must fail the build.
  assert.throws(
    () => buildToolathlonTasks(root, { ...source, tasks: { ...source.tasks, "pure-task": { contentSha256: "0".repeat(64) } } }),
    /locked content hash/u,
  );
});

test("select-batch can select toolathlon records by family from a built corpus", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-select-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pure = readToolathlonTaskMaterial(makeSyntheticTask(root, "select-pure", { servers: ["filesystem"] }));
  const source = { path: "", commit: "0".repeat(40), records: 1, tasks: { "select-pure": { contentSha256: pure.contentSha256 } } };
  const corpusPath = resolve(root, "corpus.json");
  writeFileSync(corpusPath, JSON.stringify(buildToolathlonTasks(root, source)));

  const run = spawnSync(process.execPath, [
    resolve(import.meta.dirname, "select-batch.mjs"),
    "1", "1", corpusPath, "--spec", "--family", "toolathlon",
  ], { encoding: "utf8", env: { ...process.env, TUI_SIM_CORPUS: corpusPath } });
  assert.equal(run.status, 0, run.stderr);
  const spec = JSON.parse(run.stdout);
  assert.equal(spec.length, 1);
  assert.equal(spec[0].id, "toolathlon-select-pure");
  assert.equal(spec[0].family, "toolathlon");
  assert.ok(spec[0].fingerprints.materialTaskSha256.length === 64);
});

test("toolathlonTask never emits reference-answer material in the record", (t) => {
  const root = makeSyntheticRoot(mkdtempSync(join(tmpdir(), "tlon-leak-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const material = readToolathlonTaskMaterial(makeSyntheticTask(root, "leak-check"));
  const record = toolathlonTask(material, { commit: "0".repeat(40) });
  const serialized = JSON.stringify(record);
  assert.ok(!serialized.includes("answer.txt\n42"));
  assert.ok(!serialized.includes("groundtruth_workspace/answer"));
  assert.equal(record.evaluator.hasGroundtruth, true);
});
