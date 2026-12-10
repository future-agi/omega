// swe-verdict - the SWE-bench Pro grade of ONE patch (C3b 2b2).
//
// Moved out of swe-adapter.mjs (_oracleGraded) so that two processes grade a patch with the same code: the runner's
// oracle (swe-adapter.mjs) for its in-run verdicts, and the promote gate's pinned harness grader (harness-grading.mjs),
// whose verdicts are the ones a canary counts. It reproduces the official ScaleAI eval_with_docker flow through the
// vendored driver (swe-pro-driver.mjs): resolved iff every fail_to_pass + pass_to_pass test PASSES. A graded run is a
// verdict; any infra failure is THROWN (the caller marks the task skipped, never a false 0). Up to three attempts, each
// infra failure boosting the container memory by 8g. Imports only Node built-ins and the driver source.
//
// The reference (the hidden test ids, the test files to run, the setup command) comes from the caller: the runner's
// task-reference holder or the gate's own reference loader. Reasons carry counts only: no test id, no driver
// output.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DRIVER_FILE_NAME, DRIVER_SRC } from "./swe-pro-driver.mjs";

export const SWE_VERDICT_PROTOCOL = "omega-swe-verdict/v1";
const DEFAULT_PLATFORM = "linux/amd64";

export function dockerSafeName(s) {
  const clean = String(s || "omega-swe-pro")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "omega-swe-pro";
  return clean.length <= 120 ? clean : (clean.slice(0, 90) + "-" + clean.slice(-29)).slice(0, 120);
}

export function boostMemory(currentLimit) {
  const m = parseInt(currentLimit, 10);
  if (isNaN(m)) return "16g";
  return (m + 8) + "g";
}

/** The container memory for a task: SWE_PRO_CONTAINER_MEMORY, else 12g for openlibrary, else 8g. */
export function sweContainerMemory(taskId, env = process.env) {
  if (env.SWE_PRO_CONTAINER_MEMORY) return env.SWE_PRO_CONTAINER_MEMORY;
  return String(taskId || "").toLowerCase().includes("openlibrary") ? "12g" : "8g";
}

/** The eval timeouts the runner has always used: 30 min (SWE_PRO_EVAL_TIMEOUT_MS), the driver 10 min more. */
export function sweEvalTimeouts(env = process.env) {
  const n = Number(env.SWE_PRO_EVAL_TIMEOUT_MS);
  const evalTimeoutMs = Number.isFinite(n) && n > 0 ? Math.max(60_000, n) : 30 * 60 * 1000;
  const driverTimeoutMs = Math.max(evalTimeoutMs + 60_000, Number(env.SWE_PRO_DRIVER_TIMEOUT_MS || (evalTimeoutMs + 600_000)));
  return { evalTimeoutMs, driverTimeoutMs };
}

let amd64Ensured = false;
// P31: the eval images are amd64; an arm64 colima VM needs qemu-x86_64 registered in binfmt. Idempotent and fail-soft
// (never a false pass). Skip with SWE_SKIP_BINFMT=1.
export function ensureAmd64Emulation({ env = process.env, platform = DEFAULT_PLATFORM, dockerHost = "", log = console.log } = {}) {
  if (amd64Ensured || env.SWE_SKIP_BINFMT === "1" || !/amd64|x86/.test(platform)) { amd64Ensured = true; return; }
  try {
    const dockerEnv = { ...env, ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}) };
    let enabled = false;
    try {
      const probe = () => execFileSync("docker", ["run", "--rm", "--privileged", "tonistiigi/binfmt"], { env: dockerEnv, timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] }).toString();
      enabled = /enabled/.test(probe()) && /qemu-x86_64/.test(probe());
    } catch {}
    if (!enabled) {
      execFileSync("docker", ["run", "--rm", "--privileged", "tonistiigi/binfmt", "--install", "amd64"], { env: dockerEnv, timeout: 120_000, stdio: "ignore" });
      log("[swe-verdict] P31: registered amd64 (qemu-x86_64) emulation in the docker VM for the eval images.");
    }
  } catch (e) { log("[swe-verdict] P31 binfmt ensure failed (eval may infra-fail): " + String(e && e.message).slice(0, 120)); }
  amd64Ensured = true;
}

