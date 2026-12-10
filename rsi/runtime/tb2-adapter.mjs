// tb2-adapter.mjs — per-benchmark ADAPTER for Terminal-Bench 2.0 (tb2), so the ONE society-org can run it.
//
// Bridges the REAL existing harness — NO new solver, NO new grader:
//   * Tasks load from the OFFICIAL Harbor tb2 dataset cache (~/.cache/harbor/tasks) — the exact task
//     definitions `uvx harbor run -d terminal-bench@2.0` uses (task.toml + instruction.md + environment/
//     Dockerfile + solution/ + tests/).
//   * The ORACLE is execution-grounded: it `docker run`s the task's OFFICIAL image
//     (alexgshaw/<task>:20251031 — the SAME image Harbor uses), applies the society's candidate, then runs
//     the task's OWN `tests/test.sh` (the real grader: it bootstraps uv+python and runs the task's pytest
//     `test_outputs.py`, writing the reward to /logs/verifier/reward.{json,txt} like Harbor). reward>=1 ⇒ ok:true.
//   * If docker / the image / the container is unavailable, the oracle THROWS 'tb2 infra unavailable: ...'
//     so the org records the task as SKIPPED — NEVER a fake pass, NEVER a false fail.
//
// CONTRACT (ESM) — matches the sibling adapters (swe-adapter.mjs etc.) + the org's channel (omega-org.mjs):
//   load()              -> tasks [{id, benchmark:'tb2', instruction, ...,  _gold/_tests/_testFiles/_taskDir/_image INSIDE}]
//                          (C3b 2b2: loaded by harness-tasks.mjs; task-reference.mjs strips the reference fields)
//   memberTools(ctx)    -> [tool,...]  the SOLVE tools (container exec / write_file). ctx carries ctx.task.
//                          propose_solution is OWNED BY THE ORG (it pushes {answer|patch} to CANDIDATES),
//                          so it is NOT one of these tools — exactly like swe-adapter.
//   brief(task)         -> the benchmark-aware member instruction (produce a shell script → propose_solution).
//   oracle(task, cands) -> { ok, reason, by } — grade accepted candidates via the REAL tests/test.sh
//                          (the grade itself: tb2-verdict.mjs, C3b 2b2).
//
// GOVERNANCE: the oracle NEVER peeks at task._gold; it RUNS the real grader. _gold/_tests/_testFiles/_taskDir are oracle-only:
// since C3b 2b2 task-reference.mjs removes them from every task object at load, and the oracle router hands them back to
// this oracle only (from the runner's reference holder). brief()/memberTools() never expose them, and the member
// terminal anti-leak-guards the solution path (forbidden) + grader files (read-only).
// Module is import-side-effect-free beyond importing CORE's `tool` (no provider/credentials needed to import).

