// harness-tasks - the SWE-bench Pro and Terminal-Bench 2.0 task loaders (C3b 2b2).
//
// Moved out of swe-adapter.mjs and tb2-adapter.mjs unchanged in what they load, so that two processes load the same
// tasks the same way: the runner (the adapters' load() call these) and the promote gate's pinned reference loader
// (gate-reference-loader.mjs), which builds every SWE and TB2 reference itself after a canary lane. This module imports
// only Node built-ins, so the loader can run it from a blob-pinned checkout of the grading base commit.
//
// Reference fields (task-reference.mjs strips them from every task object at load and keeps them out of editable code):
//   swe  _f2p, _p2p (the hidden fail-to-pass and pass-to-pass test ids), _tests (the test files to run), _setup (the
//        before_repo_set_cmd, which checks out the hidden tests), _gold (the gold patch)
//   tb2  _tests (the tests directory), _testFiles (each test file's path and sha256, so a reference names its test
//        content, not a location), _gold (the solution directory), _taskDir (the task directory, which holds both)
// The other underscore fields are the task's environment (image, workdir, limits), which the member tools need.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const HARNESS_TASKS_PROTOCOL = "omega-harness-tasks/v1";
export const SWE_DATASET = "ScaleAI/SWE-bench_Pro";

// ── Terminal-Bench 2.0 ─────────────────────────────────────────────────────────────────────────────────────────────

/** The Harbor tb2 task cache the runner reads: OMEGA_TB2_TASKS_DIR, else ~/.cache/harbor/tasks. */
export function tb2TasksDir(env = process.env) {
  return env.OMEGA_TB2_TASKS_DIR || path.join(homedir(), ".cache", "harbor", "tasks");
}

export function parseSizeMb(value) {
  const raw = String(value || "").trim().replace(/^"|"$/g, "");
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([kmgt]?i?b?)?$/i.exec(raw);
  if (!m) return NaN;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return NaN;
  const unit = (m[2] || "m").toLowerCase();
  if (unit.startsWith("t")) return Math.ceil(n * 1024 * 1024);
  if (unit.startsWith("g")) return Math.ceil(n * 1024);
  if (unit.startsWith("k")) return Math.ceil(n / 1024);
  return Math.ceil(n);
}

// Parse the bits we need off a tb2 task.toml without a TOML dependency.
export function parseTaskToml(t) {
  const out = { workdir: "/app", verifierTimeoutSec: 900 };
  const img = /docker_image\s*=\s*"([^"]+)"/.exec(t);
  if (img) out.dockerImage = img[1];
  const wd = /workdir\s*=\s*"([^"]+)"/.exec(t);
  if (wd) out.workdir = wd[1];
  const diff = /difficulty\s*=\s*"([^"]+)"/.exec(t);
  if (diff) out.difficulty = diff[1];
  const cat = /category\s*=\s*"([^"]+)"/.exec(t);
  if (cat) out.category = cat[1];
  const vto = /\[verifier\][\s\S]*?timeout_sec\s*=\s*([0-9.]+)/.exec(t);
  if (vto) out.verifierTimeoutSec = Number(vto[1]);
  const ato = /\[agent\][\s\S]*?timeout_sec\s*=\s*([0-9.]+)/.exec(t);
  if (ato) out.agentTimeoutSec = Number(ato[1]);
  const cpus = /\[environment\][\s\S]*?cpus\s*=\s*([0-9.]+)/.exec(t);
  if (cpus) out.cpus = Number(cpus[1]);
  const memory = /\[environment\][\s\S]*?memory_mb\s*=\s*([0-9.]+)/.exec(t);
  if (memory) out.memoryMb = Number(memory[1]);
  const storage = /\[environment\][\s\S]*?storage_mb\s*=\s*([0-9.]+)/.exec(t);
  if (storage) out.storageMb = Number(storage[1]);
  const memoryLegacy = /\[environment\][\s\S]*?\bmemory\s*=\s*("[^"]+"|[^\n#]+)/.exec(t);
  if (!Number.isFinite(out.memoryMb) && memoryLegacy) out.memoryMb = parseSizeMb(memoryLegacy[1]);
  const storageLegacy = /\[environment\][\s\S]*?\bstorage\s*=\s*("[^"]+"|[^\n#]+)/.exec(t);
  if (!Number.isFinite(out.storageMb) && storageLegacy) out.storageMb = parseSizeMb(storageLegacy[1]);
  const internet = /\[environment\][\s\S]*?allow_internet\s*=\s*(true|false)/i.exec(t);
  if (internet) out.allowInternet = internet[1].toLowerCase() === "true";
  const compose = /custom_docker_compose\s*=\s*(true|false)/i.exec(t);
  if (compose) out.customDockerCompose = compose[1].toLowerCase() === "true";
  return out;
}

