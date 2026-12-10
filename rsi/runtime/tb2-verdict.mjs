// tb2-verdict - the Terminal-Bench 2.0 grade of ONE artifact (C3b 2b2).
//
// Moved out of tb2-adapter.mjs (oracle, runOfficialTests and their helpers) so that two processes grade an artifact with
// the same code: the runner's oracle (tb2-adapter.mjs) for its in-run verdicts, and the promote gate's pinned harness
// grader (harness-grading.mjs), whose verdicts are the ones a canary counts. The grade is the task's OWN tests/test.sh
// (the Harbor grader) run in the task's container: reward >= 1 is a pass, a parsed reward below 1 a fail, and anything
// that keeps the grader from producing a reward is THROWN as 'tb2 infra unavailable' (the caller marks the task
// skipped, never a fake pass and never a false fail).
//
// Artifacts: { kind: "script", script } and { kind: "patch", patch } are applied in a fresh container from the task
// image; { kind: "image", image } is a snapshot of a work container (docker commit, recorded in a canary lane) and runs
// as a fresh container; { kind: "container", container } is a live work container (the runner only).
// The test files are staged only after their bytes match the reference's sha256 list, so the content graded is the
// content the reference handle names. Reasons carry no verifier output: a fail names the reward, the
// exit code, the size of the withheld output and the pytest counts only.
// Imports Node built-ins and two hard-denied components only.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { postGradeOomDecision } from "../components/tb2-oom-policy.mjs";
import { parseTb2VerifierProcessHygieneOutput, tb2VerifierProcessHygieneAuditRow, tb2VerifierProcessHygienePlan, wrapTb2VerifierCommand } from "../components/tb2-verifier-process-hygiene.mjs";
import { treeFileDigests } from "./harness-tasks.mjs";

export const TB2_VERDICT_PROTOCOL = "omega-tb2-verdict/v1";

/** The settings the runner has always read from its environment (one place, so the gate reads the same). */
export function tb2Settings(env = process.env) {
  const dockerMemMb = Math.max(512, Number(env.OMEGA_TB2_DOCKER_MEM_MB || 4096));
  const stateRoot = env.OMEGA_RSI_STATE_ROOT || env.OMEGA_CTX || env.OMEGA_CONTEXT_ROOT || "";
  return {
    env,
    dockerHost: env.DOCKER_HOST || `unix://${path.join(homedir(), ".colima", "default", "docker.sock")}`,
    dockerMemMb,
    forceDockerMemMb: Math.max(0, Number(env.OMEGA_TB2_FORCE_DOCKER_MEM_MB || 0)),
    fleetRunStartedAt: env.OMEGA_FLEET_RUN_STARTED_AT || "",
    gradeMemBoostMb: Math.max(0, Math.floor(Number(env.OMEGA_TB2_GRADE_MEM_BOOST_MB ?? 4096))),
    gradeLockFile: env.OMEGA_TB2_GRADE_LOCK || (stateRoot ? path.join(stateRoot, "tb2-grade.lock") : ""),
    gradeLockWaitMs: Math.max(0, Number(env.OMEGA_TB2_GRADE_LOCK_WAIT_MS ?? 20 * 60 * 1000)),
    gradeLockStaleMs: Math.max(60000, Number(env.OMEGA_TB2_GRADE_LOCK_STALE_MS ?? 45 * 60 * 1000)),
  };
}

