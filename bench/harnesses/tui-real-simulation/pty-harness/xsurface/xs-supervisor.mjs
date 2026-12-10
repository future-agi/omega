/**
 * xsurface TUI supervisor — ONE sharding function, ONE ledger, one writer.
 *
 * The 200-task campaign could not state a denominator because it sharded the same corpus twice
 * under two incompatible functions across three ledger surfaces: 24 records ran twice and 34 never
 * ran (RELEASE-READINESS-200.md §1.3). This supervisor removes the possibility structurally:
 *
 *   - THE SHARD comes from the shared task set's own `task.shard` field. Nothing here recomputes it.
 *   - THE LEDGER is one append-only JSONL file written by THIS process only. Workers never write it.
 *   - THE DENOMINATOR is `task-set.frozen.json` — a byte-frozen copy taken before the first task —
 *     never a count over the ledger. A task with no ledger row is "never attempted", which is a
 *     result and is reported as one.
 *
 * Every row carries the build rollup it graded (a pin that covers `dist/chat/**`, unlike the v1 pin
 * that covered only `dist/index.js` and could not tell two builds apart) and the 1-minute load
 * average at completion, because a suite run under heavy concurrency produced failures that vanished
 * in isolation and nobody could tell afterwards which rows were affected.
 *
 *   node xs-supervisor.mjs --run-dir <dir> [--width N] [--limit N] [--families a,b] [--only-tui]
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { materialTaskFingerprint, MATERIAL_TASK_FINGERPRINT_ALGORITHM } from "../corpus-task-fingerprint.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = resolve(HERE, "xs-tui-worker.mjs");
const PIN_TOOL = resolve(HERE, "build-pin.mjs");

/**
 * REPO ROOT, derived — never a personal absolute path.
 *
 * These paths used to be typed out as `/Users/<someone>/Documents/...`, which fails
 * `check:repository-hygiene` (`personal-absolute-path`) and, worse, made the script silently
 * unrunnable for anyone else: the default run dir pointed into a home directory that does not
 * exist on their machine. This file already knows where it is; derive from that.
 */
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const DEFAULT_RUN_DIR = resolve(REPO_ROOT, ".omega/bench/cross-surface/tui-run");


