import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  campaignFingerprintKey,
  durableCampaignResultFingerprint,
  verifiedRawPtyEvidence,
} from "./batch-drive.mjs";
import {
  CAMPAIGN_BATCH_SIZE,
  CampaignLedger,
  LeaseFenceError,
} from "./campaign-ledger.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { harnessProviderRetryEnv } from "./provider-retry-env.mjs";
import { resolveOmegaBin } from "./omega-bin.mjs";
import {
  cycleTaskTimeoutArgs,
  preflightTimeoutArgs,
} from "./preflight-timeout.mjs";
import { publicSelectedBatch } from "./public-selected-batch.mjs";
import {
  byteContentIdentity,
  captureRunProvenance,
  completeRunProvenance,
} from "./run-provenance.mjs";
import { getWebArenaSiteDefinition } from "./webarena-docker-factory.mjs";
import { webArenaOfficialEvaluatorSupport } from "./webarena-official-evaluator.mjs";
import {
  BUILTIN_WEBARENA_FACTORY,
  parseWebArenaFactoryArgv,
} from "./webarena-task-isolation.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");
const cycleStartedAt = new Date();
const stamp = cycleStartedAt.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const CYCLE_CAMPAIGN_STATE_KIND = "omega-tui-pty-campaign-cycle-state/v1";
const CYCLE_CAMPAIGN_LEDGER_KIND = "omega-tui-pty-campaign-ledger-state/v1";
const LOCK_INITIALIZATION_GRACE_MS = 30_000;
const DEFAULT_CAMPAIGN_LEASE_MS = 6 * 60 * 60 * 1_000;
const MAX_CAPTURED_CHILD_OUTPUT_BYTES = 20 * 1024 * 1024;
const requireRunnableCampaign = ["1", "true"].includes(
  String(process.env.TUI_SIM_REQUIRE_RUNNABLE_BATCH ?? "").toLowerCase(),
);