function maybeAddTaskRoot(byId, id, taskDir, source, priority) {
  if (!id || !taskDir) return;
  if (!existsSync(path.join(taskDir, "task.toml")) || !existsSync(path.join(taskDir, "instruction.md"))) return;
  let mtime = 0;
  try { mtime = statSync(taskDir).mtimeMs || 0; } catch {}
  const existing = byId.get(id);
  if (!existing || priority > existing.priority || (priority === existing.priority && mtime > existing.mtime)) {
    byId.set(id, { id, taskDir, source, priority, mtime });
  }
}

function scanHarborPackageLayout(byId, terminalBenchDir, priority) {
  if (!existsSync(terminalBenchDir)) return;
  for (const taskId of readdirSync(terminalBenchDir)) {
    const taskBase = path.join(terminalBenchDir, taskId);
    let st; try { st = statSync(taskBase); } catch { continue; }
    if (!st.isDirectory()) continue;
    maybeAddTaskRoot(byId, taskId, taskBase, "packages/terminal-bench", priority);
    for (const digest of readdirSync(taskBase)) {
      const taskDir = path.join(taskBase, digest);
      let dst; try { dst = statSync(taskDir); } catch { continue; }
      if (!dst.isDirectory()) continue;
      maybeAddTaskRoot(byId, taskId, taskDir, "packages/terminal-bench", priority);
    }
  }
}

