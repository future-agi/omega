import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAMPAIGN_BATCH_SIZE,
  CampaignLedger,
  LeaseFenceError,
  normalizeShardSet,
  parseShardSet,
  shardsForWorker,
} from "./campaign-ledger.mjs";

export const TASK_RUNNER_PROTOCOL = "omega-tui-campaign-task/v1";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNonEmptyText(value, label) {
  const text = String(value ?? "").trim();
  if (text.length === 0) throw new TypeError(`${label} must be non-empty`);
  return text;
}

function assertInteger(value, label, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new TypeError(`${label} must be a safe integer from ${min} through ${max}`);
  }
  return number;
}

function errorDetails(error) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
    };
  }
  return { name: "Error", message: String(error) };
}

function parseRunnerOutput(stdout, stderr) {
  const text = stdout.trim();
  if (text.length === 0) {
    throw new Error(`task runner returned no JSON${stderr.trim().length === 0 ? "" : `: ${stderr.trim().slice(-2_000)}`}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        // A runner may log before emitting its final one-line JSON result.
      }
    }
  }
  throw new Error(`task runner stdout did not contain a JSON result: ${text.slice(-2_000)}`);
}

function spawnedRunnerEnvelope(context) {
  const { claim } = context;
  return {
    protocol: TASK_RUNNER_PROTOCOL,
    campaign: {
      sourceCorpusSha256: claim.sourceCorpusSha256,
      materialFingerprintAlgorithm: claim.materialFingerprintAlgorithm,
    },
    claim: {
      materialTaskSha256: claim.materialTaskSha256,
      corpusIndex: claim.corpusIndex,
      taskId: claim.taskId,
      logicalShard: claim.logicalShard,
      attempts: claim.attempts,
      lease: claim.lease,
    },
    task: context.task,
  };
}

export function createSpawnedTaskRunner(options = {}) {
  const command = assertNonEmptyText(options.command, "runner command");
  const args = Array.isArray(options.args) ? options.args.map(String) : [];
  const cwd = options.cwd === undefined ? process.cwd() : resolve(String(options.cwd));
  const env = options.env === undefined ? process.env : { ...process.env, ...options.env };
  const maxOutputBytes = assertInteger(options.maxOutputBytes ?? 2 * 1024 * 1024, "maxOutputBytes", {
    min: 1,
  });
  const timeoutMs = options.timeoutMs === undefined
    ? null
    : assertInteger(options.timeoutMs, "runner timeoutMs", { min: 1 });

  return async function spawnedTaskRunner(context) {
    return await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let outputBytes = 0;
      let settled = false;
      let timer;

      const finish = (operation) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        context.signal?.removeEventListener("abort", abort);
        operation();
      };
      const abort = () => {
        child.kill("SIGTERM");
        finish(() => rejectPromise(new Error("task runner aborted")));
      };
      const collect = (target) => (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) {
          child.kill("SIGKILL");
          finish(() => rejectPromise(new Error(`task runner output exceeded ${maxOutputBytes} bytes`)));
          return;
        }
        if (target === "stdout") stdout += chunk.toString("utf8");
        else stderr += chunk.toString("utf8");
      };

      child.stdout.on("data", collect("stdout"));
      child.stderr.on("data", collect("stderr"));
      child.once("error", (error) => finish(() => rejectPromise(error)));
      child.once("close", (code, signal) => {
        finish(() => {
          if (code !== 0) {
            const detail = stderr.trim().slice(-2_000);
            rejectPromise(new Error(
              `task runner exited with ${code === null ? `signal ${signal}` : `code ${code}`}${detail.length === 0 ? "" : `: ${detail}`}`,
            ));
            return;
          }
          try {
            const result = parseRunnerOutput(stdout, stderr);
            if (!isRecord(result)) throw new TypeError("task runner result must be a JSON object");
            resolvePromise(result);
          } catch (error) {
            rejectPromise(error);
          }
        });
      });

      if (context.signal?.aborted) {
        abort();
        return;
      }
      context.signal?.addEventListener("abort", abort, { once: true });
      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          child.kill("SIGTERM");
          finish(() => rejectPromise(new Error(`task runner timed out after ${timeoutMs}ms`)));
        }, timeoutMs);
        timer.unref?.();
      }
      child.stdin.on("error", (error) => finish(() => rejectPromise(error)));
      child.stdin.end(`${JSON.stringify(spawnedRunnerEnvelope(context))}\n`);
    });
  };
}

function retryDelay(options, claim, error) {
  const configured = options.retryDelayMs ?? 30_000;
  const value = typeof configured === "function"
    ? configured({ claim, error, executionAttempt: claim.attempts.executions })
    : configured;
  return assertInteger(value, "retryDelayMs", { min: 0 });
}

function nextEligibleAt(result, nowMs, fallbackDelayMs) {
  if (result.nextEligibleAtMs !== undefined) {
    return assertInteger(result.nextEligibleAtMs, "runner nextEligibleAtMs", { min: 0 });
  }
  const delay = result.retryAfterMs === undefined
    ? fallbackDelayMs
    : assertInteger(result.retryAfterMs, "runner retryAfterMs", { min: 0 });
  return assertInteger(nowMs + delay, "next eligible time", { min: nowMs });
}

function providerCooldown(result, nowMs) {
  if (result.providerCooldown === undefined || result.providerCooldown === null) return null;
  if (!isRecord(result.providerCooldown)) throw new TypeError("runner providerCooldown must be a JSON object");
  const input = result.providerCooldown;
  const untilMs = input.untilMs === undefined
    ? nowMs + assertInteger(input.retryAfterMs, "provider cooldown retryAfterMs", { min: 0 })
    : assertInteger(input.untilMs, "provider cooldown untilMs", { min: 0 });
  return {
    untilMs,
    ...(input.providerKey === undefined ? {} : { providerKey: String(input.providerKey) }),
    ...(input.reason === undefined ? {} : { reason: String(input.reason) }),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  };
}

export async function executeClaim(options = {}) {
  const ledger = options.ledger;
  if (!(ledger instanceof CampaignLedger)) throw new TypeError("ledger must be a CampaignLedger");
  if (!isRecord(options.claim)) throw new TypeError("claim must be a campaign claim");
  if (typeof options.runner !== "function") throw new TypeError("runner must be a function");
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const signal = options.signal;
  let claim;
  try {
    claim = ledger.startExecution(options.claim, { nowMs: clock() });
  } catch (error) {
    if (error instanceof LeaseFenceError) {
      return {
        materialTaskSha256: options.claim.materialTaskSha256,
        taskId: options.claim.taskId,
        status: "fenced",
        phase: "start",
      };
    }
    throw error;
  }

  const heartbeat = () => {
    claim = ledger.heartbeatTask(claim, {
      nowMs: clock(),
      leaseMs: options.leaseMs,
    });
    return claim;
  };

  let result;
  let runnerError;
  try {
    result = await options.runner({
      task: claim.task,
      claim,
      heartbeat,
      signal,
    });
    if (!isRecord(result)) throw new TypeError("runner result must be a JSON object");
  } catch (error) {
    runnerError = error;
  }

  const transitionNowMs = clock();
  try {
    if (runnerError !== undefined) {
      const delay = retryDelay(options, claim, runnerError);
      const deferred = ledger.deferTask(claim, {
        nowMs: transitionNowMs,
        nextEligibleAtMs: transitionNowMs + delay,
        reason: "runner-error",
        details: errorDetails(runnerError),
      });
      return {
        materialTaskSha256: claim.materialTaskSha256,
        taskId: claim.taskId,
        status: "deferred",
        nextEligibleAtMs: deferred.nextEligibleAtMs,
        runnerError: errorDetails(runnerError),
      };
    }

    if (result.status === "executed") {
      const completed = ledger.completeExecution(claim, {
        nowMs: transitionNowMs,
        evidence: result.evidence,
      });
      return {
        materialTaskSha256: claim.materialTaskSha256,
        taskId: claim.taskId,
        status: "executed",
        evidence: completed.evidence,
      };
    }

    if (result.status === "deferred") {
      const fallbackDelayMs = retryDelay(options, claim, null);
      const deferred = ledger.deferTask(claim, {
        nowMs: transitionNowMs,
        nextEligibleAtMs: nextEligibleAt(result, transitionNowMs, fallbackDelayMs),
        reason: result.reason ?? "runner-deferred",
        details: result.details,
        providerCooldown: providerCooldown(result, transitionNowMs),
      });
      return {
        materialTaskSha256: claim.materialTaskSha256,
        taskId: claim.taskId,
        status: "deferred",
        nextEligibleAtMs: deferred.nextEligibleAtMs,
        providerCooldown: deferred.providerCooldown,
      };
    }

    if (result.status === "blocked_setup") {
      ledger.blockSetup(claim, {
        nowMs: transitionNowMs,
        reason: result.reason ?? "runner-blocked-setup",
        details: result.details,
      });
      return {
        materialTaskSha256: claim.materialTaskSha256,
        taskId: claim.taskId,
        status: "blocked_setup",
      };
    }

    throw new TypeError(`unsupported runner status: ${String(result.status)}`);
  } catch (error) {
    if (error instanceof LeaseFenceError) {
      return {
        materialTaskSha256: claim.materialTaskSha256,
        taskId: claim.taskId,
        status: "fenced",
        phase: "completion",
        ...(runnerError === undefined ? {} : { runnerError: errorDetails(runnerError) }),
      };
    }
    if (result !== undefined && error instanceof TypeError) {
      try {
        const delay = retryDelay(options, claim, error);
        const deferred = ledger.deferTask(claim, {
          nowMs: transitionNowMs,
          nextEligibleAtMs: transitionNowMs + delay,
          reason: "invalid-runner-result",
          details: errorDetails(error),
        });
        return {
          materialTaskSha256: claim.materialTaskSha256,
          taskId: claim.taskId,
          status: "deferred",
          nextEligibleAtMs: deferred.nextEligibleAtMs,
          runnerError: errorDetails(error),
        };
      } catch (deferError) {
        if (deferError instanceof LeaseFenceError) {
          return {
            materialTaskSha256: claim.materialTaskSha256,
            taskId: claim.taskId,
            status: "fenced",
            phase: "invalid-result",
          };
        }
        throw deferError;
      }
    }
    throw error;
  }
}

function abortableSleep(ms, signal) {
  if (ms === 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(finish, ms);
    const abort = () => finish();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function incrementResult(stats, result) {
  stats.results.push(result);
  if (result.status === "executed") stats.executed += 1;
  else if (result.status === "deferred") stats.deferred += 1;
  else if (result.status === "blocked_setup") stats.blockedSetup += 1;
  else if (result.status === "fenced") stats.fenced += 1;
  if (result.runnerError !== undefined) stats.runnerErrors += 1;
}

export async function runCampaignWorker(options = {}) {
  const ledger = options.ledger;
  if (!(ledger instanceof CampaignLedger)) throw new TypeError("ledger must be a CampaignLedger");
  const sourceCorpusSha256 = assertNonEmptyText(options.sourceCorpusSha256, "sourceCorpusSha256");
  const owner = assertNonEmptyText(options.owner, "owner");
  if (typeof options.runner !== "function") throw new TypeError("runner must be a function");
  const providerKey = options.providerKey === undefined || options.providerKey === null
    ? undefined
    : assertNonEmptyText(options.providerKey, "providerKey");
  const shards = normalizeShardSet(options.shards);
  const claimSize = assertInteger(options.claimSize ?? 1, "claimSize", { min: 1, max: CAMPAIGN_BATCH_SIZE });
  if (claimSize !== 1 && claimSize !== CAMPAIGN_BATCH_SIZE) {
    throw new TypeError(`claimSize must be 1 or ${CAMPAIGN_BATCH_SIZE}`);
  }
  const leaseMs = assertInteger(options.leaseMs ?? 300_000, "leaseMs", { min: 1 });
  const defaultHeartbeatMs = Math.max(1, Math.min(30_000, Math.floor(leaseMs / 3)));
  const heartbeatMs = assertInteger(options.heartbeatMs ?? defaultHeartbeatMs, "heartbeatMs", {
    min: 0,
  });
  if (heartbeatMs >= leaseMs && heartbeatMs !== 0) {
    throw new TypeError("heartbeatMs must be less than leaseMs, or zero to disable automatic heartbeats");
  }
  const pollMs = assertInteger(options.pollMs ?? 1_000, "pollMs", { min: 0 });
  const maxClaimTransactions = options.maxClaimTransactions === undefined
    ? Number.POSITIVE_INFINITY
    : assertInteger(options.maxClaimTransactions, "maxClaimTransactions", { min: 1 });
  const once = options.once === true;
  const signal = options.signal;
  const clock = typeof options.clock === "function" ? options.clock : Date.now;
  const sleep = typeof options.sleep === "function" ? options.sleep : abortableSleep;
  const stats = {
    owner,
    providerKey: providerKey ?? null,
    claimSize,
    assignedShards: shards,
    claimTransactions: 0,
    claimed: 0,
    executed: 0,
    deferred: 0,
    blockedSetup: 0,
    fenced: 0,
    released: 0,
    runnerErrors: 0,
    idlePolls: 0,
    results: [],
  };

  while (!signal?.aborted && stats.claimTransactions < maxClaimTransactions) {
    const claimOptions = {
      sourceCorpusSha256,
      owner,
      providerKey,
      shards,
      leaseMs,
      nowMs: clock(),
    };
    const claims = claimSize === CAMPAIGN_BATCH_SIZE
      ? ledger.claimBatch(claimOptions)
      : [ledger.claimTask(claimOptions)].filter(Boolean);
    stats.claimTransactions += 1;
    if (claims.length === 0) {
      stats.idlePolls += 1;
      if (providerKey !== undefined) {
        stats.providerCooldown = ledger.getProviderCooldown({
          sourceCorpusSha256,
          providerKey,
          nowMs: clock(),
        });
      }
      if (once) break;
      await sleep(pollMs, signal);
      continue;
    }

    stats.claimed += claims.length;
    const outstanding = new Map(claims.map((claim) => [claim.materialTaskSha256, claim]));
    let heartbeatTimer;
    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        const heartbeatNowMs = clock();
        for (const [fingerprint, claim] of outstanding) {
          try {
            outstanding.set(fingerprint, ledger.heartbeatTask(claim, {
              nowMs: heartbeatNowMs,
              leaseMs,
            }));
          } catch (error) {
            if (error instanceof LeaseFenceError) outstanding.delete(fingerprint);
            else stats.heartbeatError = errorDetails(error);
          }
        }
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    try {
      for (const originalClaim of claims) {
        const claim = outstanding.get(originalClaim.materialTaskSha256) ?? originalClaim;
        if (signal?.aborted) {
          for (const pending of outstanding.values()) {
            try {
              ledger.releaseLease(pending, {
                nowMs: clock(),
                reason: "worker-stopped-before-execution",
              });
              stats.released += 1;
            } catch (error) {
              if (error instanceof LeaseFenceError) stats.fenced += 1;
              else throw error;
            }
          }
          outstanding.clear();
          break;
        }
        const result = await executeClaim({
          ledger,
          claim,
          runner: options.runner,
          retryDelayMs: options.retryDelayMs,
          leaseMs,
          clock,
          signal,
        });
        outstanding.delete(originalClaim.materialTaskSha256);
        incrementResult(stats, result);
        if (
          result.providerCooldown?.untilMs > clock()
          && outstanding.size > 0
        ) {
          for (const pending of outstanding.values()) {
            try {
              ledger.releaseLease(pending, {
                nowMs: clock(),
                reason: "provider-cooldown-before-execution",
                details: {
                  providerKey: providerKey ?? result.providerCooldown.providerKey ?? null,
                  untilMs: result.providerCooldown.untilMs,
                },
              });
              stats.released += 1;
            } catch (error) {
              if (error instanceof LeaseFenceError) stats.fenced += 1;
              else throw error;
            }
          }
          outstanding.clear();
          break;
        }
      }
    } finally {
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    }
    if (once) break;
  }
  stats.stoppedBySignal = signal?.aborted === true;
  return stats;
}

export async function runCampaignWorkerOnce(options = {}) {
  return await runCampaignWorker({ ...options, once: true });
}

function parseCli(argv) {
  const options = { runnerArgs: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      options.command = argv[index + 1];
      options.runnerArgs.push(...argv.slice(index + 2));
      break;
    }
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new TypeError(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--db") options.databasePath = value();
    else if (arg === "--corpus") options.corpusPath = value();
    else if (arg === "--owner") options.owner = value();
    else if (arg === "--provider") options.providerKey = value();
    else if (arg === "--shards") options.shards = value();
    else if (arg === "--worker-index") options.workerIndex = Number(value());
    else if (arg === "--worker-count") options.workerCount = Number(value());
    else if (arg === "--claim-size") options.claimSize = Number(value());
    else if (arg === "--lease-ms") options.leaseMs = Number(value());
    else if (arg === "--heartbeat-ms") options.heartbeatMs = Number(value());
    else if (arg === "--poll-ms") options.pollMs = Number(value());
    else if (arg === "--retry-ms") options.retryDelayMs = Number(value());
    else if (arg === "--runner") options.command = value();
    else if (arg === "--runner-arg") options.runnerArgs.push(value());
    else if (arg === "--runner-timeout-ms") options.runnerTimeoutMs = Number(value());
    else if (arg === "--once") options.once = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new TypeError(`unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  return [
    "usage: node campaign-worker.mjs --db PATH --corpus PATH [options] -- RUNNER [RUNNER_ARG...]",
    "options:",
    "  --owner ID                 lease owner (default: host-pid)",
    "  --provider KEY             provider cooldown namespace",
    "  --shards LIST              logical shards, for example 0-63,128",
    "  --worker-index N --worker-count N",
    `  --claim-size 1|${CAMPAIGN_BATCH_SIZE}        one task or an atomic exact-four claim`,
    "  --lease-ms N --heartbeat-ms N --poll-ms N --retry-ms N",
    "  --runner-timeout-ms N --once",
  ].join("\n");
}

function cliShards(options) {
  const hasWorkerAssignment = options.workerIndex !== undefined || options.workerCount !== undefined;
  if (options.shards !== undefined && hasWorkerAssignment) {
    throw new TypeError("--shards cannot be combined with --worker-index/--worker-count");
  }
  if (options.shards !== undefined) return parseShardSet(options.shards);
  if (hasWorkerAssignment) {
    if (options.workerIndex === undefined || options.workerCount === undefined) {
      throw new TypeError("--worker-index and --worker-count must be provided together");
    }
    return shardsForWorker(options.workerIndex, options.workerCount);
  }
  return parseShardSet("all");
}

export async function campaignWorkerCli(argv = process.argv.slice(2)) {
  const options = parseCli(argv);
  if (options.help) return { exitCode: 0, text: `${usage()}\n` };
  const databasePath = assertNonEmptyText(options.databasePath, "--db");
  const corpusPath = assertNonEmptyText(options.corpusPath, "--corpus");
  const command = assertNonEmptyText(options.command, "runner command after --");
  const ledger = new CampaignLedger(databasePath);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const campaign = ledger.initializeCorpus(corpusPath);
    const runner = createSpawnedTaskRunner({
      command,
      args: options.runnerArgs,
      timeoutMs: options.runnerTimeoutMs,
    });
    const worker = await runCampaignWorker({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: options.owner ?? `${hostname()}-${process.pid}`,
      providerKey: options.providerKey,
      shards: cliShards(options),
      claimSize: options.claimSize,
      leaseMs: options.leaseMs,
      heartbeatMs: options.heartbeatMs,
      pollMs: options.pollMs,
      retryDelayMs: options.retryDelayMs,
      once: options.once,
      signal: controller.signal,
      runner,
    });
    const output = {
      campaign,
      worker,
      summary: ledger.summary(campaign.sourceCorpusSha256),
    };
    return { exitCode: 0, text: `${JSON.stringify(output, null, 2)}\n` };
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    ledger.close();
  }
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = await campaignWorkerCli();
    process.stdout.write(result.text);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage()}\n`);
    process.exitCode = 2;
  }
}