const args = process.argv.slice(2);
const positional = [];
let seed;
let count;
let label;
let backend;
let corpusPath = process.env.TUI_SIM_CORPUS ?? resolve(programDir, "corpus-10k.json");
let specPath;
let taskTimeout;
let force = false;
let noPreflight = false;
let noReadiness = false;
let skipAttempted = false;
let allowConcurrent = ["1", "true", "yes"].includes(String(process.env.TUI_SIM_ALLOW_CONCURRENT ?? "").toLowerCase());
let lockPath;
let runsDir;
let campaignDatabasePath = process.env.TUI_SIM_CAMPAIGN_DB;
let campaignLeaseMs = Number(process.env.TUI_SIM_CAMPAIGN_LEASE_MS ?? DEFAULT_CAMPAIGN_LEASE_MS);
let extraOmegaArgs = [];
const excludedSites = new Set(
  String(process.env.TUI_SIM_EXCLUDE_SITES ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--") {
    extraOmegaArgs = args.slice(i + 1);
    break;
  } else if (arg === "--seed") {
    seed = Number(args[++i]);
  } else if (arg === "--count") {
    count = Number(args[++i]);
  } else if (arg === "--label") {
    label = args[++i];
  } else if (arg === "--backend") {
    backend = args[++i];
  } else if (arg === "--corpus") {
    corpusPath = args[++i] ?? corpusPath;
  } else if (arg === "--spec") {
    specPath = args[++i];
  } else if (arg === "--task-timeout") {
    taskTimeout = Number(args[++i]);
  } else if (arg === "--no-timeout") {
    taskTimeout = 0;
  } else if (arg === "--force") {
    force = true;
  } else if (arg === "--no-preflight") {
    noPreflight = true;
  } else if (arg === "--no-readiness") {
    noReadiness = true;
  } else if (arg === "--allow-concurrent") {
    allowConcurrent = true;
  } else if (arg === "--lock-path") {
    lockPath = args[++i];
  } else if (arg === "--skip-attempted") {
    skipAttempted = true;
    if (args[i + 1] !== undefined && !args[i + 1].startsWith("--")) {
      runsDir = args[++i];
    }
  } else if (arg === "--runs-dir") {
    runsDir = args[++i];
  } else if (arg === "--campaign-db") {
    campaignDatabasePath = args[++i];
  } else if (arg === "--campaign-lease-ms") {
    campaignLeaseMs = Number(args[++i]);
  } else if (arg === "--exclude-site") {
    const site = String(args[++i] ?? "").trim().toLowerCase();
    if (site.length > 0) excludedSites.add(site);
  } else if (arg === "--exclude-sites") {
    for (const site of String(args[++i] ?? "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)) {
      excludedSites.add(site);
    }
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node run-cycle.mjs [seed] [count] [label] [backend] [--corpus path] [--spec path] [--task-timeout ms|--no-timeout] [--force] [--no-preflight] [--no-readiness] [--allow-concurrent] [--lock-path path] [--skip-attempted [runsDir]] [--runs-dir dir] [--campaign-db path] [--campaign-lease-ms ms] [--exclude-site name|--exclude-sites a,b] [-- extraOmegaArg...]");
    process.exit(2);
  } else if (arg.startsWith("--")) {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}

seed = seed ?? Number(positional[0] ?? 1);
count = count ?? Number(positional[1] ?? 4);
label = label ?? positional[2] ?? `cycle-${stamp}`;
backend = backend ?? positional[3] ?? process.env.TUI_SIM_BACKEND ?? "anthropic";
corpusPath = resolve(corpusPath);
if (!Number.isSafeInteger(campaignLeaseMs) || campaignLeaseMs <= 0) {
  console.error("campaign lease duration must be a positive safe integer");
  process.exit(2);
}

const configuredRunDir = process.env.TUI_SIM_RUN_DIR === undefined
  ? undefined
  : resolve(process.env.TUI_SIM_RUN_DIR);
const runHistoryDir = resolve(
  runsDir ??
  process.env.TUI_SIM_RUNS_DIR ??
  (configuredRunDir === undefined ? tuiSimulationRunsDir() : dirname(configuredRunDir)),
);
const runDir = configuredRunDir ?? resolve(runHistoryDir, label);
const automaticCampaign = specPath === undefined;
const resolvedCampaignDatabasePath = automaticCampaign
  ? resolve(campaignDatabasePath ?? resolve(runHistoryDir, ".private", "campaign.sqlite"))
  : undefined;
const selectedSpecPath = resolve(runDir, "selected-batch.json");
const privateSelectedSpecPath = resolve(runDir, ".private", "selected-batch.json");
const cyclePath = resolve(runDir, "cycle.json");
const omegaCommand = resolveOmegaBin();
const runProvenance = captureRunProvenance({
  corpusPath,
  repoDir: here,
  harnessDir: here,
  omegaCommand,
  startedAt: cycleStartedAt,
});

function writeCycleArtifact(output) {
  const artifact = {
    ...output,
    provenance: completeRunProvenance(runProvenance),
  };
  if (output.status !== "blocked-concurrent-run") {
    writeFileSync(cyclePath, `${JSON.stringify(artifact, null, 2)}\n`);
  }
  console.log(JSON.stringify(artifact, null, 2));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLockOwner(lockDir) {
  try {
    return JSON.parse(readFileSync(resolve(lockDir, "owner.json"), "utf8"));
  } catch {
    return {};
  }
}

function publicLockOwner(owner) {
  return Object.fromEntries([
    "pid",
    "ppid",
    "label",
    "backend",
    "runDir",
    "startedAt",
  ].filter((key) => owner?.[key] !== undefined).map((key) => [key, owner[key]]));
}

function sameLockOwner(expected, actual) {
  if (typeof expected?.token === "string" && expected.token.length > 0) {
    return actual?.token === expected.token && Number(actual?.pid) === Number(expected.pid);
  }
  if (!Number.isInteger(Number(expected?.pid)) || Number(expected?.pid) <= 0) {
    return JSON.stringify(actual ?? {}) === JSON.stringify(expected ?? {});
  }
  return Number(actual?.pid) === Number(expected?.pid) &&
    String(actual?.startedAt ?? "") === String(expected?.startedAt ?? "") &&
    String(actual?.runDir ?? "") === String(expected?.runDir ?? "");
}

function lockInitializationExpired(lockDir) {
  try {
    return Date.now() - statSync(lockDir).mtimeMs >= LOCK_INITIALIZATION_GRACE_MS;
  } catch {
    return false;
  }
}

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child.length > 0 && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function removeObservedStaleLock(lockDir, observedOwner) {
  const currentOwner = readLockOwner(lockDir);
  if (!sameLockOwner(observedOwner, currentOwner)) return false;
  rmSync(lockDir, { recursive: true, force: true });
  return true;
}

function acquireCycleLock() {
  if (allowConcurrent) return () => ({ released: true, skipped: true });
  const lockDir = resolve(lockPath ?? resolve(runHistoryDir, ".live-cycle.lock"));
  if (lockDir === runDir || pathWithin(runDir, lockDir)) {
    throw new Error("cycle lock path must be outside the run directory");
  }
  mkdirSync(dirname(lockDir), { recursive: true });
  while (true) {
    try {
      mkdirSync(lockDir, { recursive: false });
      const owner = {
        token: randomUUID(),
        pid: process.pid,
        ppid: process.ppid,
        label,
        backend,
        runDir,
        startedAt: cycleStartedAt.toISOString(),
      };
      try {
        writeFileSync(resolve(lockDir, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { flag: "wx" });
      } catch (error) {
        rmSync(lockDir, { recursive: true, force: true });
        throw error;
      }
      let releaseResult;
      return () => {
        if (releaseResult !== undefined) return releaseResult;
        const currentOwner = readLockOwner(lockDir);
        if (!sameLockOwner(owner, currentOwner)) {
          releaseResult = {
            released: false,
            reason: "lock-ownership-lost",
            path: lockDir,
            owner: publicLockOwner(currentOwner),
          };
          return releaseResult;
        }
        rmSync(lockDir, { recursive: true, force: true });
        releaseResult = { released: true, path: lockDir };
        return releaseResult;
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const owner = readLockOwner(lockDir);
      const ownerPid = Number(owner.pid);
      const stale = Number.isInteger(ownerPid) && ownerPid > 0
        ? !pidAlive(ownerPid)
        : lockInitializationExpired(lockDir);
      if (stale && removeObservedStaleLock(lockDir, owner)) {
        continue;
      }
      const output = {
        label,
        runDir,
        backend,
        corpusPath,
        seed,
        count,
        selectedSpecPath,
        status: "blocked-concurrent-run",
        campaign: cycleCampaignState(),
        lock: {
          path: lockDir,
          owner: publicLockOwner(owner),
        },
        next: "Wait for the active live cycle to finish, stop the stale owner process if it is unwanted, or rerun with --allow-concurrent / TUI_SIM_ALLOW_CONCURRENT=1 for an intentional parallel experiment.",
      };
      writeCycleArtifact(output);
      process.exit(1);
    }
  }
}

if (
  resolvedCampaignDatabasePath !== undefined &&
  (resolvedCampaignDatabasePath === runDir || pathWithin(runDir, resolvedCampaignDatabasePath))
) {
  throw new Error("campaign database path must be outside the run directory");
}

const releaseCycleLock = acquireCycleLock();
function checkedReleaseCycleLock() {
  const released = releaseCycleLock();
  if (released.released !== true) {
    process.stderr.write(`cycle lock release refused: ${released.reason ?? "unknown error"}\n`);
    if (process.exitCode === undefined || process.exitCode === 0) process.exitCode = 1;
  }
  return released;
}

let activeChild;
process.once("exit", checkedReleaseCycleLock);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    activeChild?.kill(signal);
    checkedReleaseCycleLock();
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}

mkdirSync(runDir, { recursive: true });
mkdirSync(dirname(privateSelectedSpecPath), { recursive: true, mode: 0o700 });
rmSync(selectedSpecPath, { force: true });
rmSync(privateSelectedSpecPath, { force: true });

function parseJsonOutput(stdout, stderr, fallback) {
  const text = (stdout || "").trim();
  if (text.length === 0) return { ...fallback };
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines.slice(i).join("\n"));
      } catch {
        // Try the next earlier line as the start of the JSON object.
      }
    }
    return {
      ...fallback,
      parseError: {
        stdout: byteContentIdentity(stdout),
        stderr: byteContentIdentity(stderr),
      },
    };
  }
}