function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const RUN_DIR = resolve(arg("run-dir", DEFAULT_RUN_DIR));
const WIDTH = Number(arg("width", "3"));
const LIMIT = Number(arg("limit", "0"));
const FAMILIES = (arg("families", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const ONLY_TUI = flag("only-tui");
const ONLY_BENCH = flag("only-bench");
const LEDGER = resolve(RUN_DIR, "ledger.jsonl");
const FROZEN = resolve(RUN_DIR, "task-set.frozen.json");
// The service account is ENV-ONLY. A credential path baked into tracked source is both a hygiene
// failure and a footgun: it points at one person's disk, so every other runner silently ran without
// the credential they thought they had passed.
const SA = process.env.OMEGA_XSURFACE_SA ?? process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "";
if (SA === "" && !flag("allow-no-credential")) {
  // FAIL LOUDLY, BEFORE THE FIRST TASK. This used to default to a path on one person's disk, so on
  // every other machine the campaign ran with a credential file that did not exist and the provider
  // failures were recorded as task outcomes. A campaign with no credential is not a weak result, it
  // is not a result: every row would grade the absence of a key rather than the agent.
  console.error(
    "xs-supervisor: no service account.\n" +
    "  Set OMEGA_XSURFACE_SA (or GOOGLE_APPLICATION_CREDENTIALS) to a Google Cloud service-account\n" +
    "  JSON path. Pass --allow-no-credential only to exercise the harness itself; the rows it\n" +
    "  produces are NOT capability evidence."
  );
  process.exit(2);
}

mkdirSync(RUN_DIR, { recursive: true });
const taskSet = JSON.parse(readFileSync(FROZEN, "utf8"));
const frozenSha = createHash("sha256").update(readFileSync(FROZEN)).digest("hex");
const pin = JSON.parse(readFileSync(resolve(RUN_DIR, "build-pin.json"), "utf8"));

/**
 * Families this HOST cannot run, declared BEFORE the campaign so their rows enter the ledger as
 * `blocked` with a stated reason. Discovering a block by crashing wastes an hour per family; dropping
 * it from the denominator is worse — it inflates the pass rate silently.
 */
const HOST_BLOCKED = {
  "swe-bench":
    "blocked_host: per-task `conda create` needs ~1.9GiB RSS; the colima VM has ~0.9GiB free beside 31 running containers, and the resulting OOM is GLOBAL (it has previously killed the operator's postgres and clickhouse). stratified-shard.mjs: \"Exclude them ... do not 'fix' it by retrying.\"",
  "swe-bench-verified": "blocked_host: same conda/OOM wall as swe-bench (stratified-shard.mjs, verbatim).",
  appworld: "blocked_corpus: stratified-shard.mjs — `--runnable` already yields zero for this family, so it is not harness-selectable.",
  assistantbench: "blocked_corpus: `--runnable` yields zero (stratified-shard.mjs).",
  spider2: "blocked_corpus: `--runnable` yields zero (stratified-shard.mjs).",
};

/** Verify the pinned build has not moved. Five sibling TUI fix lanes are live in this tree right now. */
function verifyPin() {
  const out = spawnSyncCapture(process.execPath, [PIN_TOOL, "verify", RUN_DIR]);
  return { ok: out.code === 0, detail: out.stdout.trim().slice(0, 600) };
}
function spawnSyncCapture(cmd, args) {
  try {
    return { code: 0, stdout: execFileSync(cmd, args, { encoding: "utf8" }) };
  } catch (e) {
    return { code: e.status ?? 1, stdout: String(e.stdout ?? "") + String(e.stderr ?? "") };
  }
}
function ledgerAppend(row) {
  appendFileSync(LEDGER, `${JSON.stringify(row)}\n`);
}

const done = new Set();
if (existsSync(LEDGER)) {
  for (const line of readFileSync(LEDGER, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try { done.add(JSON.parse(line).task_id); } catch { /* partial line */ }
  }
}

let pool = taskSet.tasks.filter((t) => !done.has(t.task_id));
if (ONLY_TUI) pool = pool.filter((t) => t.record?.runtime === "tui-pty-conversation/v1");
if (ONLY_BENCH) pool = pool.filter((t) => t.record?.runtime !== "tui-pty-conversation/v1");
if (FAMILIES.length > 0) pool = pool.filter((t) => FAMILIES.includes(t.family));
if (LIMIT > 0) pool = pool.slice(0, LIMIT);

function envelopeFor(task, executions) {
  const record = task.record;
  const fingerprint = materialTaskFingerprint(record);
  return {
    protocol: "omega-tui-campaign-task/v1",
    campaign: {
      sourceCorpusSha256: frozenSha,
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
    },
    claim: {
      taskId: String(record.id),
      materialTaskSha256: fingerprint,
      corpusIndex: taskSet.tasks.indexOf(task),
      logicalShard: Number(task.shard ?? 0),
      attempts: { executions },
      lease: { holder: "xsurface-tui", expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() },
    },
    task: record,
  };
}


/**
 * Per-task wall cap. A TUI record declares its own budget (90s) and settles well inside 8 minutes.
 * A benchmark record has no declared cap and two families (webarena, toolathlon) were measured NOT to
 * return inside a 4-minute probe, so an uncapped pass would run for hours. 6 minutes is a CAP, not a
 * verdict: a task that hits it is banked `ungraded: supervisor-wall-cap`, never `fail`.
 */
function capMsFor(task) {
  return task.record?.runtime === "tui-pty-conversation/v1" ? 8 * 60_000 : Number(process.env.XS_BENCH_CAP_MS ?? 6 * 60_000);
}

function runOne(task, executions = 1) {
  return new Promise((done_) => {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const child = spawn(process.execPath, [WORKER], {
      cwd: HERE,
      env: {
        ...process.env,
        // Only pass the variable when there is a credential. An empty string is not "no credential"
        // to most SDKs — it is a credential path that fails to parse, which reports as a different
        // fault than the one that actually happened.
        ...(SA === "" ? {} : { GOOGLE_APPLICATION_CREDENTIALS: SA }),
        XS_RUN_ROOT: resolve(RUN_DIR, "attempts"),
        XS_TUI_BACKEND: "vertex",
        XS_TUI_MODEL: "gemini-3.5-flash",
        XS_TUI_MODEL_ENV: "OMEGA_AGENT_LOOP_MODEL",
        // Benchmark rows go through campaign-task-runner -> batch-drive, which mints its own run tree.
        // Give each task its OWN root: `initializeRun` refuses to reuse a directory, so a shared root
        // turns the second attempt of any task into `campaign-run-directory-unavailable`.
        TUI_SIM_CAMPAIGN_OUTPUT_ROOT: resolve(RUN_DIR, "bench-attempts", String(task.task_id)),
        TUI_SIM_REQUIRED_MODEL: "gemini-3.5-flash",
        // batch-drive reads the BACKEND only from TUI_SIM_BACKEND. Without it the delegate launched
        // `--model gemini-3.5-flash` against the default provider and the TUI answered
        // `Unknown model "gemini-3.5-flash" for provider "anthropic"` [TUI-STARTUP-001].
        TUI_SIM_BACKEND: "vertex",
      },
      stdio: ["pipe", "pipe", "pipe"],
      // Kill the GROUP on timeout: a spawnSync grandchild holding a pipe has hung a 4-minute task
      // for 70 minutes at 0% CPU in this program before, and killing only the child does not free it.
      detached: true,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } }, capMsFor(task));
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = out.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      let result = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        try { result = JSON.parse(lines[i]); break; } catch { /* log line */ }
      }
      done_({ startedAt, durationMs: Date.now() - t0, exitCode: code, result, stderrTail: err.slice(-800) });
    });
    child.stdin.end(JSON.stringify(envelopeFor(task, executions)));
  });
}