function scanLegacyHarborLayout(byId, tasksDir) {
  for (const hash of readdirSync(tasksDir)) {
    if (hash === "packages") continue;
    const hashDir = path.join(tasksDir, hash);
    let st; try { st = statSync(hashDir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const entry of readdirSync(hashDir)) {
      const taskDir = path.join(hashDir, entry);
      maybeAddTaskRoot(byId, entry, taskDir, "legacy-hash", 10);
    }
  }
}

// Discover each task root from Harbor's old cache layout and the current package layout:
//   old: ~/.cache/harbor/tasks/<hash>/<task-id>/{task.toml,instruction.md,...}
//   new: ~/.cache/harbor/tasks/packages/terminal-bench/<task-id>/<digest>/{task.toml,instruction.md,...}
export function discoverTb2TaskRoots(tasksDir) {
  if (!tasksDir || !existsSync(tasksDir)) return [];
  const byId = new Map();
  maybeAddTaskRoot(byId, path.basename(tasksDir), tasksDir, "direct", 20);
  scanHarborPackageLayout(byId, path.join(tasksDir, "packages", "terminal-bench"), 30);
  if (path.basename(tasksDir) === "terminal-bench" && path.basename(path.dirname(tasksDir)) === "packages") {
    scanHarborPackageLayout(byId, tasksDir, 30);
  }
  scanLegacyHarborLayout(byId, tasksDir);
  const roots = [...byId.values()].map(({ id, taskDir, source }) => ({ id, taskDir, source }));
  roots.sort((a, b) => a.id.localeCompare(b.id));
  return roots;
}

/** Every regular file under `dir`, as [{ path (relative, "/"-separated), sha256 }], sorted by path; null if unreadable. */
export function treeFileDigests(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs).sort()) {
      const file = path.join(abs, name);
      const relPath = rel ? rel + "/" + name : name;
      const st = statSync(file);
      if (st.isDirectory()) walk(file, relPath);
      else if (st.isFile()) out.push({ path: relPath, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") });
    }
  };
  try { walk(dir, ""); } catch { return null; }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The runnable tb2 tasks, as tb2-adapter.mjs load() has always built them (plus _testFiles). Gold (solution dir), the
 * tests dir and their digests live in oracle-only underscore fields; task-reference.mjs strips them at load.
 */
export function loadTb2Tasks({ env = process.env } = {}) {
  const tasks = [];
  // P49 task-selection lever: OMEGA_TB2_SKIP = comma-list of task ids to EXCLUDE (proven-impossible / not worth the 6h
  // wall). Focused-run lever: OMEGA_TB2_ONLY = comma-list of task ids to run EXCLUSIVELY.
  const skip = new Set(String(env.OMEGA_TB2_SKIP || "").split(",").map((s) => s.trim()).filter(Boolean));
  const only = new Set(String(env.OMEGA_TB2_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean));
  for (const { id, taskDir, source } of discoverTb2TaskRoots(tb2TasksDir(env))) {
    if (skip.has(id)) continue;
    if (only.size && !only.has(id)) continue;
    let instruction = "";
    try { instruction = readFileSync(path.join(taskDir, "instruction.md"), "utf8"); } catch { continue; }
    if (!instruction.trim()) continue;
    let toml = "";
    try { toml = readFileSync(path.join(taskDir, "task.toml"), "utf8"); } catch { toml = ""; }
    const meta = parseTaskToml(toml);
    const testsDir = path.join(taskDir, "tests");
    // A task is honestly gradable only if it has the real grader (tests/test.sh) AND a single-image env
    // (this oracle path is single `docker run`; compose/multi-service tasks are not graded here).
    if (!existsSync(path.join(testsDir, "test.sh"))) continue;
    if (!meta.dockerImage) continue;
    const solutionDir = path.join(taskDir, "solution");
    tasks.push({
      id,
      benchmark: "tb2",
      instruction: instruction.trim(),
      workdir: meta.workdir,
      difficulty: meta.difficulty || "",
      category: meta.category || "",
      // ── GOLD / GRADER: oracle-only, removed from the task object at load (task-reference.mjs).
      _taskDir: taskDir,
      _gold: existsSync(solutionDir) ? solutionDir : "",
      _tests: testsDir,
      _testFiles: treeFileDigests(testsDir) || [],
      // ── the task's environment (member tools use it): image, limits, timeouts.
      _image: meta.dockerImage,
      _verifierTimeoutSec: meta.verifierTimeoutSec,
      _agentTimeoutSec: meta.agentTimeoutSec,
      _cpus: meta.cpus,
      _memoryMb: meta.memoryMb,
      _storageMb: meta.storageMb,
      _allowInternet: meta.allowInternet,
      _customDockerCompose: !!meta.customDockerCompose,
      _sourceLayout: source || "",
    });
  }
  return tasks;
}

/**
 * The reference of a tb2 task as loadTb2Tasks returns it (or as the oracle router's graded view restores it): what a
 * grade compares against and the environment it grades in. No path: the test files are named by their sha256, so the
 * runner's reference and the gate's (built from its checked copies) have the same handle exactly when the bytes agree.
 */
export function tb2Reference(task) {
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);
  return {
    benchmark: "tb2",
    id: String(task && task.id),
    image: task && task._image ? String(task._image) : null,
    workdir: (task && task.workdir) || "/app",
    verifierTimeoutSec: num(task && task._verifierTimeoutSec),
    memoryMb: num(task && task._memoryMb),
    cpus: num(task && task._cpus),
    allowInternet: task && typeof task._allowInternet === "boolean" ? task._allowInternet : null,
    tests: (Array.isArray(task && task._testFiles) ? task._testFiles : []).map((f) => ({ path: String(f && f.path), sha256: String(f && f.sha256) })),
  };
}