function spawnCaptured(command, childArgs, options = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, childArgs, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolvePromise({ status: null, signal: null, error, stdout: "", stderr: "" });
      return;
    }

    activeChild = child;
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let childError;
    const collect = (target) => (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_CAPTURED_CHILD_OUTPUT_BYTES) {
        if (childError === undefined) {
          childError = Object.assign(
            new Error(`child output exceeded ${MAX_CAPTURED_CHILD_OUTPUT_BYTES} bytes`),
            { code: "MAX_CHILD_OUTPUT" },
          );
        }
        child.kill("SIGKILL");
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.once("error", (error) => {
      childError = error;
    });
    child.once("close", (status, signal) => {
      if (activeChild === child) activeChild = undefined;
      resolvePromise({ status, signal, error: childError, stdout, stderr });
    });
  });
}

function batchSummary(results) {
  const reasons = {};
  let uiOk = 0;
  let taskOk = 0;
  for (const result of results ?? []) {
    if (result.summary?.uiOk === true) uiOk++;
    if (result.summary?.taskOk === true) taskOk++;
    const reason = result.summary?.reason ?? "unknown";
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    total: Array.isArray(results) ? results.length : 0,
    uiOk,
    taskOk,
    reasons,
  };
}

function cycleCampaignState(overrides = {}) {
  return {
    kind: CYCLE_CAMPAIGN_STATE_KIND,
    selected: false,
    setup_failed: false,
    preflight_failed: false,
    provider_attempted: false,
    executed: false,
    evaluator_ran: false,
    accepted: false,
    retryable: true,
    deferred: true,
    ...overrides,
  };
}