/**
 * A BENCHMARK row's verdict is the ORACLE's, and a grader that never ran is never a wrong answer.
 *
 * Measured, not hypothetical: the first bfcl probe completed on vertex, the TUI answered, and
 * `result.json` still said `taskOk: false` — because `bfcl_ast_checker_ran` was false with
 * `failClosed: true` and `evaluated: false`. Reading `taskOk` alone would have banked a capability
 * FAIL for a grader that never executed. That is the honesty rule surface-pilot.mjs states as its
 * second structural invariant, applied here.
 */
function classifyBenchmarkOracle(task, r) {
  const dir = resolve(RUN_DIR, "bench-attempts", String(task.task_id));
  let result = null;
  for (const candidate of walkForResultJson(dir)) {
    try { result = JSON.parse(readFileSync(candidate, "utf8")); break; } catch { /* keep looking */ }
  }
  const row = result?.results?.[0];
  if (row === undefined) return { status: "executed", verdict: "ungraded", reason: "no-result-json-for-benchmark-row" };
  const oracle = row.oracle ?? null;
  const failClosed = oracle?.evidence?.failClosed === true || oracle?.evidence?.evaluated === false;
  const ranCheckFalse = Array.isArray(oracle?.checks)
    && oracle.checks.some((c) => /_ran$/u.test(String(c?.id ?? "")) && c?.pass !== true);
  if (oracle === null) return { status: "executed", verdict: "ungraded", reason: "benchmark-row-carried-no-oracle" };
  if (failClosed || ranCheckFalse) {
    return { status: "executed", verdict: "ungraded", reason: `oracle-fail-closed:${oracle.kind ?? "unknown"}` };
  }
  const ok = row.summary?.taskOk === true;
  return { status: "executed", verdict: ok ? "pass" : "fail", reason: `oracle:${oracle.kind ?? "unknown"}:${row.summary?.reason ?? ""}` };
}

function walkForResultJson(dir, depth = 0) {
  const found = [];
  if (depth > 4 || !existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isFile() && entry.name === "result.json" && !full.includes("/.private/")) found.push(full);
    else if (entry.isDirectory() && entry.name !== ".private") found.push(...walkForResultJson(full, depth + 1));
  }
  return found;
}


async function runWithOneRetry(task) {
  const first = await runOne(task, 1);
  if (first.result?.status !== "deferred") return { run: first, retried: false };
  const second = await runOne(task, 2);
  return { run: second, retried: true };
}

/** Read the worker's verdict out of its own result envelope, without inventing one. */
function classify(task, run) {
  const r = run.result;
  if (r === null) {
    const capped = run.durationMs >= capMsFor(task) - 5_000;
    return {
      status: "ungraded",
      verdict: "ungraded",
      reason: capped ? `supervisor-wall-cap-${Math.round(capMsFor(task) / 60000)}min` : `worker-produced-no-result(exit=${run.exitCode})`,
    };
  }
  if (r.status === "executed") {
    if (task.record?.runtime === "tui-pty-conversation/v1") {
      const verdict = r.evidence?.metadata?.verdict ?? (typeof r.reason === "string" ? r.reason.split(":")[0] : "unknown");
      return { status: "executed", verdict, reason: String(r.reason ?? "") };
    }
    return classifyBenchmarkOracle(task, r);
  }
  if (r.status === "blocked_setup") return { status: "blocked", verdict: "blocked", reason: String(r.reason ?? "") };
  if (r.status === "deferred") return { status: "deferred", verdict: "ungraded", reason: String(r.reason ?? "") };
  return { status: String(r.status ?? "unknown"), verdict: "unknown", reason: String(r.reason ?? "") };
}

