import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CampaignLedger } from "./campaign-ledger.mjs";
import {
  TASK_RUNNER_PROTOCOL,
  createSpawnedTaskRunner,
  executeClaim,
  runCampaignWorker,
  runCampaignWorkerOnce,
} from "./campaign-worker.mjs";
import { sha256Hex } from "./corpus-task-fingerprint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workerProgram = resolve(here, "campaign-worker.mjs");
const thisFile = fileURLToPath(import.meta.url);
const helperMode = process.argv[2];

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function readStandardInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function runSpawnedRunnerHelper() {
  const envelope = JSON.parse(await readStandardInput());
  if (envelope.protocol !== TASK_RUNNER_PROTOCOL) throw new Error("unexpected runner protocol");
  if (envelope.claim.materialTaskSha256.length !== 64) throw new Error("missing material fingerprint");
  if (envelope.claim.lease.owner === undefined) throw new Error("missing lease receipt");
  if (envelope.task.id !== envelope.claim.taskId) throw new Error("task/claim mismatch");
  if (process.env.CAMPAIGN_FAKE_RUNNER_MODE === "exit-error") {
    process.stderr.write("intentional fake runner failure\n");
    process.exitCode = 7;
    return;
  }
  process.stdout.write("fake runner log line\n");
  process.stdout.write(`${JSON.stringify({
    status: "executed",
    evidence: {
      path: `/fake-evidence/${envelope.claim.materialTaskSha256}.json`,
      sha256: sha256Hex(envelope.claim.materialTaskSha256),
      metadata: { protocol: envelope.protocol },
    },
  })}\n`);
}

async function runWorkerProcessHelper() {
  const [databasePath, sourceCorpusSha256, owner, readyPath, gatePath] = process.argv.slice(3);
  const ledger = new CampaignLedger(databasePath);
  try {
    writeFileSync(readyPath, owner);
    while (!existsSync(gatePath)) await delay(2);
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256,
      owner,
      claimSize: 4,
      leaseMs: 10_000,
      heartbeatMs: 0,
      clock: () => 1_000,
      runner: async ({ claim }) => ({
        status: "executed",
        evidence: {
          path: `/process-evidence/${claim.materialTaskSha256}.json`,
          sha256: sha256Hex(claim.materialTaskSha256),
        },
      }),
    });
    process.stdout.write(`${JSON.stringify(stats)}\n`);
  } finally {
    ledger.close();
  }
}