function aggregateCycleCampaign(selected, results) {
  const taskStates = (Array.isArray(results) ? results : [])
    .map((result) => result?.campaign)
    .filter((campaign) => campaign !== null && typeof campaign === "object");
  const count = (key) => taskStates.filter((campaign) => campaign[key] === true).length;
  const selectedCount = Array.isArray(selected) ? selected.length : 0;
  const acceptedCount = count("accepted");
  const accepted = selectedCount > 0 && acceptedCount === selectedCount;
  return cycleCampaignState({
    selected: selectedCount > 0,
    setup_failed: count("setup_failed") > 0,
    preflight_failed: count("preflight_failed") > 0,
    provider_attempted: count("provider_attempted") > 0,
    executed: count("executed") > 0,
    evaluator_ran: count("evaluator_ran") > 0,
    accepted,
    retryable: !accepted,
    deferred: !accepted,
    counts: {
      selected: selectedCount,
      setup_failed: count("setup_failed"),
      preflight_failed: count("preflight_failed"),
      provider_attempted: count("provider_attempted"),
      executed: count("executed"),
      evaluator_ran: count("evaluator_ran"),
      accepted: acceptedCount,
    },
  });
}

function withTimeoutOverride(spec) {
  if (taskTimeout === undefined || !Array.isArray(spec)) {
    return spec;
  }
  return spec.map((task) => ({ ...task, timeout: taskTimeout }));
}

function taskSites(task) {
  return [...new Set([
    ...(Array.isArray(task?.sites) ? task.sites : [task?.sites]),
    ...(Array.isArray(task?.webarena?.sourceTask?.sites) ? task.webarena.sourceTask.sites : []),
    ...(Array.isArray(task?.webarena?.source_task?.sites) ? task.webarena.source_task.sites : []),
  ].filter(Boolean).map((site) => String(site).trim().toLowerCase()).filter(Boolean))];
}

function campaignTaskIsRunnable(task) {
  if (task?.family !== "webarena") return true;
  const evaluatorSupport = webArenaOfficialEvaluatorSupport(task);
  if (!evaluatorSupport.supported) return false;
  const sites = taskSites(task);
  if (sites.length !== 1) return false;
  if (
    Array.isArray(evaluatorSupport.requiredFactorySites) &&
    !evaluatorSupport.requiredFactorySites.includes(sites[0])
  ) {
    return false;
  }
  try {
    const factoryArgv = parseWebArenaFactoryArgv(process.env);
    if (
      factoryArgv.length !== 2 ||
      factoryArgv[0] !== process.execPath ||
      factoryArgv[1] !== BUILTIN_WEBARENA_FACTORY
    ) {
      return false;
    }
    getWebArenaSiteDefinition(sites[0], process.env);
    return true;
  } catch {
    return false;
  }
}

function selectedTaskTimeout(task) {
  if (task.timeout || task.timeoutMs) return Number(task.timeout ?? task.timeoutMs);
  if (task.longRunning) return 230_000;
  if (task.category === "render") return 90_000;
  if (task.category === "tool-call") return 150_000;
  return 180_000;
}

function campaignTaskFromClaim(claim) {
  const task = {
    ...claim.task,
    timeout: selectedTaskTimeout(claim.task),
    fingerprints: {
      materialFingerprintAlgorithm: claim.materialFingerprintAlgorithm,
      materialTaskSha256: claim.materialTaskSha256,
      sourceCorpusSha256: claim.sourceCorpusSha256,
    },
  };
  if (materialTaskFingerprint(task) !== claim.materialTaskSha256) {
    throw new Error(`campaign claim payload drifted for task ${String(claim.taskId ?? "unknown")}`);
  }
  return task;
}

function claimFingerprintKey(claim) {
  return [
    claim.materialFingerprintAlgorithm,
    claim.materialTaskSha256,
    claim.sourceCorpusSha256,
  ].join(":");
}

let campaignRuntime;

function publicCampaignLedgerState(overrides = {}) {
  if (campaignRuntime === undefined || campaignRuntime.closed) return undefined;
  const summary = campaignRuntime.ledger.summary(campaignRuntime.sourceCorpusSha256);
  return {
    kind: CYCLE_CAMPAIGN_LEDGER_KIND,
    sourceCorpusSha256: summary.sourceCorpusSha256,
    materialFingerprintAlgorithm: summary.materialFingerprintAlgorithm,
    taskCount: summary.taskCount,
    exactBatchSize: CAMPAIGN_BATCH_SIZE,
    states: summary.states,
    eligibleTasks: summary.eligibleTasks,
    activeLeases: summary.activeLeases,
    evidenceReceipts: summary.evidenceReceipts,
    ...overrides,
  };
}