/** docker(args, { input, timeoutMs }) -> { code, stdout, stderr, timedOut }, against settings.dockerHost. */
export function makeDocker(settings = tb2Settings()) {
  return function docker(args, { input, timeoutMs = 600000 } = {}) {
    const r = spawnSync("docker", args, {
      env: { ...settings.env, DOCKER_HOST: settings.dockerHost },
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
  };
}

export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function timeoutSlackMs(timeoutMs) {
  const ms = Math.max(1000, Number(timeoutMs) || 120000);
  return ms + Math.min(90000, Math.max(15000, Math.ceil(ms * 0.05)));
}

export function withInnerTimeout(command, timeoutMs) {
  const ms = Math.max(1000, Number(timeoutMs) || 120000);
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  const killAfter = Math.min(60, Math.max(5, Math.ceil(seconds / 10)));
  const quoted = shellQuote(command);
  return `if command -v timeout >/dev/null 2>&1; then timeout -k ${killAfter}s ${seconds}s bash -lc ${quoted}; else bash -lc ${quoted}; fi`;
}

export function containerHealth(docker, name) {
  if (!name) return { exists: false, running: false, oomKilled: false, status: "" };
  const r = docker(["inspect", "-f", "{{.State.Status}} {{.State.Running}} {{.State.OOMKilled}}", name], { timeoutMs: 20000 });
  if (r.code !== 0) return { exists: false, running: false, oomKilled: false, status: "missing" };
  const [status = "", running = "false", oomKilled = "false"] = String(r.stdout || "").trim().split(/\s+/);
  return { exists: true, running: running === "true", oomKilled: oomKilled === "true", status };
}

export function taskMemoryMb(memoryMb, settings) {
  if (settings.forceDockerMemMb >= 128) return Math.ceil(settings.forceDockerMemMb);
  const fromTask = Number(memoryMb);
  return Math.max(128, Math.ceil(Number.isFinite(fromTask) && fromTask > 0 ? fromTask : settings.dockerMemMb));
}

export function taskCpus(cpus) {
  const fromTask = Number(cpus);
  return Number.isFinite(fromTask) && fromTask > 0 ? fromTask : 0;
}

export function tb2RunArgs({ kind, name, workdir, image, labels = {}, memoryMb, cpus, allowInternet }, settings) {
  const labs = {
    "omega.rsi": "tb2",
    "omega.kind": kind,
    "omega.pid": String(process.pid),
    ...(settings.fleetRunStartedAt ? { "omega.runStartedAt": settings.fleetRunStartedAt } : {}),
    ...labels,
  };
  const memMb = Math.max(128, Math.ceil(Number(memoryMb) || settings.dockerMemMb));
  const args = ["run", "-d", "--name", name, "--memory", `${memMb}m`, "--memory-swap", `${memMb}m`, "--pids-limit", "4096"];
  if (Number.isFinite(Number(cpus)) && Number(cpus) > 0) args.push("--cpus", String(cpus));
  if (allowInternet === false) args.push("--network", "none");
  for (const [k, v] of Object.entries(labs)) args.push("--label", `${k}=${String(v).slice(0, 160)}`);
  args.push("-w", workdir, image, "sleep", "100000");
  return args;
}

export function parseRewardPayload(source, payload) {
  const body = String(payload || "").trim();
  if (!body) return { rewardStr: "", reward: NaN };
  if (source === "json") {
    const parsed = JSON.parse(body);
    if (typeof parsed === "number") return { rewardStr: body, reward: parsed };
    if (parsed && typeof parsed === "object") {
      for (const key of ["reward", "score", "accuracy"]) {
        const v = parsed[key];
        if (typeof v === "number") return { rewardStr: `${key}=${v}`, reward: v };
      }
    }
    return { rewardStr: body, reward: NaN };
  }
  return { rewardStr: body, reward: Number(body) };
}

export function isDoneSignal(script) {
  return /^(done|ready|complete|completed)$/i.test(String(script || "").trim());
}

export function looksLikeFallbackScript(script) {
  const s = String(script || "").trim();
  if (!s || isDoneSignal(s)) return false;
  if (/^(sorry|i\s+(cannot|can't|can not|won't|will not)|as an ai|i am sorry|i'm sorry)\b/i.test(s)) return false;
  const startsWithCommand = /^(#!|set\s+-|python3?|node|bash|sh|cat|printf|echo|sed|awk|perl|ruby|cp|mv|mkdir|touch|chmod|pip|npm|uv|pytest|make|gcc|g\+\+|go|cargo|git|patch)\b/i.test(s);
  const hasShellSyntax = /(\n|;|&&|\|\||<<|>|`|\$\(|\{|\})/.test(s);
  if (startsWithCommand || hasShellSyntax) return true;
  // A single prose sentence with spaces is almost always an explanation/refusal, not a recreate script.
  return !/\s/.test(s);
}

// GRADE SERIALIZATION (2026-07-03): at most ONE boosted grade at a time, fleet-wide, via a cross-process lock file (the
// colima VM has no swap, so a boosted grade window racing other lanes' containers gets OOM-killed mid-run). Best-effort:
// on wait timeout the grade proceeds unlocked (grading must never be skipped); a stale lock is broken by dead PID or age.
function pidIsLive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  try { process.kill(n, 0); return true; }
  catch (e) { return e && e.code !== "ESRCH"; }
}
function readGradeLock(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return null; }
}
function acquireGradeLock(taskId, settings, log) {
  const file = settings.gradeLockFile;
  if (!file || settings.gradeLockWaitMs === 0) return false;
  const start = Date.now();
  for (;;) {
    try { writeFileSync(file, JSON.stringify({ pid: process.pid, task: taskId, at: new Date().toISOString() }), { flag: "wx" }); return true; }
    catch {
      try {
        const holder = readGradeLock(file);
        const ageMs = Date.now() - statSync(file).mtimeMs;
        if ((holder && !pidIsLive(holder.pid)) || ageMs > settings.gradeLockStaleMs) {
          log(`[tb2-verdict] ${taskId} breaking stale grade-lock held by pid=${holder && holder.pid ? holder.pid : "unknown"} task=${holder && holder.task ? holder.task : "unknown"} ageMs=${Math.max(0, Math.floor(ageMs))}`);
          rmSync(file, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() - start >= settings.gradeLockWaitMs) { log(`[tb2-verdict] ${taskId} grade-lock wait exceeded ${settings.gradeLockWaitMs}ms — grading unlocked`); return false; }
      spawnSync("/bin/sleep", ["2"]);
    }
  }
}
function releaseGradeLock(file) {
  try { if (readGradeLock(file)?.pid === process.pid) rmSync(file, { force: true }); } catch {}
}

// Apply a unified diff to a container WITHOUT relying on git/patch inside the image: copy the touched files out,
// `git apply` in a host temp dir, stream results back through bash. Handles new files and deletions.
export function applyPatchHostSide(docker, cname, workdir, patchText) {
  const files = [...new Set([...String(patchText).matchAll(/^(?:---|\+\+\+) [ab]\/(\S+)/gm)].map((m) => m[1]).filter((p) => p && p !== "dev/null"))];
  if (!files.length) return { code: 1, reason: "no a/ b/ file headers in patch" };
  if (files.some((f) => f.startsWith("/") || f.split("/").includes(".."))) return { code: 1, reason: "patch touches paths outside the workdir" };
  const tmp = mkdtempSync(path.join(tmpdir(), "omega-tb2-apply-"));
  try {
    const existedBefore = new Set();
    for (const f of files) {
      const dest = path.join(tmp, f);
      mkdirSync(path.dirname(dest), { recursive: true });
      const cp = docker(["cp", `${cname}:${workdir.replace(/\/$/, "")}/${f}`, dest], { timeoutMs: 30000 });
      if (cp.code === 0) existedBefore.add(f); // missing => new file, git apply creates it
    }
    writeFileSync(path.join(tmp, ".omega.patch"), String(patchText));
    const ap = spawnSync("git", ["apply", "--whitespace=nowarn", ".omega.patch"], { cwd: tmp, encoding: "utf8", timeout: 60000 });
    if (ap.status !== 0) return { code: 1, reason: (ap.stderr || ap.stdout || "git apply failed").trim() };
    let filesBack = 0;
    for (const f of files) {
      const src = path.join(tmp, f);
      const inContainer = `${workdir.replace(/\/$/, "")}/${f}`;
      if (existsSync(src)) {
        const dir = inContainer.split("/").slice(0, -1).join("/") || "/";
        const wr = docker(["exec", "-i", cname, "bash", "-lc", `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(inContainer)}`], { input: readFileSync(src), timeoutMs: 60000 });
        if (wr.code !== 0) return { code: 1, reason: `failed writing ${f} back: ${(wr.stderr || "").slice(0, 120)}` };
        filesBack++;
      } else if (existedBefore.has(f)) {
        docker(["exec", "-i", cname, "bash", "-lc", `rm -f ${shellQuote(inContainer)}`], { timeoutMs: 30000 });
        filesBack++;
      }
    }
    return { code: 0, reason: "", filesBack };
  } catch (e) {
    return { code: 1, reason: String((e && e.message) || e).slice(0, 160) };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/** Do the files under testsDir match the reference's [{ path, sha256 }] list exactly? */
export function verifyTestFiles(testsDir, expected) {
  if (!Array.isArray(expected) || !expected.length) return { ok: false, reason: "the reference lists no test files" };
  const now = treeFileDigests(testsDir);
  if (!now) return { ok: false, reason: "the tests directory is not readable" };
  const want = JSON.stringify(expected.map((f) => [String(f.path), String(f.sha256)]));
  const have = JSON.stringify(now.map((f) => [f.path, f.sha256]));
  return want === have ? { ok: true, reason: "" } : { ok: false, reason: "the test files are not the ones the reference names" };
}

function stageOfficialTests(docker, testsDir, cname) {
  const mk = docker(["exec", "-i", cname, "bash", "-lc", "rm -rf /tests && mkdir -p /tests /logs/verifier && rm -f /logs/verifier/reward.json /logs/verifier/reward.txt"], { timeoutMs: 30000 });
  if (mk.code !== 0) throw new Error(`tb2 infra unavailable: could not prepare /tests,/logs (${mk.stderr.slice(0, 160)})`);
  for (const f of readdirSync(testsDir)) {
    const cp = docker(["cp", path.join(testsDir, f), `${cname}:/tests/${f}`], { timeoutMs: 60000 });
    if (cp.code !== 0) throw new Error(`tb2 infra unavailable: failed to stage grader file ${f} (${cp.stderr.slice(0, 160)})`);
  }
}

/** The counts of a pytest summary line in the verifier output ("2 failed, 5 passed"), or "" (no values, ruling 55). */
export function verifierCounts(output) {
  const lines = String(output || "").split("\n").filter((l) => /\b\d+ (failed|passed|errors?|skipped|xfailed|xpassed)\b/.test(l) && /=|\bin [0-9.]+s\b/.test(l));
  const last = lines.length ? lines[lines.length - 1] : "";
  return [...last.matchAll(/\b(\d+) (failed|passed|errors?|skipped|xfailed|xpassed)\b/g)].map((m) => m[1] + " " + m[2]).join(", ");
}

/** The reason of a failing grade: reward, source, the candidate's own apply output, and counts only. */
export function tb2FailReason({ reward, src, applyStderr = "", output = "", exitCode = null }) {
  const counts = verifierCounts(output);
  return `executed-reality FAIL (reward=${reward}, ${src})${applyStderr ? ` | apply: ${applyStderr}` : ""}; verifier output withheld (${String(output || "").length} bytes, exit ${exitCode})${counts ? `; tests: ${counts}` : ""}`;
}

/**
 * Stage the verified test files and run the official grader in `cname`. Returns { grade: { code, timedOut }, output,
 * rewardStr, reward, ok, source }; throws 'tb2 infra unavailable' when no reward is produced.
 */
export function runOfficialTests({ docker, reference, testsDir, cname, workdir, settings, hooks = {} }) {
  const log = hooks.log || console.log;
  const verified = verifyTestFiles(testsDir, reference.tests);
  if (!verified.ok) throw new Error(`tb2 infra unavailable: ${verified.reason} (${reference.id})`);
  stageOfficialTests(docker, testsDir, cname);
  const gradeLocked = acquireGradeLock(reference.id, settings, log);
  const hygienePlan = tb2VerifierProcessHygienePlan({ taskId: reference.id, env: settings.env });
  if (hygienePlan.enabled && hooks.onHygiene) hooks.onHygiene(tb2VerifierProcessHygieneAuditRow({ task: reference.id, phase: "start", plan: hygienePlan }));
  // OFFICIAL verifier timeout with 2x slack, no heavy floor (a wedged grader must not freeze the process for hours).
  const graderTimeout = Math.max(180000, (Number(reference.verifierTimeoutSec) || 900) * 1000 * 2);
  // GRADE-TIME memory headroom: some graders (selenium) spawn a Chromium per file inside the task's cgroup; only the
  // grading window gets a boost (OMEGA_TB2_GRADE_MEM_BOOST_MB=0 grades under strict task limits).
  const boostMb = settings.gradeMemBoostMb;
  const baseMemMb = taskMemoryMb(reference.memoryMb, settings);
  let boosted = false;
  if (boostMb > 0) {
    const up = docker(["update", "--memory", `${baseMemMb + boostMb}m`, "--memory-swap", `${baseMemMb + boostMb}m`, cname], { timeoutMs: 20000 });
    boosted = up.code === 0;
    if (boosted) log(`[tb2-verdict] ${reference.id} grade-time memory boost: ${baseMemMb}m -> ${baseMemMb + boostMb}m for the verifier run`);
  }
  let grade = { code: 1, stdout: "", stderr: "" };
  try {
    const baseCommand = `cd ${shellQuote(workdir || reference.workdir || "/app")} && bash /tests/test.sh`;
    const command = wrapTb2VerifierCommand(baseCommand, hygienePlan);
    grade = docker(["exec", "-i", cname, "bash", "-lc", withInnerTimeout(command, graderTimeout)], { timeoutMs: timeoutSlackMs(graderTimeout) });
    if (hygienePlan.enabled && hooks.onHygiene) {
      hooks.onHygiene(tb2VerifierProcessHygieneAuditRow({ task: reference.id, phase: "finish", plan: hygienePlan, summary: parseTb2VerifierProcessHygieneOutput((grade.stdout || "") + "\n" + (grade.stderr || "")) }));
    }
    const rew = docker(["exec", "-i", cname, "bash", "-lc", "if [ -s /logs/verifier/reward.json ]; then printf 'json\\t'; cat /logs/verifier/reward.json; elif [ -s /logs/verifier/reward.txt ]; then printf 'txt\\t'; cat /logs/verifier/reward.txt; fi"], { timeoutMs: 20000 });
    const rawReward = (rew.stdout || "").trim();
    const tab = rawReward.indexOf("\t");
    const source = tab >= 0 ? rawReward.slice(0, tab) : "txt";
    const payload = tab >= 0 ? rawReward.slice(tab + 1) : rawReward;
    const { rewardStr, reward } = parseRewardPayload(source, payload);
    const output = (grade.stdout || "") + (grade.stderr || "");
    if (rewardStr === "" || !Number.isFinite(reward)) {
      throw new Error(`tb2 infra unavailable: grader produced no reward for ${reference.id} (grade exit ${grade.code}; verifier output withheld, ${output.length} bytes)`);
    }
    if (hooks.onAttempt) hooks.onAttempt({ task: reference.id, container: cname, workdir: workdir || reference.workdir || "/app", reward, ok: reward >= 1, exitCode: grade.code, timedOut: !!grade.timedOut, source });
    return { grade: { code: grade.code, timedOut: !!grade.timedOut }, output, rewardStr, reward, ok: reward >= 1, source };
  } finally {
    // Do not leave oracle-only grader files inside a persistent work container; the next grade stages a fresh copy.
    docker(["exec", "-i", cname, "bash", "-lc", "rm -rf /tests"], { timeoutMs: 30000 });
    if (boosted) docker(["update", "--memory", `${baseMemMb}m`, "--memory-swap", `${baseMemMb}m`, cname], { timeoutMs: 20000 });
    if (gradeLocked) releaseGradeLock(settings.gradeLockFile);
  }
}

/**
 * Grade one artifact. reference: { id, image, workdir, verifierTimeoutSec, memoryMb, cpus, allowInternet, tests };
 * testsDir: where the test files are (checked against reference.tests before they are staged); imageId: the local image
 * id to start a fresh container from instead of reference.image (the gate passes the id it recorded before the lane).
 * hooks: { log, onAttempt, onHygiene, beforeGrade(cname), onOomInfraSkip(cname) }. Returns { ok, graded, reward, src,
 * reason, applyFailed?, notGradable? }; throws 'tb2 infra unavailable: ...' for infra.
 */
export function tb2GradeArtifact({ reference, testsDir, artifact, imageId = "", by = "member", docker = null, settings = tb2Settings(), hooks = {} } = {}) {
  const run = docker || makeDocker(settings);
  const ref = reference || {};
  const art = artifact || {};
  const workdir = ref.workdir || "/app";
  if (!testsDir || !existsSync(path.join(testsDir, "test.sh"))) throw new Error(`tb2 infra unavailable: task ${ref.id} has no real grader (tests/test.sh)`);
  if (art.kind === "script" && isDoneSignal(art.script)) {
    return { ok: false, graded: false, notGradable: true, reason: "candidate signaled done but no live work container was found; use terminal_exec/write_file first so the oracle can grade the actual container, or submit a real recreate shell script", by };
  }
  if (art.kind === "script" && !looksLikeFallbackScript(art.script)) {
    return { ok: false, graded: false, notGradable: true, reason: "candidate answer is prose/refusal text, not a recreate shell script; TB2 requires a live work container, patch, or executable recreate script", by };
  }
  const live = art.kind === "container";
  const fromImage = art.kind === "image" ? String(art.image || "") : (imageId || ref.image);
  if (!live && !fromImage) throw new Error(`tb2 infra unavailable: task ${ref.id} has no docker image`);
  if (!live) {
    const img = run(["image", "inspect", fromImage], { timeoutMs: 30000 });
    if (img.code !== 0) throw new Error(`tb2 infra unavailable: task image not present locally (${art.kind === "image" ? "the recorded snapshot" : ref.image})`);
  }
  const cname = live ? String(art.container) : `omega-tb2-oracle-${ref.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
  let applyStderr = "";
  try {
    if (!live) {
      const started = run(tb2RunArgs({ kind: "oracle", name: cname, workdir, image: fromImage, memoryMb: taskMemoryMb(ref.memoryMb, settings), cpus: taskCpus(ref.cpus), allowInternet: typeof ref.allowInternet === "boolean" ? ref.allowInternet : undefined, labels: { "omega.task": ref.id, "omega.member": by } }, settings), { timeoutMs: 120000 });
      if (started.code !== 0) throw new Error(`tb2 infra unavailable: container start failed for ${ref.id} (${(started.stderr || started.stdout).slice(0, 200)})`);
      if (art.kind === "patch") {
        const wp = run(["exec", "-i", cname, "bash", "-lc", "cat > /tmp/omega_candidate.patch"], { input: art.patch, timeoutMs: 60000 });
        if (wp.code !== 0) throw new Error(`tb2 infra unavailable: failed to stage patch (${wp.stderr.slice(0, 160)})`);
        const ap = run(["exec", "-i", cname, "bash", "-lc", `cd ${shellQuote(workdir)} && (git apply --whitespace=nowarn /tmp/omega_candidate.patch || patch -p1 < /tmp/omega_candidate.patch)`], { timeoutMs: 120000 });
        if (ap.code !== 0) {
          // HOST-SIDE APPLY FALLBACK: some official task images ship neither git nor patch.
          const host = applyPatchHostSide(run, cname, workdir, art.patch);
          if (host.code !== 0) {
            return { ok: false, graded: false, applyFailed: true, reason: `candidate patch failed to apply (in-container: ${(ap.stderr || ap.stdout).slice(0, 120)}; host-side: ${host.reason.slice(0, 120)})`, by };
          }
          (hooks.log || console.log)(`[tb2-verdict] ${ref.id} patch applied HOST-SIDE (image lacks git/patch): ${host.filesBack} file(s)`);
        }
      } else if (art.kind === "script") {
        const wc = run(["exec", "-i", cname, "bash", "-lc", "cat > /tmp/omega_candidate.sh"], { input: art.script, timeoutMs: 60000 });
        if (wc.code !== 0) throw new Error(`tb2 infra unavailable: failed to stage candidate script (${wc.stderr.slice(0, 160)})`);
        // Recreate-script apply: official-spec bound with 2x slack, same rationale as the grader timeout.
        const applyTimeout = Math.max(180000, (Number(ref.verifierTimeoutSec) || 900) * 1000 * 2);
        const rc = run(["exec", "-i", cname, "bash", "-lc", `cd ${shellQuote(workdir)} && bash /tmp/omega_candidate.sh`], { timeoutMs: applyTimeout });
        if (rc.code !== 0) applyStderr = (rc.stderr || rc.stdout || "").slice(-300);
      }
    }
    if (hooks.beforeGrade) hooks.beforeGrade(cname);
    // OOMKilled is sticky: read it BEFORE grading so only a false->true transition during grading can void a failing
    // grade. A parsed reward>=1 is ALWAYS accepted (tb2-oom-policy.mjs).
    const oomBefore = containerHealth(run, cname).oomKilled;
    const r = runOfficialTests({ docker: run, reference: ref, testsDir, cname, workdir, settings, hooks });
    const oomNow = containerHealth(run, cname).oomKilled;
    const oomDecision = postGradeOomDecision({ rewardOk: r.ok, oomNow, oomBefore, gradeExitCode: r.grade && r.grade.code, gradeTimedOut: !!(r.grade && r.grade.timedOut) });
    if (oomDecision.note) (hooks.log || console.log)(`[tb2-verdict] ${ref.id} post-grade OOM decision: ${oomDecision.action} — ${oomDecision.note}`);
    if (oomDecision.action === "infra-skip") {
      if (hooks.onOomInfraSkip) hooks.onOomInfraSkip(cname);
      throw new Error(`tb2 infra unavailable: ${live ? "tb2 work container" : "tb2 oracle container"} OOMKilled during grading (failing grade untrustworthy)`);
    }
    const src = live ? "work-container" : art.kind === "image" ? "work-container-snapshot" : "recreate-script";
    return {
      ok: r.ok, graded: true, reward: r.reward, src, by,
      reason: r.ok ? `executed-reality PASS (reward=${r.reward} via task tests/test.sh, ${src})` : tb2FailReason({ reward: r.reward, src, applyStderr, output: r.output, exitCode: r.grade.code }),
    };
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/tb2 infra unavailable/.test(msg)) throw err;
    throw new Error(`tb2 infra unavailable: ${msg.slice(0, 240)}`);
  } finally {
    if (!live) run(["rm", "-f", cname], { timeoutMs: 30000 });
  }
}