// ── SWE-bench Pro ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The swebench-venv python the runner uses: OMEGA_SWE_PYTHON, else <context root>/swebench-venv/bin/python. */
export function sweTasksPython(env = process.env, contextRoot = "") {
  if (env.OMEGA_SWE_PYTHON) return String(env.OMEGA_SWE_PYTHON);
  const root = env.OMEGA_CTX || env.OMEGA_CONTEXT_ROOT || contextRoot;
  return root ? path.resolve(String(root), "swebench-venv/bin/python") : "";
}

/**
 * The SWE-bench Pro instances, as swe-adapter.mjs load() has always built them: loaded through the swebench-venv
 * `datasets`. SWE_N slices, SWE_INSTANCE_IDS keeps rows whose id contains a needle. Throws when the loader fails.
 */
export function loadSweTasks({ env = process.env, python = sweTasksPython(env) } = {}) {
  if (!python) throw new Error("no swebench-venv python (set OMEGA_SWE_PYTHON or OMEGA_CTX)");
  const nTasks = env.SWE_N ? Number(env.SWE_N) : 731; // default = ALL 731, no cap
  const sliceExpr = nTasks && nTasks < 731 ? `test[:${nTasks}]` : "test";
  const js = execFileSync(
    python,
    ["-c", `import json
from datasets import load_dataset
d=load_dataset('${SWE_DATASET}',split='${sliceExpr}')
print(json.dumps([{
 'id':r['instance_id'],'repo':r['repo'],'base':r['base_commit'],
	 'problem':(r['problem_statement'] or '')[:6000],
	 'requirements':(r.get('requirements') or '')[:8000],
	 'interface':(r.get('interface') or '')[:8000],
 'f2p':r['fail_to_pass'],'p2p':r['pass_to_pass'],
 'image':r['dockerhub_tag'],'setup':r['before_repo_set_cmd'],
 'tests':r['selected_test_files_to_run'],'gold':r['patch']} for r in d]))`],
    { maxBuffer: 2e8, timeout: 600000, env: { ...env, HF_HUB_DISABLE_PROGRESS_BARS: "1" } },
  ).toString();
  let rows = JSON.parse(js);
  // Optional INSTANCE SUBSET: comma-separated instance ids OR substrings; keeps a row iff its id contains ANY needle.
  const subset = String(env.SWE_INSTANCE_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (subset.length) rows = rows.filter((r) => subset.some((needle) => String(r.id).includes(needle)));
  return rows.map((r) => ({
    id: r.id,
    benchmark: "swe",
    repo: r.repo,
    base: r.base,
    problem: r.problem,
    requirements: r.requirements,
    interface: r.interface,
    // ground truth: removed from the task object at load (task-reference.mjs); only the grader reads it.
    _f2p: r.f2p, // fail_to_pass  (Python-repr list string; the driver parses it with python's eval, NOT JSON)
    _p2p: r.p2p, // pass_to_pass  (idem)
    _image: r.image, // dockerhub_tag → jefzda/sweap-images:{_image} (the environment, not a reference)
    _setup: r.setup, // before_repo_set_cmd (the official entryscript uses only its LAST line)
    _tests: r.tests, // selected_test_files_to_run (Python-repr list string) — passed to run_script.sh
    _gold: r.gold, // GOLD solution patch (smoke driver only; never used to grade)
  }));
}

/** The reference of a SWE task as loadSweTasks returns it: the hidden test ids, the test files, the setup command, and
 * the instance (repo, base commit, image) they apply to. The gold patch is not part of it: no grade reads it. */
export function sweReference(task) {
  const str = (v) => (v == null ? null : String(v));
  return {
    benchmark: "swe",
    id: String(task && task.id),
    repo: str(task && task.repo),
    base: str(task && task.base),
    image: str(task && task._image),
    setup: str(task && task._setup),
    tests: str(task && task._tests),
    f2p: str(task && task._f2p),
    p2p: str(task && task._p2p),
  };
}