function releaseCampaignClaims(reason) {
  const released = { released: 0, fenced: 0, errors: 0 };
  if (campaignRuntime === undefined || campaignRuntime.closed) return released;
  for (const [fingerprint, claim] of campaignRuntime.activeClaims) {
    let terminal = false;
    try {
      campaignRuntime.ledger.releaseLease(claim, {
        nowMs: Date.now(),
        reason,
        details: { label },
      });
      released.released += 1;
      terminal = true;
    } catch (error) {
      if (error instanceof LeaseFenceError) {
        released.fenced += 1;
        terminal = true;
      } else released.errors += 1;
    }
    if (terminal) campaignRuntime.activeClaims.delete(fingerprint);
  }
  return released;
}

function closeCampaignRuntime(reason = "cycle-process-exit") {
  if (campaignRuntime === undefined || campaignRuntime.closed) return;
  releaseCampaignClaims(reason);
  campaignRuntime.ledger.close();
  campaignRuntime.closed = true;
}

function startCampaignExecutions() {
  if (campaignRuntime === undefined) return;
  for (const [fingerprint, claim] of campaignRuntime.activeClaims) {
    campaignRuntime.activeClaims.set(
      fingerprint,
      campaignRuntime.ledger.startExecution(claim, { nowMs: Date.now() }),
    );
  }
}