function rememberLimit(limitFile, taskId, memoryLimit) {
  if (!limitFile) return;
  try {
    const limits = existsSync(limitFile) ? JSON.parse(readFileSync(limitFile, "utf8")) : {};
    limits[taskId] = memoryLimit;
    mkdirSync(path.dirname(limitFile), { recursive: true });
    writeFileSync(limitFile, JSON.stringify(limits, null, 2));
  } catch {}
}

/**
 * Grade one patch. reference: { id, repo, base, image, setup, tests, f2p, p2p }. settings: { python, proRepo, evalDir,
 * dockerhubUser, platform, cpus, memory, limitFile (null: no memory memory across runs), imageId, requirePull,
 * dockerHost, env, log, ensureEmulation }. Returns { ok, reason, officialAligned, officialMetric, missingCount? } for a
 * graded run; throws an Error for infra (no python repo, driver crash, no verdict, an infra verdict, three attempts).
 */
export function sweGradePatch({ reference, patch, settings = {} } = {}) {
  const env = settings.env || process.env;
  const log = typeof settings.log === "function" ? settings.log : console.log;
  const ref = reference || {};
  const proRepo = settings.proRepo;
  if (!proRepo || !existsSync(proRepo)) {
    throw new Error("SWE-bench Pro eval repo missing at " + proRepo + " (clone scaleapi/SWE-bench_Pro-os — INFRA, not a real 0)");
  }
  if (!settings.python) throw new Error("SWE-bench Pro eval: no swebench-venv python (INFRA, not a real 0)");
  const platform = settings.platform || DEFAULT_PLATFORM;
  if (settings.ensureEmulation !== false) ensureAmd64Emulation({ env, platform, dockerHost: settings.dockerHost, log });
  const evalDir = settings.evalDir;
  mkdirSync(evalDir, { recursive: true });
  const driver = path.join(evalDir, DRIVER_FILE_NAME);
  // Always (re)write, so a driver change never leaves a stale .py on disk running old logic.
  writeFileSync(driver, DRIVER_SRC);
  const { evalTimeoutMs, driverTimeoutMs } = sweEvalTimeouts(env);
  let memoryLimit = settings.memory || sweContainerMemory(ref.id, env);
  const limitFile = settings.limitFile || null;
  try {
    if (limitFile && existsSync(limitFile)) {
      const limits = JSON.parse(readFileSync(limitFile, "utf8"));
      if (limits && limits[ref.id]) memoryLimit = limits[ref.id];
    }
  } catch {}
  const maxAttempts = 3;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const runId = "omega-swe-pro-" + String(ref.id).replace(/[^A-Za-z0-9]/g, "_") + "-" + Date.now() + "-at" + attempt;
    const containerName = dockerSafeName(runId);
    const workRoot = evalDir + "/" + runId;
    mkdirSync(workRoot, { recursive: true });
    // Everything goes to the driver in a request file, so a patch or dockerfile is never shell-quoted.
    const reqFile = workRoot + "/request.json";
    writeFileSync(reqFile, JSON.stringify({
      instance_id: ref.id,
      repo: ref.repo,
      base_commit: ref.base,
      image: ref.image, // dockerhub_tag → {user}/sweap-images:{image}
      dockerhub_user: settings.dockerhubUser || "jefzda",
      platform,
      setup: ref.setup, // before_repo_set_cmd (driver uses its LAST line, per official create_entryscript)
      tests: ref.tests, // selected_test_files_to_run (Python-repr list string)
      f2p: ref.f2p,
      p2p: ref.p2p,
      patch: String(patch),
      pro_repo: proRepo,
      work_dir: workRoot,
      eval_timeout_ms: evalTimeoutMs,
      container_name: containerName,
      container_memory: memoryLimit,
      container_cpus: settings.cpus || env.SWE_PRO_CONTAINER_CPUS || "2",
      container_labels: { "omega.kind": "swe-pro", "omega.pid": String(process.pid), "omega.task": String(ref.id), "omega.run": runId },
      ...(settings.imageId ? { image_id: settings.imageId } : {}),
      ...(settings.requirePull ? { require_pull: true } : {}),
    }));
    const driverEnv = { ...env, ...(settings.dockerHost ? { DOCKER_HOST: settings.dockerHost } : {}) };
    let raw;
    try {
      raw = execFileSync(settings.python, [driver, reqFile], { timeout: driverTimeoutMs, maxBuffer: 5e7, env: driverEnv }).toString();
    } catch (e) {
      // A nonzero exit is reserved for HARD infra crashes (python import failure etc.); the driver exits 0 with a JSON
      // verdict for graded AND known-infra outcomes.
      const tail = String((e.stdout || "") + "\n" + (e.stderr || e.message || ""));
      try { execFileSync("docker", ["rm", "-f", containerName], { timeout: 30_000, stdio: "ignore", env: driverEnv }); } catch {}
      try { rmSync(workRoot, { recursive: true, force: true }); } catch {}
      log(`[swe-verdict] eval driver crashed on attempt ${attempt}: ${tail.slice(-600)}`);
      lastError = new Error("SWE-bench Pro eval driver crashed (INFRA, not a real unresolved): driver output withheld (" + tail.length + " bytes)");
      memoryLimit = boostMemory(memoryLimit);
      rememberLimit(limitFile, ref.id, memoryLimit);
      continue;
    }
    // Parse the LAST JSON line the driver printed (it prints exactly one verdict line on stdout).
    let verdict = null;
    for (const line of raw.trim().split("\n").reverse()) {
      const s = line.trim();
      if (s.startsWith("{") && s.endsWith("}")) { try { verdict = JSON.parse(s); break; } catch {} }
    }
    try { rmSync(workRoot, { recursive: true, force: true }); } catch {}
    if (!verdict || typeof verdict.verdict !== "string") {
      lastError = new Error("SWE-bench Pro eval produced no parseable verdict (INFRA): driver output withheld (" + raw.length + " bytes)");
      log(`[swe-verdict] unparseable verdict on attempt ${attempt}`);
      memoryLimit = boostMemory(memoryLimit);
      rememberLimit(limitFile, ref.id, memoryLimit);
      continue;
    }
    if (verdict.verdict === "infra") {
      // docker down / image pull failed / scripts missing / container never wrote output.json → SKIPPED, never a false 0.
      log(`[swe-verdict] eval infra failure on attempt ${attempt}: ${verdict.reason}`);
      lastError = new Error("SWE-bench Pro eval INFRA failure for " + ref.id + " (driver reason withheld, " + String(verdict.reason || "").length + " bytes)");
      memoryLimit = boostMemory(memoryLimit);
      rememberLimit(limitFile, ref.id, memoryLimit);
      continue;
    }
    if (verdict.verdict === "graded") {
      if (verdict.ok === true) {
        return { ok: true, reason: "SWE-bench Pro oracle: all fail_to_pass + pass_to_pass tests PASS in the official docker harness (resolved)", officialAligned: true, officialMetric: "swe-bench-pro-resolved" };
      }
      return {
        ok: false,
        reason: "SWE-bench Pro oracle: patch ran but not all fail_to_pass/pass_to_pass tests pass (not resolved)"
          + (verdict.missing_count != null ? ` — ${verdict.missing_count} required test(s) not PASSED` : ""),
        officialAligned: true,
        officialMetric: "swe-bench-pro-resolved",
        missingCount: Number.isFinite(Number(verdict.missing_count)) ? Number(verdict.missing_count) : null,
      };
    }
    throw new Error("SWE-bench Pro eval returned unknown verdict (INFRA)");
  }
  throw lastError || new Error("SWE-bench Pro eval failed after " + maxAttempts + " attempts");
}