if (helperMode === "--spawned-runner-helper") {
  await runSpawnedRunnerHelper();
} else if (helperMode === "--worker-process-helper") {
  await runWorkerProcessHelper();
} else {
  function tasks(count, prefix = "worker") {
    return Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      family: "fixture",
      prompt: `${prefix} task ${index}`,
      evaluator: { privateExpected: `${prefix} expected ${index}` },
    }));
  }

  function fixture(t, count = 1, prefix = "worker") {
    const root = mkdtempSync(join(tmpdir(), "campaign-worker-test-"));
    const corpusPath = join(root, "corpus.json");
    const databasePath = join(root, "campaign.sqlite");
    writeFileSync(corpusPath, `${JSON.stringify(tasks(count, prefix), null, 2)}\n`);
    const ledger = new CampaignLedger(databasePath);
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    t.after(() => {
      try {
        ledger.close();
      } catch {
        // Some process-level tests close the setup connection before spawning.
      }
      rmSync(root, { recursive: true, force: true });
    });
    return { root, corpusPath, databasePath, ledger, campaign };
  }

  function evidence(claim, prefix = "injected") {
    return {
      path: `/${prefix}/${claim.materialTaskSha256}.json`,
      sha256: sha256Hex(`${prefix}:${claim.materialTaskSha256}`),
    };
  }

  test("the injected worker claims and invokes one task at a time", async (t) => {
    const { ledger, campaign } = fixture(t, 3, "sequential");
    let activeRunners = 0;
    let maximumActiveRunners = 0;
    const seen = [];
    const stats = await runCampaignWorker({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "sequential-worker",
      maxClaimTransactions: 3,
      leaseMs: 1_000,
      heartbeatMs: 0,
      pollMs: 0,
      clock: () => 10,
      runner: async ({ task, claim }) => {
        activeRunners += 1;
        maximumActiveRunners = Math.max(maximumActiveRunners, activeRunners);
        seen.push({ id: task.id, state: claim.state, executionAttempts: claim.attempts.executions });
        await delay(2);
        activeRunners -= 1;
        return { status: "executed", evidence: evidence(claim) };
      },
    });
    assert.equal(stats.claimed, 3);
    assert.equal(stats.executed, 3);
    assert.equal(stats.deferred, 0);
    assert.equal(maximumActiveRunners, 1);
    assert.equal(new Set(seen.map((entry) => entry.id)).size, 3);
    assert.ok(seen.every((entry) => entry.state === "executing"));
    assert.ok(seen.every((entry) => entry.executionAttempts === 1));
    const summary = ledger.summary(campaign.sourceCorpusSha256, { nowMs: 10 });
    assert.equal(summary.states.executed, 3);
    assert.equal(summary.evaluatorStates.pending, 3);
    assert.equal(summary.evidenceReceipts, 3);
  });

  test("runner errors defer deterministically and a later retry can become setup-blocked", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "retry");
    let nowMs = 0;
    const failed = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "retry-worker",
      leaseMs: 100,
      heartbeatMs: 0,
      retryDelayMs: 20,
      clock: () => nowMs,
      runner: async () => {
        const error = new Error("fixture provider failed");
        error.code = "FIXTURE_FAILURE";
        throw error;
      },
    });
    assert.equal(failed.deferred, 1);
    assert.equal(failed.runnerErrors, 1);
    assert.equal(failed.results[0].nextEligibleAtMs, 20);
    const deferred = ledger.status(campaign.sourceCorpusSha256, { nowMs: 0 }).tasks[0];
    assert.equal(deferred.state, "deferred");
    assert.equal(deferred.lastTransition.details.code, "FIXTURE_FAILURE");

    nowMs = 19;
    let invoked = false;
    const early = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "too-early-worker",
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async () => {
        invoked = true;
        return { status: "blocked_setup" };
      },
    });
    assert.equal(early.claimed, 0);
    assert.equal(invoked, false);

    nowMs = 20;
    const blocked = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "setup-worker",
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async () => ({
        status: "blocked_setup",
        reason: "fixture-service-missing",
        details: { service: "fixture" },
      }),
    });
    assert.equal(blocked.blockedSetup, 1);
    const final = ledger.status(campaign.sourceCorpusSha256, { nowMs }).tasks[0];
    assert.equal(final.state, "blocked_setup");
    assert.equal(final.attempts.claims, 2);
    assert.equal(final.attempts.executions, 2);
  });

  test("runner deferrals publish provider cooldowns that gate matching workers", async (t) => {
    const { ledger, campaign } = fixture(t, 2, "provider-cooldown");
    let nowMs = 1;
    const deferred = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-a-worker",
      providerKey: "provider-a",
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async () => ({
        status: "deferred",
        retryAfterMs: 100,
        reason: "provider-rate-limit",
        providerCooldown: {
          retryAfterMs: 50,
          metadata: { status: 429 },
        },
      }),
    });
    assert.equal(deferred.deferred, 1);
    assert.equal(deferred.results[0].nextEligibleAtMs, 101);
    assert.equal(deferred.results[0].providerCooldown.untilMs, 51);

    nowMs = 10;
    let sameProviderInvoked = false;
    const cooled = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-a-worker-2",
      providerKey: "provider-a",
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async () => {
        sameProviderInvoked = true;
        return { status: "blocked_setup" };
      },
    });
    assert.equal(cooled.claimed, 0);
    assert.equal(cooled.providerCooldown.untilMs, 51);
    assert.equal(sameProviderInvoked, false);

    const otherProvider = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-b-worker",
      providerKey: "provider-b",
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async ({ claim }) => ({ status: "executed", evidence: evidence(claim, "provider-b") }),
    });
    assert.equal(otherProvider.executed, 1);
  });

  test("an exact-four worker stops its batch and releases unstarted leases on provider cooldown", async (t) => {
    const { ledger, campaign } = fixture(t, 4, "batch-cooldown");
    let runnerCalls = 0;
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "batch-provider-worker",
      providerKey: "batch-provider",
      claimSize: 4,
      leaseMs: 100,
      heartbeatMs: 0,
      clock: () => 10,
      runner: async () => {
        runnerCalls += 1;
        return {
          status: "deferred",
          retryAfterMs: 100,
          reason: "batch-provider-rate-limit",
          providerCooldown: { untilMs: 50 },
        };
      },
    });
    assert.equal(stats.claimed, 4);
    assert.equal(stats.deferred, 1);
    assert.equal(stats.released, 3);
    assert.equal(runnerCalls, 1);
    const summary = ledger.summary(campaign.sourceCorpusSha256, { nowMs: 10 });
    assert.equal(summary.states.deferred, 1);
    assert.equal(summary.states.pending, 3);
    assert.equal(summary.activeLeases, 0);
  });

  test("malformed runner results are deferred instead of stranding executing leases", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "invalid-result");
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "invalid-result-worker",
      leaseMs: 100,
      heartbeatMs: 0,
      retryDelayMs: 25,
      clock: () => 10,
      runner: async () => ({
        status: "executed",
        evidence: { path: "", sha256: "not-a-digest" },
      }),
    });
    assert.equal(stats.deferred, 1);
    assert.equal(stats.runnerErrors, 1);
    assert.equal(stats.results[0].nextEligibleAtMs, 35);
    assert.match(stats.results[0].runnerError.message, /evidence\.path/u);
    const summary = ledger.summary(campaign.sourceCorpusSha256, { nowMs: 10 });
    assert.equal(summary.states.executing, 0);
    assert.equal(summary.states.deferred, 1);
    assert.equal(summary.activeLeases, 0);
  });

  test("a worker whose execution lease is reclaimed is fenced at completion", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "stale-worker");
    let nowMs = 0;
    let replacement;
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "stale-worker",
      leaseMs: 10,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async ({ claim }) => {
        nowMs = 10;
        replacement = ledger.claimTask({
          sourceCorpusSha256: campaign.sourceCorpusSha256,
          owner: "replacement-worker",
          leaseMs: 100,
          nowMs,
        });
        nowMs = 11;
        return { status: "executed", evidence: evidence(claim, "stale") };
      },
    });
    assert.equal(stats.claimed, 1);
    assert.equal(stats.executed, 0);
    assert.equal(stats.fenced, 1);
    assert.ok(replacement);
    const stored = ledger.getTask(campaign.sourceCorpusSha256, replacement.materialTaskSha256);
    assert.equal(stored.state, "leased");
    assert.equal(stored.lease.owner, "replacement-worker");
    assert.equal(stored.evidence, null);
    assert.equal(stored.attempts.claims, 2);
  });

  test("executeClaim exposes an explicit heartbeat and preserves its fence", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "heartbeat");
    let nowMs = 5;
    const lease = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "heartbeat-worker",
      leaseMs: 10,
      nowMs: 0,
    });
    const result = await executeClaim({
      ledger,
      claim: lease,
      leaseMs: 20,
      heartbeatMs: 0,
      clock: () => nowMs,
      runner: async ({ claim, heartbeat }) => {
        const priorFence = claim.lease.fence;
        const notShortened = ledger.heartbeatTask(claim, { nowMs: 5, leaseMs: 2 });
        assert.equal(notShortened.lease.expiresAtMs, 10);
        const heartbeaten = heartbeat();
        assert.equal(heartbeaten.lease.fence, priorFence);
        assert.equal(heartbeaten.lease.heartbeatAtMs, 5);
        assert.equal(heartbeaten.lease.expiresAtMs, 25);
        nowMs = 6;
        return { status: "executed", evidence: evidence(claim, "heartbeat") };
      },
    });
    assert.equal(result.status, "executed");
  });

  test("spawned runners receive one JSON envelope and can emit a logged final result", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "spawned");
    const runner = createSpawnedTaskRunner({
      command: process.execPath,
      args: [thisFile, "--spawned-runner-helper"],
      timeoutMs: 5_000,
    });
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "spawned-worker",
      leaseMs: 5_000,
      heartbeatMs: 0,
      clock: () => 100,
      runner,
    });
    assert.equal(stats.executed, 1);
    assert.equal(stats.results[0].evidence.receipt.metadata.protocol, TASK_RUNNER_PROTOCOL);
  });

  test("spawned runner process failures become durable deferred retries", async (t) => {
    const { ledger, campaign } = fixture(t, 1, "spawned-error");
    const runner = createSpawnedTaskRunner({
      command: process.execPath,
      args: [thisFile, "--spawned-runner-helper"],
      env: { CAMPAIGN_FAKE_RUNNER_MODE: "exit-error" },
      timeoutMs: 5_000,
    });
    const stats = await runCampaignWorkerOnce({
      ledger,
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "spawned-error-worker",
      leaseMs: 5_000,
      heartbeatMs: 0,
      retryDelayMs: 75,
      clock: () => 100,
      runner,
    });
    assert.equal(stats.deferred, 1);
    assert.equal(stats.runnerErrors, 1);
    assert.equal(stats.results[0].nextEligibleAtMs, 175);
    assert.match(stats.results[0].runnerError.message, /code 7/u);
  });

  test("worker CLI initializes the campaign and invokes only the explicit fake runner", (t) => {
    const root = mkdtempSync(join(tmpdir(), "campaign-worker-cli-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const corpusPath = join(root, "corpus.json");
    const databasePath = join(root, "campaign.sqlite");
    writeFileSync(corpusPath, `${JSON.stringify(tasks(1, "cli-worker"))}\n`);
    const result = spawnSync(process.execPath, [
      workerProgram,
      "--db",
      databasePath,
      "--corpus",
      corpusPath,
      "--owner",
      "cli-worker",
      "--claim-size",
      "1",
      "--once",
      "--",
      process.execPath,
      thisFile,
      "--spawned-runner-helper",
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.campaign.insertedCampaign, true);
    assert.equal(output.worker.executed, 1);
    assert.equal(output.summary.states.executed, 1);
    assert.equal(output.summary.evaluatorStates.pending, 1);
  });

  test("two worker processes contend for exact-four claims with no duplicate fingerprints", async (t) => {
    const { root, corpusPath, databasePath, ledger, campaign } = fixture(t, 12, "worker-process");
    void corpusPath;
    ledger.close();
    const gatePath = join(root, "worker-gate");
    const readyA = join(root, "worker-ready-a");
    const readyB = join(root, "worker-ready-b");

    function start(owner, readyPath) {
      const child = spawn(process.execPath, [
        thisFile,
        "--worker-process-helper",
        databasePath,
        campaign.sourceCorpusSha256,
        owner,
        readyPath,
        gatePath,
      ], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      return new Promise((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("close", (code, signal) => {
          if (code !== 0) {
            rejectPromise(new Error(`worker helper exited ${code ?? signal}: ${stderr}`));
            return;
          }
          resolvePromise(JSON.parse(stdout));
        });
      });
    }

    const workerA = start("worker-process-a", readyA);
    const workerB = start("worker-process-b", readyB);
    const deadline = Date.now() + 5_000;
    while ((!existsSync(readyA) || !existsSync(readyB)) && Date.now() < deadline) await delay(5);
    assert.equal(existsSync(readyA), true, "first worker did not reach the gate");
    assert.equal(existsSync(readyB), true, "second worker did not reach the gate");
    writeFileSync(gatePath, "run");
    const [statsA, statsB] = await Promise.all([workerA, workerB]);
    assert.equal(statsA.claimed, 4);
    assert.equal(statsB.claimed, 4);
    assert.equal(statsA.executed, 4);
    assert.equal(statsB.executed, 4);
    const fingerprints = [...statsA.results, ...statsB.results]
      .map((result) => result.materialTaskSha256);
    assert.equal(fingerprints.length, 8);
    assert.equal(new Set(fingerprints).size, 8);

    const verify = new CampaignLedger(databasePath);
    try {
      const summary = verify.summary(campaign.sourceCorpusSha256, { nowMs: 1_001 });
      assert.equal(summary.states.executed, 8);
      assert.equal(summary.evidenceReceipts, 8);
      assert.equal(summary.attempts.claims, 8);
    } finally {
      verify.close();
    }
  });
}