function startCampaignHeartbeat() {
  if (campaignRuntime === undefined) return () => {};
  const intervalMs = Math.max(1, Math.min(60_000, Math.floor(campaignRuntime.leaseMs / 3)));
  const timer = setInterval(() => {
    for (const [fingerprint, claim] of campaignRuntime.activeClaims) {
      try {
        campaignRuntime.activeClaims.set(
          fingerprint,
          campaignRuntime.ledger.heartbeatTask(claim, {
            nowMs: Date.now(),
            leaseMs: campaignRuntime.leaseMs,
          }),
        );
      } catch (error) {
        if (error instanceof LeaseFenceError) {
          campaignRuntime.activeClaims.delete(fingerprint);
          campaignRuntime.heartbeatFenced += 1;
        } else {
          campaignRuntime.heartbeatErrors += 1;
        }
      }
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function durablePrivateResults() {
  const privateResultPath = resolve(runDir, ".private", "result.json");
  if (!existsSync(privateResultPath)) return { path: privateResultPath, byFingerprint: new Map() };
  let privateResult;
  try {
    privateResult = JSON.parse(readFileSync(privateResultPath, "utf8"));
  } catch {
    return { path: privateResultPath, byFingerprint: new Map(), invalid: true };
  }
  const byFingerprint = new Map();
  const duplicates = new Set();
  for (const result of Array.isArray(privateResult?.results) ? privateResult.results : []) {
    const fingerprint = durableCampaignResultFingerprint(result, privateResultPath);
    if (fingerprint === undefined) continue;
    const evidence = verifiedRawPtyEvidence(result, privateResultPath);
    if (evidence === undefined) continue;
    if (byFingerprint.has(fingerprint)) {
      byFingerprint.delete(fingerprint);
      duplicates.add(fingerprint);
      continue;
    }
    if (!duplicates.has(fingerprint)) byFingerprint.set(fingerprint, { evidence, result });
  }
  return { path: privateResultPath, byFingerprint, duplicates: duplicates.size };
}

function settleCampaignExecutions(batch, batchProcessSucceeded) {
  if (campaignRuntime === undefined) return undefined;
  const durable = durablePrivateResults();
  const publicResults = new Map();
  for (const result of Array.isArray(batch?.results) ? batch.results : []) {
    const fingerprint = campaignFingerprintKey(result);
    if (fingerprint !== undefined && !publicResults.has(fingerprint)) {
      publicResults.set(fingerprint, result);
    }
  }
  const settlement = {
    claimed: campaignRuntime.claimedCount,
    completed: 0,
    deferred: 0,
    fenced: campaignRuntime.heartbeatFenced,
    errors: campaignRuntime.heartbeatErrors,
    privateReceiptSet: durable.byFingerprint.size,
    duplicatePrivateReceipts: durable.duplicates ?? 0,
  };
  for (const [fingerprint, claim] of campaignRuntime.activeClaims) {
    const accepted = durable.byFingerprint.get(fingerprint);
    const nowMs = Date.now();
    let terminal = false;
    try {
      if (accepted !== undefined) {
        campaignRuntime.ledger.completeExecution(claim, {
          nowMs,
          evidence: {
            path: accepted.evidence.path,
            sha256: accepted.evidence.sha256,
            metadata: {
              kind: "omega-tui-pty-cycle-evidence/v1",
              label,
              taskId: claim.taskId,
            },
          },
        });
        settlement.completed += 1;
        terminal = true;
      } else {
        const publicResult = publicResults.get(fingerprint);
        campaignRuntime.ledger.deferTask(claim, {
          nowMs,
          nextEligibleAtMs: nowMs,
          reason: batchProcessSucceeded
            ? `cycle-${publicResult?.campaign?.failure_kind ?? "private-receipt-unverified"}`
            : "cycle-batch-process-failed",
          details: {
            label,
            batchStatus: batch?.status ?? null,
            publicAccepted: publicResult?.campaign?.accepted === true,
          },
        });
        settlement.deferred += 1;
        terminal = true;
      }
    } catch (error) {
      if (error instanceof LeaseFenceError) {
        settlement.fenced += 1;
        terminal = true;
      } else settlement.errors += 1;
    }
    if (terminal) campaignRuntime.activeClaims.delete(fingerprint);
  }
  const settlementRelease = releaseCampaignClaims("cycle-settlement-error");
  settlement.releasedAfterError = settlementRelease.released;
  settlement.fenced += settlementRelease.fenced;
  settlement.errors += settlementRelease.errors;
  campaignRuntime.settlement = settlement;
  return settlement;
}

process.once("exit", () => closeCampaignRuntime());

let privateSelected;
if (specPath !== undefined) {
  privateSelected = parseJsonOutput(readFileSync(resolve(specPath), "utf8"), "", { specError: "failed to parse provided spec" });
  privateSelected = withTimeoutOverride(privateSelected);
} else {
  if (count !== CAMPAIGN_BATCH_SIZE) {
    writeCycleArtifact({
      label,
      runDir,
      backend,
      corpusPath,
      seed,
      count,
      status: "invalid-campaign-batch-size",
      campaign: cycleCampaignState(),
      next: `Automatic campaign cycles claim exactly ${CAMPAIGN_BATCH_SIZE} tasks; use --spec for an ad hoc batch.`,
    });
    process.exit(1);
  }
  mkdirSync(dirname(resolvedCampaignDatabasePath), { recursive: true, mode: 0o700 });
  const ledger = new CampaignLedger(resolvedCampaignDatabasePath);
  const initialized = ledger.initializeCorpus(corpusPath);
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8"));
  const excludedMaterialTaskSha256s = corpus
    .filter((task) => (
      taskSites(task).some((site) => excludedSites.has(site)) ||
      (requireRunnableCampaign && !campaignTaskIsRunnable(task))
    ))
    .map(materialTaskFingerprint);
  const claims = ledger.claimBatchOfFour({
    sourceCorpusSha256: initialized.sourceCorpusSha256,
    owner: `run-cycle-${process.pid}-${randomUUID()}`,
    providerKey: backend,
    leaseMs: campaignLeaseMs,
    excludedMaterialTaskSha256s,
  });
  campaignRuntime = {
    ledger,
    sourceCorpusSha256: initialized.sourceCorpusSha256,
    leaseMs: campaignLeaseMs,
    claimedCount: claims.length,
    activeClaims: new Map(claims.map((claim) => [claimFingerprintKey(claim), claim])),
    heartbeatFenced: 0,
    heartbeatErrors: 0,
    closed: false,
  };
  if (claims.length !== CAMPAIGN_BATCH_SIZE) {
    const campaignLedger = publicCampaignLedgerState();
    const output = {
      label,
      runDir,
      backend,
      corpusPath,
      seed,
      count,
      status: campaignLedger.states.executed === campaignLedger.taskCount
        ? "campaign-completed"
        : "campaign-claim-unavailable",
      campaign: cycleCampaignState(campaignLedger.states.executed === campaignLedger.taskCount
        ? { executed: true, accepted: true, retryable: false, deferred: false }
        : {}),
      campaignLedger,
      next: campaignLedger.states.executed === campaignLedger.taskCount
        ? "The corpus campaign is complete."
        : `Wait for active leases or make at least ${CAMPAIGN_BATCH_SIZE} retryable tasks eligible.`,
    };
    writeCycleArtifact(output);
    closeCampaignRuntime("campaign-claim-unavailable");
    process.exit(campaignLedger.states.executed === campaignLedger.taskCount ? 0 : 1);
  }
  privateSelected = withTimeoutOverride(claims.map(campaignTaskFromClaim));
}
const excludedSelections = Array.isArray(privateSelected)
  ? privateSelected.filter((task) => taskSites(task).some((site) => excludedSites.has(site)))
  : [];
if (excludedSelections.length > 0) {
  const campaignClaimRelease = releaseCampaignClaims("excluded-site-in-spec");
  const campaignLedger = publicCampaignLedgerState();
  writeCycleArtifact({
    label,
    runDir,
    backend,
    corpusPath,
    seed,
    count,
    status: "excluded-site-in-spec",
    campaign: cycleCampaignState({ selected: true }),
    ...(campaignLedger !== undefined ? { campaignLedger, campaignClaimRelease } : {}),
    excludedSites: [...excludedSites].sort(),
    excludedTaskIds: excludedSelections.map((task) => task.id),
    next: "Remove the excluded-site tasks from the explicit spec or change the explicit exclusion list.",
  });
  process.exit(1);
}
const selected = publicSelectedBatch(privateSelected);
writeFileSync(privateSelectedSpecPath, `${JSON.stringify(privateSelected, null, 2)}\n`, { mode: 0o600 });
writeFileSync(selectedSpecPath, `${JSON.stringify(selected, null, 2)}\n`);

let readiness;
if (!noReadiness) {
  const readinessRun = spawnSync("node", [
    resolve(here, "live-batch-readiness.mjs"),
    "--json",
    "--runs-dir",
    runHistoryDir,
    "--corpus",
    corpusPath,
    "--spec",
    privateSelectedSpecPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
    "--backend",
    backend,
    "--label",
    label,
    ...cycleTaskTimeoutArgs(taskTimeout),
    ...(excludedSites.size > 0 ? ["--exclude-sites", [...excludedSites].sort().join(",")] : []),
  ], {
    cwd: here,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  readiness = parseJsonOutput(readinessRun.stdout, readinessRun.stderr, {
    status: "error",
    canRunLiveBatch: false,
    process: {
      status: readinessRun.status,
      signal: readinessRun.signal,
      errorCode: readinessRun.error?.code,
      stderr: byteContentIdentity(readinessRun.stderr),
    },
  });
  readiness = {
    ...readiness,
    specPath: selectedSpecPath,
    nextBatch: selected,
  };
  if (readinessRun.status !== 0 || readinessRun.error !== undefined || readiness.canRunLiveBatch !== true) {
    const campaignClaimRelease = releaseCampaignClaims("aborted-readiness");
    const campaignLedger = publicCampaignLedgerState();
    const output = {
      label,
      runDir,
      backend,
      corpusPath,
      seed,
      count,
      selectedSpecPath,
      ...(taskTimeout !== undefined ? { taskTimeout } : {}),
      status: "aborted-readiness",
      campaign: cycleCampaignState({ selected: true }),
      ...(campaignLedger !== undefined ? { campaignLedger, campaignClaimRelease } : {}),
      selected,
      readiness,
      next: readiness.nextAction ?? "Resolve the selected batch environment/provider blockers, then rerun. Use --no-readiness only for an intentional offline/control harness run.",
    };
    writeCycleArtifact(output);
    process.exit(1);
  }
}

let preflight;
let preflightExecution;
if (!noPreflight) {
  const preflightRun = spawnSync("node", [
    resolve(here, "preflight-backend.mjs"),
    backend,
    "--label",
    `${label}-preflight`,
    "--out-dir",
    resolve(runDir, "preflight"),
    ...preflightTimeoutArgs(taskTimeout),
    ...(extraOmegaArgs.length > 0 ? ["--", ...extraOmegaArgs] : []),
  ], {
    cwd: here,
    env: { ...process.env, TUI_SIM_BACKEND: backend, ...harnessProviderRetryEnv(backend, process.env) },
    encoding: "utf8",
  });
  preflight = parseJsonOutput(preflightRun.stdout, preflightRun.stderr, {
    ok: false,
    status: preflightRun.status,
    signal: preflightRun.signal,
    errorCode: preflightRun.error?.code,
    stderr: byteContentIdentity(preflightRun.stderr),
  });
  preflightExecution = {
    status: preflightRun.status,
    signal: preflightRun.signal,
    errorCode: preflightRun.error?.code,
    stderr: byteContentIdentity(preflightRun.stderr),
  };
  const preflightFailed = preflightRun.status !== 0 || preflightRun.error !== undefined || preflight.ok !== true;
  if (preflightFailed && !force) {
    const campaignClaimRelease = releaseCampaignClaims("aborted-preflight");
    const campaignLedger = publicCampaignLedgerState();
    const output = {
      label,
      runDir,
      backend,
      corpusPath,
      seed,
      count,
      selectedSpecPath,
      ...(taskTimeout !== undefined ? { taskTimeout } : {}),
      ...(skipAttempted ? { skipAttempted: true, runsDir: runHistoryDir } : {}),
      status: "aborted-preflight",
      campaign: cycleCampaignState({
        selected: true,
        preflight_failed: true,
      }),
      ...(campaignLedger !== undefined ? { campaignLedger, campaignClaimRelease } : {}),
      selected,
      preflight,
      preflightExecution,
      next: "Fix provider credentials or rerun with --force to capture the expected failure across the full batch.",
    };
    writeCycleArtifact(output);
    process.exit(1);
  }
}

try {
  startCampaignExecutions();
} catch (error) {
  const campaignClaimRelease = releaseCampaignClaims("campaign-execution-start-failed");
  const campaignLedger = publicCampaignLedgerState();
  writeCycleArtifact({
    label,
    runDir,
    backend,
    corpusPath,
    seed,
    count,
    selectedSpecPath,
    status: "campaign-execution-start-failed",
    campaign: cycleCampaignState({ selected: true }),
    selected,
    ...(campaignLedger !== undefined ? { campaignLedger, campaignClaimRelease } : {}),
    error: {
      name: error instanceof Error ? error.name : "Error",
      code: error?.code,
    },
  });
  closeCampaignRuntime("campaign-execution-start-failed");
  process.exit(1);
}

const stopCampaignHeartbeat = startCampaignHeartbeat();
const batchRun = await spawnCaptured("node", [resolve(here, "batch-drive.mjs"), privateSelectedSpecPath, label, ...extraOmegaArgs], {
  cwd: here,
  env: {
    ...process.env,
    TUI_SIM_BACKEND: backend,
    TUI_SIM_RUN_DIR: runDir,
    TUI_SIM_RUNS_DIR: runHistoryDir,
    ...harnessProviderRetryEnv(backend, process.env),
  },
});
stopCampaignHeartbeat();
const batch = parseJsonOutput(batchRun.stdout, batchRun.stderr, {
  label,
  runDir,
  results: [],
  status: batchRun.status,
  signal: batchRun.signal,
  errorCode: batchRun.error?.code,
  stderr: byteContentIdentity(batchRun.stderr),
});
const batchExecution = {
  status: batchRun.status,
  signal: batchRun.signal,
  errorCode: batchRun.error?.code,
  stderr: byteContentIdentity(batchRun.stderr),
};
const batchProcessSucceeded = batchRun.status === 0 && batchRun.error === undefined;
const campaignSettlement = settleCampaignExecutions(batch, batchProcessSucceeded);
const batchCompleted = batchProcessSucceeded && batch?.status === "completed";
const preflightFailed = preflight !== undefined && (
  preflightExecution?.status !== 0 ||
  preflightExecution?.errorCode !== undefined ||
  preflight?.ok !== true
);
const ledgerCompleted = campaignSettlement === undefined || (
  campaignSettlement.claimed === CAMPAIGN_BATCH_SIZE &&
  campaignSettlement.completed === CAMPAIGN_BATCH_SIZE &&
  campaignSettlement.deferred === 0 &&
  campaignSettlement.fenced === 0 &&
  campaignSettlement.errors === 0
);
const cycleCompleted = batchCompleted && !preflightFailed && ledgerCompleted;
const aggregatedCampaign = {
  ...aggregateCycleCampaign(selected, batch?.results),
  preflight_failed: preflightFailed,
};
const campaign = cycleCompleted
  ? aggregatedCampaign
  : {
      ...aggregatedCampaign,
      accepted: false,
      retryable: true,
      deferred: true,
    };
let cycleStatus;
if (!batchProcessSucceeded) cycleStatus = "batch-failed";
else if (preflightFailed) cycleStatus = "preflight-failed-after-force";
else if (batch?.status === "deferred") cycleStatus = "deferred";
else if (batchCompleted && !ledgerCompleted) cycleStatus = "ledger-incomplete";
else if (batchCompleted) cycleStatus = "completed";
else cycleStatus = "batch-incomplete";
const campaignLedger = publicCampaignLedgerState();
const output = {
  label,
  runDir,
  backend,
  corpusPath,
  seed,
  count,
  selectedSpecPath,
  ...(taskTimeout !== undefined ? { taskTimeout } : {}),
  ...(excludedSites.size > 0 ? { excludedSites: [...excludedSites].sort() } : {}),
  ...(skipAttempted ? { skipAttempted: true, runsDir: runHistoryDir } : {}),
  status: cycleStatus,
  campaign,
  ...(campaignLedger !== undefined ? { campaignLedger, campaignSettlement } : {}),
  selected,
  ...(readiness !== undefined ? { readiness } : {}),
  ...(preflight !== undefined ? { preflight } : {}),
  ...(preflightExecution !== undefined ? { preflightExecution } : {}),
  batch,
  batchExecution,
  summary: batchSummary(batch.results),
};
writeCycleArtifact(output);
closeCampaignRuntime("cycle-finished");
if (!cycleCompleted) process.exitCode = 1;