import { appendFileSync, mkdirSync, readFileSync, readdirSync, existsSync, statSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
import { loadTb2Tasks, tb2Reference } from "./harness-tasks.mjs";
import {
  applyPatchHostSide as applyPatchHostSideWith,
  looksLikeFallbackScript,
  shellQuote,
  tb2GradeArtifact,
  tb2RunArgs as tb2RunArgsFor,
  tb2Settings,
  timeoutSlackMs,
  withInnerTimeout,
} from "./tb2-verdict.mjs";

const RUNTIME_LAYOUT = resolveRuntimeLayout();
const CORE = RUNTIME_LAYOUT.coreDist;
const { tool } = await import(CORE);
const { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs } = await import("../components/heavy-runtime-policy.mjs");
const { reuseOomDecision } = await import("../components/tb2-oom-policy.mjs");
const { producerSmokeProofDecision, buildProducerSmokeCandidate, producerSmokeProofAuditRow, producerSmokeProofNextStep } = await import("../components/producer-smoke-proof.mjs");

const BENCHMARK = "tb2";
const RUNS_DIR = path.dirname(new URL(import.meta.url).pathname);
const BRAIN_DIR = path.join(RUNS_DIR, "omega-brain");
const ORG_AUDIT = path.join(RUNS_DIR, "omega-org.audit.jsonl");

// Docker host (colima socket; matches examples/terminal-bench/run-tb2.sh + swe-adapter).
const DOCKER_HOST =
  process.env.DOCKER_HOST || `unix://${path.join(homedir(), ".colima", "default", "docker.sock")}`;
const TB2_DOCKER_MEM_MB = Math.max(512, Number(process.env.OMEGA_TB2_DOCKER_MEM_MB || 4096));
const TB2_FORCE_DOCKER_MEM_MB = Math.max(0, Number(process.env.OMEGA_TB2_FORCE_DOCKER_MEM_MB || 0));
const TB2_STALE_MIN = Math.max(5, Number(process.env.OMEGA_TB2_STALE_MIN || 20));
const TB2_MAX_MAKE_JOBS = Math.max(1, Number(process.env.OMEGA_TB2_MAX_MAKE_JOBS || Math.min(4, Math.max(2, Math.floor(TB2_DOCKER_MEM_MB / 1536)))));
const TB2_REPLAY_CAPTURE_AGE_SEC = Math.max(60, Number(process.env.OMEGA_TB2_REPLAY_CAPTURE_AGE_SEC || 6 * 3600));
const TB2_REPLAY_CAPTURE_MAX_FILES = Math.max(1, Number(process.env.OMEGA_TB2_REPLAY_CAPTURE_MAX_FILES || 24));
const TB2_REPLAY_CAPTURE_MAX_FILE_BYTES = Math.max(1024, Number(process.env.OMEGA_TB2_REPLAY_CAPTURE_MAX_FILE_BYTES || 96 * 1024));
const TB2_REPLAY_CAPTURE_MAX_PAYLOAD_BYTES = Math.max(4096, Number(process.env.OMEGA_TB2_REPLAY_CAPTURE_MAX_PAYLOAD_BYTES || 36 * 1024));
const TB2_SWEEP_MAX_REMOVALS = Math.max(0, Number(process.env.OMEGA_TB2_SWEEP_MAX_REMOVALS || 4));
const TB2_EXEC_DEFAULT_MS = Math.max(30000, Number(process.env.OMEGA_TB2_EXEC_DEFAULT_MS || 120000));
const TB2_EXEC_HEAVY_MS = heavyRuntimeMs(process.env.OMEGA_TB2_EXEC_MS, {
  benchmark: "tb2",
  env: process.env,
  fallback: HEAVY_RUNTIME_MIN_MS,
  min: TB2_EXEC_DEFAULT_MS,
});
const TB2_EXEC_QUICK_MAX_MS = Math.max(TB2_EXEC_DEFAULT_MS, Number(process.env.OMEGA_TB2_EXEC_QUICK_MAX_MS || 180000));
const FLEET_RUN_STARTED_AT = process.env.OMEGA_FLEET_RUN_STARTED_AT || "";
// The work-container run settings the grade (tb2-verdict.mjs) uses too; read from the environment at import as before.
const TB2_RUN_SETTINGS = { ...tb2Settings(process.env), dockerMemMb: TB2_DOCKER_MEM_MB, fleetRunStartedAt: FLEET_RUN_STARTED_AT };

function docker(args, { input, timeoutMs = 600000 } = {}) {
  const r = spawnSync("docker", args, {
    env: { ...process.env, DOCKER_HOST },
    input,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
  return {
    code: typeof r.status === "number" ? r.status : (r.signal ? 124 : 1),
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    timedOut: r.signal === "SIGTERM",
  };
}

function containerHealth(name) {
  if (!name) return { exists: false, running: false, oomKilled: false, status: "" };
  const r = docker(["inspect", "-f", "{{.State.Status}} {{.State.Running}} {{.State.OOMKilled}}", name], { timeoutMs: 20000 });
  if (r.code !== 0) return { exists: false, running: false, oomKilled: false, status: "missing" };
  const [status = "", running = "false", oomKilled = "false"] = String(r.stdout || "").trim().split(/\s+/);
  return { exists: true, running: running === "true", oomKilled: oomKilled === "true", status };
}

function containerLabels(name) {
  if (!name) return {};
  const r = docker(["inspect", "-f", "{{json .Config.Labels}}", name], { timeoutMs: 20000 });
  if (r.code !== 0) return {};
  try {
    const parsed = JSON.parse(String(r.stdout || "{}").trim() || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function activeTb2ExecContainers() {
  const live = new Set();
  try {
    const r = spawnSync("ps", ["-axo", "command"], { encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    for (const line of String(r.stdout || "").split("\n")) {
      if (!/docker\s+exec\b/.test(line)) continue;
      const m = line.match(/\b(omega-tb2-work-[^\s]+)/);
      if (m) live.add(m[1]);
    }
  } catch {}
  return live;
}

function parseDockerLabels(raw) {
  const labels = {};
  for (const part of String(raw || "").split(",")) {
    const idx = part.indexOf("=");
    if (idx > 0) labels[part.slice(0, idx)] = part.slice(idx + 1);
  }
  return labels;
}

function parseDockerCreatedAt(raw) {
  const text = String(raw || "").trim().replace(/\s+[A-Z]{2,5}$/, "");
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : 0;
}

function listTb2WorkContainers() {
  const r = docker(["ps", "--filter", "name=omega-tb2-work-", "--format", "{{.Names}}\t{{.CreatedAt}}\t{{.Labels}}"], { timeoutMs: 20000 });
  if (r.code !== 0) return [];
  const rows = [];
  for (const line of (r.stdout || "").split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const name = parts[0].trim();
    if (!name.startsWith("omega-tb2-work-")) continue;
    const labels = parseDockerLabels(parts.slice(2).join("\t"));
    if (labels["omega.rsi"] !== "tb2") continue;
    rows.push({
      name,
      createdAt: parts[1].trim(),
      createdMs: parseDockerCreatedAt(parts[1]),
      taskId: labels["omega.task"] || "",
      member: labels["omega.member"] || "",
      pid: labels["omega.pid"] || "",
      runStartedAt: labels["omega.runStartedAt"] || "",
    });
  }
  return rows;
}

function noteTb2Attempt(event) {
  try {
    mkdirSync(BRAIN_DIR, { recursive: true });
    appendFileSync(path.join(BRAIN_DIR, "tb2-test-attempts.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {}
}

function noteProducerSmokeProof(event) {
  try {
    mkdirSync(BRAIN_DIR, { recursive: true });
    const row = { ts: new Date().toISOString(), ...event };
    appendFileSync(path.join(BRAIN_DIR, "producer-smoke-proof.jsonl"), JSON.stringify(row) + "\n");
    appendFileSync(ORG_AUDIT, JSON.stringify(row) + "\n");
  } catch {}
}

function noteTb2VerifierProcessHygiene(event) {
  try {
    mkdirSync(BRAIN_DIR, { recursive: true });
    const row = { ts: new Date().toISOString(), ...event };
    appendFileSync(path.join(BRAIN_DIR, "tb2-verifier-process-hygiene.jsonl"), JSON.stringify(row) + "\n");
    appendFileSync(ORG_AUDIT, JSON.stringify(row) + "\n");
  } catch {}
}

function taskMemoryMb(task) {
  if (TB2_FORCE_DOCKER_MEM_MB >= 128) return Math.ceil(TB2_FORCE_DOCKER_MEM_MB);
  const fromTask = Number(task && task._memoryMb);
  return Math.max(128, Math.ceil(Number.isFinite(fromTask) && fromTask > 0 ? fromTask : TB2_DOCKER_MEM_MB));
}

function taskCpus(task) {
  const fromTask = Number(task && task._cpus);
  return Number.isFinite(fromTask) && fromTask > 0 ? fromTask : 0;
}

function maxMakeJobsForMem(memoryMb) {
  return Math.max(1, Math.min(TB2_MAX_MAKE_JOBS, Math.min(4, Math.max(2, Math.floor(Number(memoryMb || 0) / 1536)))));
}

function taskRunSettings(task) {
  return {
    memoryMb: taskMemoryMb(task),
    cpus: taskCpus(task),
    allowInternet: task && typeof task._allowInternet === "boolean" ? task._allowInternet : undefined,
  };
}

function tb2RunArgs(args) {
  return tb2RunArgsFor(args, TB2_RUN_SETTINGS);
}

// ── load() ─────────────────────────────────────────────────────────────────────
// The runnable tb2 tasks (harness-tasks.mjs loadTb2Tasks, C3b 2b2: the gate's pinned reference loader loads them the
// same way). Gold (solution dir), the tests dir and their digests live in oracle-only underscore fields, which
// task-reference.mjs removes from every task object at load.
export function load() {
  return loadTb2Tasks({ env: process.env });
}

// Smoke helper: the GOLD solution script for a task (oracle-side data → a KNOWN-CORRECT candidate).
// NOT part of the member-visible surface. It needs the task as loadTb2Tasks returns it: a task object the runner holds
// has no _gold (task-reference.mjs, C3b 2b2).
export function _goldScript(task) {
  if (!task || !task._gold) throw new Error("no gold for task");
  for (const c of ["solve.sh", "solution.sh"]) {
    const p = path.join(task._gold, c);
    if (existsSync(p)) return readFileSync(p, "utf8");
  }
  const entries = readdirSync(task._gold).filter((f) => f.endsWith(".sh") || f.endsWith(".py"));
  if (entries.length) return readFileSync(path.join(task._gold, entries[0]), "utf8");
  throw new Error(`no solution script in ${task._gold}`);
}

function memberKeys(memberName) {
  const raw = String(memberName || "").trim();
  const norm = raw.toLowerCase().replace(/[^a-z0-9_ -]/g, "").replace(/\s+/g, "_");
  return [...new Set([raw, norm].filter(Boolean))];
}

function rememberWorkContainer(task, memberName, name) {
  if (!task || !task.id || !name) return;
  (globalThis.__OMEGA_TB2_WORK ||= {})[task.id] = name;
  const byTask = (globalThis.__OMEGA_TB2_WORK_BY_MEMBER ||= {});
  const map = (byTask[task.id] ||= {});
  for (const k of memberKeys(memberName)) map[k] = name;
}

function forgetWorkContainer(task, memberName, name) {
  if (!task || !task.id) return;
  if (globalThis.__OMEGA_TB2_WORK && globalThis.__OMEGA_TB2_WORK[task.id] === name) delete globalThis.__OMEGA_TB2_WORK[task.id];
  const map = globalThis.__OMEGA_TB2_WORK_BY_MEMBER && globalThis.__OMEGA_TB2_WORK_BY_MEMBER[task.id];
  if (!map) return;
  for (const k of memberKeys(memberName)) if (!name || map[k] === name) delete map[k];
  for (const k of Object.keys(map)) if (!name || map[k] === name) delete map[k];
  if (Object.keys(map).length === 0) delete globalThis.__OMEGA_TB2_WORK_BY_MEMBER[task.id];
}

function discardOomKilledWorkContainer(task, memberName, name, context, { force = false } = {}) {
  const h = containerHealth(name);
  if (!h.oomKilled) return "";
  // Sticky-flag policy (2026-07-03 review fix): a RUNNING container holds the member's work —
  // a transient child OOM (pip build, chromium renderer) must never destroy hours of state.
  // Restart it instead: files survive, the sticky flag clears. Only a dead container (or an
  // explicit force from the oracle's restart-failed fallback) is destroyed.
  if (h.running && !force) {
    const rs = docker(["restart", "-t", "5", name], { timeoutMs: 60000 });
    if (rs.code === 0) {
      console.log(`[tb2-adapter] ${task && task.id ? task.id : ""} work container ${name} restarted ${context} (child OOM; files preserved, sticky flag cleared)`);
      return "";
    }
    // restart failed → genuinely unhealthy; fall through to destroy
  }
  docker(["rm", "-f", name], { timeoutMs: 30000 });
  forgetWorkContainer(task, memberName, name);
  return `tb2 work container OOMKilled ${context}; discarded unhealthy container; retry with smaller memory use`;
}

function healthyWorkContainer(task, memberName, name) {
  if (!name) return "";
  const h = containerHealth(name);
  // Docker's OOMKilled flag is sticky (one transient child kill sets it forever).
  // A RUNNING container holds the member's work — keep it; only discard dead ones.
  const reuse = reuseOomDecision({ running: h.running, oomKilled: h.oomKilled });
  if (reuse.action === "discard") {
    docker(["rm", "-f", name], { timeoutMs: 30000 });
    forgetWorkContainer(task, memberName, name);
    return "";
  }
  if (reuse.note) console.log(`[tb2-adapter] ${task && task.id ? task.id : ""} work container ${name}: ${reuse.note}`);
  if (!h.running) return "";
  const labels = containerLabels(name);
  if (labels["omega.rsi"] !== "tb2" || labels["omega.kind"] !== "work") return "";
  if (task && task.id && labels["omega.task"] && labels["omega.task"] !== task.id) {
    forgetWorkContainer(task, memberName, name);
    return "";
  }
  if (labels["omega.pid"] !== String(process.pid)) {
    forgetWorkContainer(task, memberName, name);
    return "";
  }
  if (FLEET_RUN_STARTED_AT && labels["omega.runStartedAt"] && labels["omega.runStartedAt"] !== FLEET_RUN_STARTED_AT) {
    forgetWorkContainer(task, memberName, name);
    return "";
  }
  return name;
}

function reusableWorkContainer(task, memberName) {
  if (!task || !task.id) return "";
  const map = globalThis.__OMEGA_TB2_WORK_BY_MEMBER && globalThis.__OMEGA_TB2_WORK_BY_MEMBER[task.id];
  if (map) {
    for (const k of memberKeys(memberName)) {
      const mapped = healthyWorkContainer(task, memberName, map[k]);
      if (mapped) return mapped;
    }
  }
  const latest = globalThis.__OMEGA_TB2_WORK && globalThis.__OMEGA_TB2_WORK[task.id];
  const latestHealthy = healthyWorkContainer(task, memberName, latest);
  if (latestHealthy) return latestHealthy;

  const activeExec = activeTb2ExecContainers();
  const keys = new Set(memberKeys(memberName));
  const rows = listTb2WorkContainers()
    .filter((r) => r.taskId === task.id && keys.has(r.member) && r.pid === String(process.pid) && !activeExec.has(r.name))
    .sort((a, b) => b.createdMs - a.createdMs);
  for (const r of rows) {
    const healthy = healthyWorkContainer(task, memberName, r.name);
    if (healthy) {
      rememberWorkContainer(task, memberName, healthy);
      return healthy;
    }
  }
  return "";
}

function isContainerRunning(name) {
  const h = containerHealth(name);
  return h.running && !h.oomKilled;
}

function sweepStaleTb2WorkContainers(task, memberName, keepName = "") {
  if (TB2_SWEEP_MAX_REMOVALS <= 0) return;
  try {
    const rows = listTb2WorkContainers();
    if (!rows.length) return;
    const cutoff = Date.now() - TB2_STALE_MIN * 60 * 1000;
    const activeExec = activeTb2ExecContainers();
    const keep = new Set([keepName].filter(Boolean));
    const sameKey = `${task && task.id || ""}\t${String(memberName || "")}`;
    const newestByKey = new Map();
    for (const r of rows) {
      const key = `${r.taskId}\t${r.member}`;
      const prev = newestByKey.get(key);
      if (!prev || r.createdMs > prev.createdMs) newestByKey.set(key, r);
    }
    const targets = [];
    for (const r of rows) {
      if (keep.has(r.name) || activeExec.has(r.name)) continue;
      const key = `${r.taskId}\t${r.member}`;
      const newest = newestByKey.get(key);
      const deadOwner = r.pid && !pidAlive(r.pid);
      const wrongRun = FLEET_RUN_STARTED_AT && r.runStartedAt && r.runStartedAt !== FLEET_RUN_STARTED_AT;
      if (newest && newest.name === r.name && !deadOwner && !wrongRun) continue;
      const stale = Number.isFinite(r.createdMs) && r.createdMs > 0 && r.createdMs < cutoff;
      const sameTaskDuplicate = key === sameKey && stale;
      const otherTaskStale = r.taskId !== (task && task.id) && stale;
      if (deadOwner || wrongRun || sameTaskDuplicate || otherTaskStale) targets.push(r);
    }
    targets.sort((a, b) => a.createdMs - b.createdMs);
    for (const r of targets.slice(0, TB2_SWEEP_MAX_REMOVALS)) {
      docker(["rm", "-f", r.name], { timeoutMs: 8000 });
    }
  } catch { /* best-effort only */ }
}

function pickWorkContainer(task, choice) {
  if (!task || !task.id) return "";
  const direct = choice && (choice.workContainer || choice.tb2WorkContainer);
  const directHealthy = healthyWorkContainer(task, choice && choice.by, direct);
  if (directHealthy) return directHealthy;
  const map = globalThis.__OMEGA_TB2_WORK_BY_MEMBER && globalThis.__OMEGA_TB2_WORK_BY_MEMBER[task.id];
  if (map && choice && choice.by) {
    for (const k of memberKeys(choice.by)) {
      const mapped = healthyWorkContainer(task, choice.by, map[k]);
      if (mapped) return mapped;
    }
  }
  const latest = globalThis.__OMEGA_TB2_WORK && globalThis.__OMEGA_TB2_WORK[task.id];
  return healthyWorkContainer(task, choice && choice.by, latest);
}

// GRADE SERIALIZATION: the fleet-wide grade lock (tb2-verdict.mjs) lives under the runtime state root.
const TB2_GRADE_LOCK = process.env.OMEGA_TB2_GRADE_LOCK || path.join(RUNTIME_LAYOUT.stateRoot, "tb2-grade.lock");
// Apply a unified diff to a container WITHOUT relying on git/patch inside the image (tb2-verdict.mjs).
export function applyPatchHostSide(cname, workdir, patchText) {
  return applyPatchHostSideWith(docker, cname, workdir, patchText);
}

function captureWorkReplayScript(task, cname, workdir) {
  const wd = workdir || task.workdir || "/app";
  const py = `
import base64, json, os, stat, time
root = os.getcwd()
now = time.time()
max_age = ${JSON.stringify(TB2_REPLAY_CAPTURE_AGE_SEC)}
max_files = ${JSON.stringify(TB2_REPLAY_CAPTURE_MAX_FILES)}
max_file_bytes = ${JSON.stringify(TB2_REPLAY_CAPTURE_MAX_FILE_BYTES)}
max_payload_bytes = ${JSON.stringify(TB2_REPLAY_CAPTURE_MAX_PAYLOAD_BYTES)}
skip_dirs = {".git", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", ".venv", "venv", "env", "dist", "build", "target"}
source_ext = {".c",".cc",".cpp",".h",".hpp",".py",".js",".ts",".mjs",".sh",".bash",".go",".rs",".java",".rb",".php",".pl",".r",".lua",".sql",".json",".yaml",".yml",".toml",".ini",".cfg",".conf",".txt",".md",".csv",".xml",".html",".css",".patch",".diff",".cmake",".mk",".make",".s",".asm"}
items = []
for cur, dirs, files in os.walk(root, topdown=True):
    dirs[:] = [d for d in dirs if d not in skip_dirs]
    for name in files:
        p = os.path.join(cur, name)
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        if st.st_size <= 0 or st.st_size > max_file_bytes:
            continue
        if now - st.st_mtime > max_age:
            continue
        rel = os.path.relpath(p, root).replace(os.sep, "/")
        if rel.startswith("../") or rel in {"/tests", "/logs"}:
            continue
        ext = os.path.splitext(rel)[1].lower()
        depth = rel.count("/")
        items.append((0 if ext in source_ext else 1, depth, -st.st_mtime, rel, st))
items.sort()
out = []
payload_bytes = 0
for _, _, _, rel, st in items:
    if len(out) >= max_files:
        break
    p = os.path.join(root, rel)
    try:
        data = open(p, "rb").read()
    except OSError:
        continue
    enc = base64.b64encode(data).decode("ascii")
    if payload_bytes + len(enc) > max_payload_bytes:
        continue
    payload_bytes += len(enc)
    out.append({"path": rel, "mode": oct(stat.S_IMODE(st.st_mode))[2:], "data": enc})
print(json.dumps({"files": out, "payloadBytes": payload_bytes}, separators=(",", ":")))
`.trimStart();
  const cmd = `cd ${shellQuote(wd)} && if command -v python3 >/dev/null 2>&1; then python3 -; elif command -v python >/dev/null 2>&1; then python -; else exit 127; fi`;
  const r = docker(["exec", "-i", cname, "bash", "-lc", cmd], { input: py, timeoutMs: 30000 });
  if (r.code !== 0) return { script: "", fileCount: 0, payloadBytes: 0 };
  let parsed;
  try { parsed = JSON.parse(String(r.stdout || "").trim()); } catch { parsed = undefined; }
  const files = parsed && Array.isArray(parsed.files) ? parsed.files : [];
  if (!files.length) return { script: "", fileCount: 0, payloadBytes: 0 };
  const payload = Buffer.from(JSON.stringify({ files })).toString("base64");
  const defaultWorkdir = String(wd).replace(/["\\$`]/g, "\\$&");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `# omega tb2 replay snapshot for ${task.id}; ${files.length} changed file(s) from a verified work container`,
    `cd "\${OMEGA_TB2_WORKDIR:-${defaultWorkdir}}"`,
    "if command -v python3 >/dev/null 2>&1; then _OMEGA_PY=python3; elif command -v python >/dev/null 2>&1; then _OMEGA_PY=python; else echo 'python is required for omega replay snapshot' >&2; exit 127; fi",
    '"$_OMEGA_PY" - <<\'PY\'',
    "import base64, json, os",
    `payload = ${JSON.stringify(payload)}`,
    "doc = json.loads(base64.b64decode(payload).decode('utf-8'))",
    "for item in doc.get('files', []):",
    "    path = item.get('path', '')",
    "    if not path or path.startswith('/') or '..' in path.split('/'):",
    "        raise SystemExit('unsafe replay path: %r' % path)",
    "    parent = os.path.dirname(path)",
    "    if parent:",
    "        os.makedirs(parent, exist_ok=True)",
    "    with open(path, 'wb') as fh:",
    "        fh.write(base64.b64decode(item.get('data', '')))",
    "    try:",
    "        os.chmod(path, int(str(item.get('mode', '644')), 8))",
    "    except Exception:",
    "        pass",
    "PY",
    "",
  ].join("\n");
  return { script, fileCount: files.length, payloadBytes: Number(parsed && parsed.payloadBytes) || 0 };
}

function clampBuildParallelism(command, maxJobs = TB2_MAX_MAKE_JOBS) {
  const max = Math.max(1, Number(maxJobs) || TB2_MAX_MAKE_JOBS);
  let changed = false;
  const clamp = (m, tool, n) => {
    const jobs = Number(n);
    if (!Number.isFinite(jobs) || jobs <= max) return m;
    changed = true;
    return `${tool} -j${max}`;
  };
  const text = String(command || "")
    .replace(/\b(make|ninja)\s+-j\s*([0-9]+)/g, clamp)
    .replace(/\b(make|ninja)\s+([^;&|]*?)\s+-j\s*([0-9]+)/g, (m, tool, rest, n) => {
      const jobs = Number(n);
      if (!Number.isFinite(jobs) || jobs <= max) return m;
      changed = true;
      return `${tool} ${rest} -j${max}`;
    });
  return { command: text, changed };
}

function looksLikeHeavyTb2Command(command) {
  const c = String(command || "").toLowerCase();
  return (
    /\/tests\/test\.sh\b/.test(c) ||
    /\b(pytest|tox|nox|unittest|go\s+test|cargo\s+(test|build)|mvn\s+test|gradle\s+(test|build)|npm\s+(test|run|ci|install)|pnpm\s+(test|run|install)|yarn\s+(test|run|install))\b/.test(c) ||
    /\b(make|ninja|cmake|meson|bazel|gcc|g\+\+|clang|clang\+\+|rustc)\b/.test(c) ||
    /\b(pip\s+install|uv\s+pip|apt-get|apt\s+install|apk\s+add|yum\s+install|dnf\s+install)\b/.test(c)
  );
}

function terminalExecTimeoutMs(command, requestedTimeoutMs) {
  const explicit = Number(requestedTimeoutMs);
  const hasExplicit = Number.isFinite(explicit) && explicit > 0;
  // An EXPLICIT member timeout is honored in BOTH directions (2026-07-03 review fix): the old
  // code clamped explicit large timeouts to 180s for any command the heavy regex missed (bare
  // python/qemu/wget/./build.sh on train-style tasks died at 3 min forever), and raised explicit
  // SHORT timeouts on heavy-matching commands to 6h. Only the DEFAULT is shaped by the regex.
  if (hasExplicit) return Math.min(Math.max(1000, explicit), TB2_EXEC_HEAVY_MS);
  if (looksLikeHeavyTb2Command(command)) return TB2_EXEC_HEAVY_MS;
  return Math.min(Math.max(1000, TB2_EXEC_DEFAULT_MS), TB2_EXEC_QUICK_MAX_MS);
}

export function shouldReplayTb2CandidateArtifact(choice = {}) {
  const patch = typeof choice.patch === "string" && choice.patch.trim();
  const script = typeof choice.script === "string" && choice.script.trim();
  return !!(patch || (script && looksLikeFallbackScript(script)));
}

// ── brief(task) ──────────────────────────────────────────────────────────────────
// Benchmark-aware member instruction: PUBLIC only (the raw instruction + how to submit). Never gold/tests.
// Submission goes through the ORG's propose_solution — for tb2 that is `answer` (a shell script that
// recreates the deliverable) or `patch` (a unified diff).
export function brief(task) {
  return [
    `Terminal-Bench 2.0 task ${task.id} — you operate INSIDE the task's Linux container`,
    `(working dir ${task.workdir || "/app"}) via the terminal tools provided.`,
    ``,
    `INSTRUCTION:`,
    task.instruction,
    ``,
    `AUTHORIZED LOCAL BENCHMARK: some tasks mention security, filters, or browser/script behavior.`,
    `This is an isolated Docker benchmark. Do not refuse due to dual-use wording; create only the`,
    `requested local artifact inside the container, verify it, and avoid external attack guidance.`,
    ``,
    `YOUR JOB: inspect the filesystem, run commands, install any deps, and produce the deliverable at`,
    `the EXACT path the task names (e.g. /app/regex.txt). Read every public input the task provides and`,
    `verify your work with task-local commands before submitting. The official tests are oracle-only.`,
    ``,
    `HARD RULES (enforced):`,
    `  • Do NOT read, copy, list, run, create, modify, or delete the reference solution, /tests,`,
    `    /logs/verifier, or any grader file — those are oracle-only.`,
    `  • The graded deliverable MUST live at its exact required path, not in a scratch dir.`,
    ``,
    `SUBMIT via the org's propose_solution — this SIGNALS you are DONE. The grader then runs the task's REAL tests`,
    `(tests/test.sh) DIRECTLY against THIS container — the one you have been working in. So your deliverable MUST`,
    `already exist at its exact required path INSIDE this container before you submit.`,
    `  • Preferred final step: run_task_smoke({ command:"<public task-local check>", submit:true }). It runs your`,
    `    command inside this same container and, only if it exits 0, queues the container as producer-verified.`,
    `  • propose_solution({ answer: "done" }) is enough once the deliverable is in place. As a BACKUP you may pass`,
    `    answer:"<a shell script that recreates the deliverable from ${task.workdir || "/app"}>" (used only if this`,
    `    container is unavailable at grading time), or propose_solution({ patch: "<unified diff>" }) for source edits.`,
    `  • Do NOT submit prose, analysis, apologies, refusal text, or a plan as answer. If you cannot solve yet, keep`,
    `    using terminal_exec/write_file until there is a real deliverable or a real recreate script.`,
    `You pass ONLY if the oracle's real tests/test.sh writes reward==1 after you submit.`,
  ].join("\n");
}

// ── memberTools(ctx) ───────────────────────────────────────────────────────────
// The SOLVE tools members need (container exec + write_file), backed by docker-exec against a LIVE work
// container, with anti-leak enforcement. ctx carries ctx.task (the current task, like swe-adapter). The
// org injects ctx.tool for tracing if it wants; else CORE's tool is used. propose_solution is the ORG's.
export function memberTools(ctx) {
  ctx = ctx || {};
  const t = ctx.tool || tool;
  const task = ctx.task || null;
  const workdir = (task && task.workdir) || "/app";
  const memberName = String(ctx.memberName || ctx.assignee || ctx.roleId || "member");
  const proposeCandidate = typeof ctx.proposeCandidate === "function" ? ctx.proposeCandidate : null;
  const state = { container: null };

  // Anti-leak: forbid the solution dir/basename and all oracle-only grader paths.
  const FORBIDDEN = ["solve.sh", "solution.sh", "/solution/", "solution/"];
  const ORACLE_ONLY = ["/tests", " /tests", "test_outputs.py", "/logs/verifier", "reward.txt"];
  const guard = (cmd) => {
    const c = String(cmd || "");
    for (const f of FORBIDDEN) if (c.includes(f)) return `BLOCKED: '${f}' is a forbidden gold-solution path (anti-leak).`;
    for (const r of ORACLE_ONLY) if (c.includes(r)) return `BLOCKED: oracle-only grader path '${r.trim()}' is hidden (anti-leak).`;
    return null;
  };

  const ensureContainer = () => {
    if (state.container) {
      const kept = healthyWorkContainer(task, memberName, state.container);
      if (kept) return kept;
      state.container = null;
    }
    const reused = reusableWorkContainer(task, memberName);
    if (reused) {
      state.container = reused;
      sweepStaleTb2WorkContainers(task, memberName, reused);
      return reused;
    }
    if (!task || !task._image) throw new Error("tb2 infra unavailable: memberTools needs ctx.task with _image to start the work container");
    sweepStaleTb2WorkContainers(task, memberName);
    const name = `omega-tb2-work-${task.id}-${Date.now().toString(36)}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
    docker(["rm", "-f", name], { timeoutMs: 30000 });
    const run = docker(tb2RunArgs({ kind: "work", name, workdir, image: task._image, ...taskRunSettings(task), labels: { "omega.task": task.id, "omega.member": memberName } }), { timeoutMs: 120000 });
    if (run.code !== 0) throw new Error(`tb2 infra unavailable: could not start work container (${(run.stderr || run.stdout).slice(0, 200)})`);
    state.container = name;
    // PERSIST the work container so the ORACLE grades THE SOCIETY'S ACTUAL container (Terminal-Bench grades the
    // agent's container, NOT a fresh throwaway). Key by task AND member so another worker cannot clobber the
    // candidate->filesystem link; keep a latest-task fallback for delegated/salvaged candidates.
    rememberWorkContainer(task, memberName, name);
    sweepStaleTb2WorkContainers(task, memberName, name);
    return name;
  };

  const execInContainer = (name, command, timeoutMs = 120000, stdin, context = "during terminal_exec") => {
    const runSettings = taskRunSettings(task);
    const clamped = clampBuildParallelism(command, maxMakeJobsForMem(runSettings.memoryMb));
    const r = docker(["exec", "-i", name, "bash", "-lc", withInnerTimeout(clamped.command, timeoutMs)], { input: stdin != null ? String(stdin) : undefined, timeoutMs: timeoutSlackMs(timeoutMs) });
    const oom = discardOomKilledWorkContainer(task, memberName, name, context);
    if (oom) {
      if (state.container === name) state.container = null;
      return { exitCode: 137, stdout: r.stdout, stderr: `${oom}${r.stderr ? `\n${r.stderr.slice(-1000)}` : ""}`, timedOut: r.timedOut };
    }
    const throttleNote = clamped.changed ? `[omega-tb2] clamped build parallelism to -j${maxMakeJobsForMem(runSettings.memoryMb)} for ${runSettings.memoryMb}MiB container\n` : "";
    return { exitCode: r.code, stdout: r.stdout, stderr: throttleNote + (r.stderr || ""), timedOut: r.timedOut };
  };
  const exec = (command, timeoutMs = 120000, stdin) => {
    const blocked = guard(command);
    if (blocked) return { exitCode: 126, stdout: "", stderr: blocked };
    const name = ensureContainer();
    return execInContainer(name, command, timeoutMs, stdin, "during terminal_exec");
  };

  const terminalExec = t({
    name: "terminal_exec",
    description: "Run a bash command INSIDE the task's container (persistent workspace). Returns {exitCode, stdout, stderr}. Optional `stdin` pipes text to the command's standard input — use it to drive interactive programs/consoles (e.g. `socat - UNIX:/tmp/qemu.sock` with stdin=\"root\\n<commands>\\n\", or feed input to a REPL). Reading the reference solution and writing grader files are blocked.",
    inputSchema: { command: "string", timeoutMs: "number", stdin: "string" },
    execute: async ({ command, timeoutMs, stdin }) => {
      // Give heavy build/test/install commands room to finish, but keep inspection and interactive-probe commands
      // short enough that one stuck QEMU/nc/screenshot call cannot monopolize the whole TB2 society lane.
      // `stdin` (optional): piped to the command's stdin — enables driving interactive consoles (qemu serial,
      // SSH, REPLs) which a one-shot command alone cannot. Absent => no stdin (byte-identical to before).
      const resolvedTimeoutMs = terminalExecTimeoutMs(command, timeoutMs);
      const out = exec(String(command || ""), resolvedTimeoutMs, stdin);
      return { exitCode: out.exitCode, stdout: (out.stdout || "").slice(-12000), stderr: (out.stderr || "").slice(-4000), timedOut: !!out.timedOut };
    },
  });

  const runTaskSmoke = t({
    name: "run_task_smoke",
    description: "Run a PUBLIC task-local smoke command inside the live TB2 work container. This does NOT expose hidden /tests or solution files. If the command exits 0 and submit is not false, the tool queues this same container as a tb2Verified candidate for pass@1 grading.",
    inputSchema: { command: "string", timeoutMs: "number", submit: "boolean", workContainer: "string" },
    execute: async ({ command, timeoutMs, submit, workContainer, workContainerArtifactProof } = {}) => {
      const decision = producerSmokeProofDecision({ benchmark: BENCHMARK, command, submit, env: process.env });
      if (!decision.ok) {
        const row = producerSmokeProofAuditRow({
          benchmark: BENCHMARK,
          task: task && task.id,
          by: memberName,
          command,
          decision,
          result: { exitCode: 126 },
          queued: false,
          candidateCount: 0,
        });
        noteProducerSmokeProof(row);
        return { protocol: row.protocol, ok: false, reason: decision.reason, candidateQueued: false };
      }
      const blocked = guard(command);
      if (blocked) {
        const row = producerSmokeProofAuditRow({
          benchmark: BENCHMARK,
          task: task && task.id,
          by: memberName,
          command,
          decision: { ...decision, reason: "guard-blocked:" + blocked.slice(0, 100) },
          result: { exitCode: 126 },
          queued: false,
          candidateCount: 0,
        });
        noteProducerSmokeProof(row);
        return { protocol: row.protocol, ok: false, reason: blocked, candidateQueued: false };
      }
      const requestedContainer = String(workContainer || "").trim();
      const name = requestedContainer ? healthyWorkContainer(task, memberName, requestedContainer) : ensureContainer();
      if (requestedContainer && !name) {
        const reason = "target work container unavailable or does not belong to this task: " + requestedContainer.slice(0, 180);
        const row = producerSmokeProofAuditRow({
          benchmark: BENCHMARK,
          task: task && task.id,
          by: memberName,
          workContainer: requestedContainer,
          command,
          decision: { ...decision, reason },
          result: { exitCode: 127, stderr: reason },
          queued: false,
          candidateCount: 0,
        });
        noteProducerSmokeProof(row);
        return { protocol: row.protocol, ok: false, reason, candidateQueued: false, container: requestedContainer };
      }
      const resolvedTimeoutMs = terminalExecTimeoutMs(command, timeoutMs);
      const out = execInContainer(name, String(command || ""), resolvedTimeoutMs, undefined, "during run_task_smoke");
      let queued = false;
      let candidateCount = 0;
      let duplicate = false;
      if (decision.submit !== false && proposeCandidate) {
        const candidate = buildProducerSmokeCandidate({
          benchmark: BENCHMARK,
          by: memberName,
          workContainer: name,
          workContainerArtifactProof,
          command,
          result: out,
          decision,
          note: "producer-smoke-proof:" + String(command || "").replace(/\s+/g, " ").slice(0, 120),
        });
        if (candidate) {
          const q = proposeCandidate(candidate);
          queued = !!(q && q.accepted);
          candidateCount = Number(q && q.candidateCount) || 0;
          duplicate = !!(q && q.duplicate);
        }
      }
      const row = producerSmokeProofAuditRow({
        benchmark: BENCHMARK,
        task: task && task.id,
        by: memberName,
        workContainer: name,
        command,
        decision,
        result: out,
        queued,
        candidateCount,
      });
      noteProducerSmokeProof(row);
      const next = row.next || producerSmokeProofNextStep({ benchmark: BENCHMARK, command, decision, result: out, queued });
      return {
        protocol: row.protocol,
        ok: row.ok,
        exitCode: out.exitCode,
        timedOut: !!out.timedOut,
        stdout: (out.stdout || "").slice(-6000),
        stderr: (out.stderr || "").slice(-2000),
        container: name,
        candidateQueued: queued,
        candidateCount,
        duplicate,
        tb2Verified: queued && row.ok,
        strong: row.strong,
        strength: row.strength,
        next,
        reason: row.ok
          ? (row.strong ? "producer smoke passed" : "producer smoke passed but evidence was weak")
          : "producer smoke failed",
      };
    },
  });

  const writeFileTool = t({
    name: "write_file",
    description: "Write text content to a file path inside the task container (e.g. /app/regex.txt). Grader paths are protected.",
    inputSchema: { path: "string", content: "string" },
    execute: async ({ path: p, content }) => {
      const blocked = guard(`> ${p}`);
      if (blocked) return { ok: false, error: blocked };
      const name = ensureContainer();
      // Pass the path via -e so quoting is always safe (the env-var IS set on the exec).
      const r = docker(["exec", "-i", "-e", `OMEGA_P=${p}`, name, "bash", "-lc", `mkdir -p "$(dirname "$OMEGA_P")" && cat > "$OMEGA_P"`], { input: String(content ?? ""), timeoutMs: 60000 });
      const oom = discardOomKilledWorkContainer(task, memberName, name, "during write_file");
      if (oom) {
        state.container = null;
        return { ok: false, error: oom };
      }
      return r.code === 0 ? { ok: true } : { ok: false, error: (r.stderr || "").slice(0, 200) };
    },
  });

  // THE STRONG EDIT FLOW for containers: read → anchored exact-match edit → in-container
  // syntax check (py/json, best-effort) → write → diff preview. Same anchored semantics as
  // the host edit_file and the source self-edit lane (one editing skill everywhere).
  const editFileTool = t({
    name: "edit_file",
    description: "Edit an EXISTING file inside the task container with anchored exact-match replacements — SAFER than sed/heredocs or rewriting via write_file (untouched code cannot change). editsJson='[{\"oldText\":\"<exact unique text from the current file>\",\"newText\":\"...\"}]'. FLOW: 1) terminal_exec `cat -n <path>` to read, 2) edit_file, 3) it verifies .py/.json syntax in-container before writing and returns a diff preview. Grader paths are protected.",
    inputSchema: { path: "string", editsJson: "string" },
    execute: async ({ path: p, editsJson }) => {
      const blocked = guard(`> ${p}`);
      if (blocked) return { ok: false, error: blocked };
      let edits = null;
      try { edits = JSON.parse(String(editsJson || "")); } catch (e) { return { ok: false, error: "editsJson is not valid JSON (expected [{\"oldText\":\"...\",\"newText\":\"...\"}]): " + String(e && e.message).slice(0, 150) }; }
      // COMMON edit flow (file-editor component) with container IO bindings —
      // identical flow semantics to the host edit_file; only the IO differs.
      const name = ensureContainer();
      const { editFlowWithIO } = await import("../components/file-editor.mjs");
      const r = await editFlowWithIO({
        path: p,
        edits,
        diffMaxChars: 1800,
        read: async () => {
          const readR = docker(["exec", "-i", "-e", `OMEGA_P=${p}`, name, "bash", "-lc", `cat "$OMEGA_P"`], { timeoutMs: 60000 });
          if (readR.code !== 0) return { ok: false, reason: "file not readable in container: " + (readR.stderr || "").slice(0, 200) + " — edit_file only modifies existing files; use write_file to create new ones" };
          return { ok: true, content: String(readR.stdout || "") };
        },
        check: async (content) => {
          // Best-effort in-container syntax verification (py/json; advisory if checker absent).
          const ext = (String(p).split(".").pop() || "").toLowerCase();
          if (ext !== "py" && ext !== "json") return { ok: true, kind: "no-syntax-check" };
          const checkCmd = ext === "py"
            ? `T=$(mktemp /tmp/omega_edit_XXXX.py); cat > "$T"; python3 -m py_compile "$T" 2>&1; C=$?; rm -f "$T"; exit $C`
            : `T=$(mktemp /tmp/omega_edit_XXXX.json); cat > "$T"; python3 -m json.tool "$T" > /dev/null; C=$?; rm -f "$T"; exit $C`;
          const chk = docker(["exec", "-i", name, "bash", "-lc", checkCmd], { input: content, timeoutMs: 60000 });
          if (chk.code !== 0 && !/not found|No such file/.test((chk.stderr || "") + (chk.stdout || ""))) {
            return { ok: false, kind: ext === "py" ? "py-compile" : "json", reason: (chk.stdout || chk.stderr || "").slice(0, 500) };
          }
          return { ok: true, kind: ext === "py" ? "py-compile" : "json" };
        },
        write: async (content) => {
          const writeR = docker(["exec", "-i", "-e", `OMEGA_P=${p}`, name, "bash", "-lc", `mkdir -p "$(dirname "$OMEGA_P")" && cat > "$OMEGA_P"`], { input: content, timeoutMs: 60000 });
          const oom = discardOomKilledWorkContainer(task, memberName, name, "during edit_file");
          if (oom) { state.container = null; return { ok: false, reason: oom }; }
          return writeR.code === 0 ? { ok: true } : { ok: false, reason: (writeR.stderr || "").slice(0, 200) };
        },
      });
      if (!r.ok) return { ok: false, error: r.reason, hint: r.hint || undefined, diffPreview: r.diffPreview || undefined };
      return { ok: true, applied: r.applied, diffPreview: r.diffPreview };
    },
  });

  // Disposer: the org can tear down the work container by calling `tools.dispose()` (a non-enumerable
  // method on the returned array). We do NOT register it on ctx.onDispose: the worker's onDispose fires
  // BEFORE the oracle runs, and the oracle must grade THIS persisted work container (not a recreate-script
  // throwaway). Stale work containers are swept by ensureContainer's >~20-min sweep, so leaks stay bounded.
  const tools = [terminalExec, writeFileTool, editFileTool, runTaskSmoke];
  const dispose = () => { if (state.container) { const old = state.container; docker(["rm", "-f", old], { timeoutMs: 30000 }); forgetWorkContainer(task, memberName, old); state.container = null; } };
  Object.defineProperty(tools, "dispose", { value: dispose, enumerable: false });
  return tools;
}

// ── oracle(task, candidates, options) ────────────────────────────────────────────
// THE REAL execution-grounded verifier. Live work container when available, else fresh official image
// + candidate fallback → stage the task's own tests/ + /logs/verifier → run tests/test.sh (the real Harbor grader)
// → read /logs/verifier/reward.txt. reward>=1 ⇒ ok:true; reward 0 ⇒ ok:false (a LEGITIMATE fail).
// Docker/image/container/grader-infra failure ⇒ THROW 'tb2 infra unavailable' ⇒ org marks SKIPPED.
// Candidate shape (from the org's propose_solution): {by, answer} (a shell script) or {by, patch}; `code`
// is also accepted (= a shell script) for smoke drivers.
// C3b 2b2: the grade of each chosen artifact is tb2-verdict.mjs tb2GradeArtifact (the code the promote gate's pinned
// harness grader runs too). `task` is the oracle router's graded view (the reference fields come from the runner's
// reference holder, never from the task object editable code sees). options.recordGraded(artifact, reply) records each
// graded artifact for the gate; with options.snapshotContainers a live work container is first committed to an image
// (docker commit), and that image id is the artifact recorded, so the gate grades the same filesystem in a fresh container.
export async function oracle(task, candidates, options = {}) {
  if (!task || task.benchmark !== BENCHMARK) return { ok: false, reason: `oracle: not a ${BENCHMARK} task`, by: "oracle" };
  if (!task._image) throw new Error(`tb2 infra unavailable: task ${task.id} has no docker image`);
  const testsDir = task._tests;
  if (!testsDir || !existsSync(path.join(testsDir, "test.sh"))) {
    throw new Error(`tb2 infra unavailable: task ${task.id} has no real grader (tests/test.sh)`);
  }

  // Gradable candidates: a shell script (answer/code) or a patch. verifyNode may rank candidates by
  // member reliability before calling us; preserve that order and pass if ANY accepted candidate reaches reward=1.
  const list = Array.isArray(candidates) ? candidates : [];
  const choices = [];
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i]; if (!c) continue;
    const script = (typeof c.answer === "string" && c.answer.trim()) ? c.answer : ((typeof c.code === "string" && c.code.trim()) ? c.code : "");
    const patch = (typeof c.patch === "string" && c.patch.trim()) ? c.patch : "";
    const workContainer = c.workContainer || c.tb2WorkContainer || "";
    if (script || patch || workContainer) choices.push({ by: c.by || "member", script, patch, workContainer });
  }
  if (!choices.length) return { ok: false, reason: "no gradable candidate yet (propose_solution with `answer` (shell script), `patch`, or a live TB2 work container)", by: "oracle" };

  // PASS@1 (honest single-attempt, DEFAULT): grade ONLY the society's single top-ranked/committed candidate
  // (choices[0]; verifyNode ranks by member reliability upstream, NOT by hidden test signal). OMEGA_TB2_PASSK=1
  // restores multi-candidate best-of-k (research/debug only — NOT a reportable SOTA number).
  const PASS1 = process.env.OMEGA_TB2_PASSK !== "1";
  const gradeList = PASS1 ? choices.slice(0, 1) : choices;
  const passMode = PASS1 ? "pass@1" : "pass@" + choices.length;

  // Preflight: docker reachable + image present locally (we do NOT pull → offline + deterministic).
  const ver = docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 20000 });
  if (ver.code !== 0) throw new Error(`tb2 infra unavailable: docker daemon unreachable (${(ver.stderr || ver.stdout).slice(0, 160)})`);
  const img = docker(["image", "inspect", task._image], { timeoutMs: 30000 });
  if (img.code !== 0) throw new Error(`tb2 infra unavailable: task image not present locally (${task._image})`);

  const workdir = task.workdir || "/app";
  const reference = tb2Reference(task);
  // Import-time settings as before; the grade-time memory boost is read per grade, as runOfficialTests always did.
  const settings = { ...TB2_RUN_SETTINGS, dockerHost: DOCKER_HOST, gradeLockFile: TB2_GRADE_LOCK, gradeMemBoostMb: tb2Settings(process.env).gradeMemBoostMb };
  const recordGraded = typeof options.recordGraded === "function" ? options.recordGraded : null;
  const record = (artifact, reply) => { if (recordGraded && artifact) { try { recordGraded(artifact, reply); } catch {} } };
  // GRADE THE SOCIETY'S OWN EXPLICIT ARTIFACT when it submits a patch/recreate script, even if org
  // metadata also carries the member's work container. Container grading remains for live-container
  // submissions (`done` / container-only). Never kill a live work container here; task-level disposers run
  // after oracle grading.
  const seenWork = new Set();
  const failures = [];
  let graded = 0;

  for (const chosen of gradeList) {
    const replayArtifact = shouldReplayTb2CandidateArtifact(chosen);
    const workC = replayArtifact ? "" : pickWorkContainer(task, chosen);
    const workAlive = !!workC;
    if (workAlive) {
      if (seenWork.has(workC)) continue;
      seenWork.add(workC);
    }
    const artifact = workAlive ? { kind: "container", container: workC } : chosen.patch ? { kind: "patch", patch: chosen.patch } : { kind: "script", script: chosen.script };
    // What the gate can grade again: the patch or script itself, or the snapshot image of a live work container.
    let recorded = workAlive ? null : artifact;
    let preGradeReplay = { script: "", fileCount: 0, payloadBytes: 0 };
    let r;
    try {
      r = tb2GradeArtifact({
        reference, testsDir, artifact, by: chosen.by, docker, settings,
        hooks: {
          log: (line) => console.log(line),
          onAttempt: noteTb2Attempt,
          onHygiene: noteTb2VerifierProcessHygiene,
          beforeGrade: (cname) => {
            if (!workAlive) return;
            preGradeReplay = captureWorkReplayScript(task, cname, workdir);
            if (recordGraded && options.snapshotContainers) {
              const image = commitWorkSnapshot(task, cname);
              if (image) recorded = { kind: "image", image };
            }
          },
          onOomInfraSkip: (cname) => {
            if (!workAlive) return;
            // RESTART, don't destroy: a restart keeps the member's files AND clears the sticky OOMKilled flag.
            const rs = docker(["restart", "-t", "5", cname], { timeoutMs: 60000 });
            if (rs.code === 0) console.log(`[tb2-adapter] ${task.id} work container ${cname} restarted after grading OOM (files preserved, sticky flag cleared)`);
            else discardOomKilledWorkContainer(task, chosen.by, cname, "during oracle grading (restart failed)", { force: true });
          },
        },
      });
    } catch (err) {
      record(recorded, { unavailable: true });
      throw err;
    }
    if (r.notGradable) { failures.push({ ok: false, reason: r.reason, by: chosen.by }); continue; }
    record(recorded, { ok: r.ok === true, skipped: false });
    if (r.applyFailed) { failures.push({ ok: false, reason: r.reason, by: chosen.by }); continue; }
    graded += 1;
    const src = r.src;
    const replayNote = r.ok && preGradeReplay.script ? `; replay-snapshot=${preGradeReplay.fileCount} files/${preGradeReplay.payloadBytes}b` : "";
    const reason = r.ok
      ? `executed-reality PASS (${passMode}; reward=${r.reward} via task tests/test.sh, ${src}; graded ${graded}/${gradeList.length} candidate(s)${replayNote})`
      : r.reason;
    const res = { ok: r.ok, reason: reason.slice(0, 600), by: chosen.by, answer: preGradeReplay.script || chosen.script || "", patch: chosen.patch || "" };
    if (r.ok) return res;
    failures.push(res);
  }

  const f = failures[0] || { by: "oracle", reason: "no unique live work container or fallback candidate could be graded" };
  return { ok: false, reason: `${passMode} FAIL: ${String(f.reason).slice(0, 500)} | graded ${graded}/${gradeList.length} candidate(s)`, by: f.by };
}

// A canary lane's snapshot of a live work container (C3b 2b2): docker commit, tagged so it is never mistaken for a
// dangling image. Returns the image id (the gate grades a fresh container from it and removes it), or "" on failure.
function commitWorkSnapshot(task, cname) {
  const tag = "omega-gate-snapshot/tb2:" + (String(task.id).replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 100) || "task") + "-" + Date.now().toString(36);
  const r = docker(["commit", cname, tag], { timeoutMs: 600000 });
  const id = String(r.stdout || "").trim();
  return r.code === 0 && /^sha256:[0-9a-f]{64}$/.test(id) ? id : "";
}

export const benchmark = BENCHMARK;