const startWall = Date.now();
let inFlight = 0;
let index = 0;
let halted = null;
let completed = 0;

async function pump() {
  while (index < pool.length && inFlight < WIDTH) {
    if (halted !== null) return;
    const task = pool[index++];
    const blockedReason = HOST_BLOCKED[task.family];
    if (blockedReason !== undefined) {
      ledgerAppend({
        ledger: "omega-xsurface-tui/v1", task_id: task.task_id, family: task.family, shard: task.shard,
        origin: task.origin, status: "blocked", verdict: "blocked", reason: blockedReason,
        attemptedAt: new Date().toISOString(), durationMs: 0, buildRollupSha256: pin.rollupSha256,
        loadavg1: loadavg()[0], concurrentWorkers: inFlight, backend: "vertex", model: "gemini-3.5-flash",
        preDeclared: true,
      });
      completed++;
      continue;
    }
    const check = verifyPin();
    if (!check.ok) {
      halted = check.detail;
      ledgerAppend({ ledger: "omega-xsurface-tui/v1", event: "HALT", reason: "build-pin-drift", detail: check.detail, at: new Date().toISOString() });
      return;
    }
    inFlight++;
    // ONE retry for a `deferred` result and no more. The worker's own contract expects the coordinator
    // to re-offer a deferral (a transient provider blip otherwise banks as a permanent dead row), and
    // executions:2 lands in `attempt-2` so it cannot collide with attempt-1's run directory. Capped at
    // one because an uncapped re-offer already burned 14 slots on a single task in this program.
    runWithOneRetry(task).then(({ run, retried }) => {
      const c = classify(task, run);
      ledgerAppend({
        ledger: "omega-xsurface-tui/v1", task_id: task.task_id, family: task.family, shard: task.shard,
        origin: task.origin, runtime: task.record?.runtime ?? null,
        status: c.status, verdict: c.verdict, reason: c.reason,
        attemptedAt: run.startedAt, durationMs: run.durationMs, exitCode: run.exitCode,
        evidencePath: run.result?.evidence?.path ?? null,
        evidenceSha256: run.result?.evidence?.sha256 ?? null,
        buildRollupSha256: pin.rollupSha256,
        loadavg1: loadavg()[0], concurrentWorkers: inFlight, workerWidth: WIDTH,
        backend: "vertex", model: "gemini-3.5-flash", vertexUnreachable: false,
        checks: run.result?.details?.checks ?? null,
        retriedOnce: retried,
        stderrTail: run.result === null ? run.stderrTail : undefined,
      });
      inFlight--;
      completed++;
      if (completed % 10 === 0) {
        process.stdout.write(`[${new Date().toISOString()}] ${completed}/${pool.length} done, ${((Date.now() - startWall) / 60000).toFixed(1)}min, load ${loadavg()[0].toFixed(1)}\n`);
      }
      void pump();
    });
  }
  if (inFlight === 0 && (index >= pool.length || halted !== null)) {
    writeFileSync(resolve(RUN_DIR, "supervisor-done.json"), JSON.stringify({
      finishedAt: new Date().toISOString(), pool: pool.length, completed, halted,
      wallMinutes: Number(((Date.now() - startWall) / 60000).toFixed(2)),
      width: WIDTH, loadavgAtEnd: loadavg(), frozenTaskSetSha256: frozenSha, buildRollupSha256: pin.rollupSha256,
    }, null, 1));
    process.stdout.write(`DONE pool=${pool.length} completed=${completed} halted=${halted ?? "no"} wall=${((Date.now() - startWall) / 60000).toFixed(1)}min\n`);
  }
}

process.stdout.write(`pool=${pool.length} width=${WIDTH} ledger=${LEDGER} pin=${pin.rollupSha256.slice(0, 12)} load=${loadavg()[0].toFixed(1)}\n`);
void pump();
