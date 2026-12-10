import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CAMPAIGN_BATCH_SIZE,
  CampaignLedger,
  LeaseFenceError,
  corpusFileIdentity,
  parseShardSet,
  shardForMaterialTaskSha256,
  shardsForWorker,
} from "./campaign-ledger.mjs";
import { materialTaskFingerprint, sha256Hex } from "./corpus-task-fingerprint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ledgerProgram = resolve(here, "campaign-ledger.mjs");
const thisFile = fileURLToPath(import.meta.url);
const helperMode = process.argv[2];

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function runBatchClaimHelper() {
  const [databasePath, sourceCorpusSha256, owner, readyPath, gatePath] = process.argv.slice(3);
  const ledger = new CampaignLedger(databasePath);
  try {
    writeFileSync(readyPath, owner);
    while (!existsSync(gatePath)) await delay(2);
    const claims = ledger.claimBatch({
      sourceCorpusSha256,
      owner,
      leaseMs: 10_000,
      nowMs: 1_000,
    });
    process.stdout.write(`${JSON.stringify(claims.map((claim) => ({
      materialTaskSha256: claim.materialTaskSha256,
      batchId: claim.lease.batchId,
      leaseId: claim.lease.id,
      fence: claim.lease.fence,
    })))}\n`);
  } finally {
    ledger.close();
  }
}

if (helperMode === "--batch-claim-helper") {
  await runBatchClaimHelper();
} else {
  function tasks(count, prefix = "task") {
    return Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      family: "fixture",
      prompt: `${prefix} prompt ${index}`,
      evaluator: { expected: `${prefix} answer ${index}` },
    }));
  }

  function fixture(t, taskList, options = {}) {
    const root = mkdtempSync(join(tmpdir(), "campaign-ledger-test-"));
    const corpusPath = join(root, "corpus.json");
    const databasePath = join(root, "campaign.sqlite");
    writeFileSync(corpusPath, `${JSON.stringify(taskList, null, 2)}\n`);
    const ledger = new CampaignLedger(databasePath, options);
    t.after(() => {
      try {
        ledger.close();
      } catch {
        // A test may close early before starting child processes.
      }
      rmSync(root, { recursive: true, force: true });
    });
    return { root, corpusPath, databasePath, ledger };
  }

  function execute(ledger, sourceCorpusSha256, nowMs = 0, owner = "provider-worker") {
    const leased = ledger.claimTask({
      sourceCorpusSha256,
      owner,
      leaseMs: 100,
      nowMs,
    });
    assert.ok(leased);
    return ledger.startExecution(leased, { nowMs: nowMs + 1 });
  }

  function receipt(label) {
    return { path: `/evidence/${label}.json`, sha256: sha256Hex(label) };
  }

  test("corpus initialization is content-keyed, stable-sharded, and idempotent without resetting work", (t) => {
    const corpus = tasks(6);
    const { corpusPath, ledger } = fixture(t, corpus, { clock: () => 100 });
    const first = ledger.initializeCorpus(corpusPath);
    assert.equal(first.sourceCorpusSha256, corpusFileIdentity(corpusPath).sourceCorpusSha256);
    assert.equal(first.insertedCampaign, true);
    assert.equal(first.insertedTasks, corpus.length);
    assert.equal(first.taskCount, corpus.length);

    for (const task of corpus) {
      const fingerprint = materialTaskFingerprint(task);
      const stored = ledger.getTask(first.sourceCorpusSha256, fingerprint);
      assert.equal(stored.materialTaskSha256, fingerprint);
      assert.equal(stored.logicalShard, Number.parseInt(fingerprint.slice(0, 2), 16));
      assert.equal(stored.logicalShard, shardForMaterialTaskSha256(fingerprint));
      assert.deepEqual(stored.task, task);
    }

    const claim = ledger.claimTask({
      sourceCorpusSha256: first.sourceCorpusSha256,
      owner: "worker-a",
      leaseMs: 50,
      nowMs: 101,
    });
    const second = ledger.initializeCorpus(corpusPath, { nowMs: 999 });
    assert.equal(second.insertedCampaign, false);
    assert.equal(second.insertedTasks, 0);
    assert.equal(second.initializedAtMs, 100);
    assert.equal(
      ledger.getTask(first.sourceCorpusSha256, claim.materialTaskSha256).lease.id,
      claim.lease.id,
    );
    assert.equal(ledger.listCampaigns().length, 1);
  });

  test("duplicate material fingerprints are rejected before a campaign is created", (t) => {
    const duplicate = [
      { id: "display-a", prompt: "same material prompt" },
      { id: "display-b", prompt: "same material prompt" },
    ];
    const { corpusPath, ledger } = fixture(t, duplicate);
    assert.throws(
      () => ledger.initializeCorpus(corpusPath, { nowMs: 1 }),
      /duplicate material task SHA-256/u,
    );
    assert.deepEqual(ledger.listCampaigns(), []);
  });

  test("logical shard parsing and worker assignment preserve 256 fixed task boundaries", () => {
    assert.deepEqual(parseShardSet("0-2,2,7,255"), [0, 1, 2, 7, 255]);
    assert.equal(shardsForWorker(0, 4).length, 64);
    assert.equal(shardsForWorker(3, 4).length, 64);
    const assigned = new Set(Array.from({ length: 4 }, (_, index) => shardsForWorker(index, 4)).flat());
    assert.equal(assigned.size, 256);
    assert.throws(() => parseShardSet("9-3"), /descending/u);
    assert.throws(() => parseShardSet("256"), /0 through 255/u);
  });

  test("batch claims are exactly four, all-or-none, shard-scoped, and fingerprint-unique", (t) => {
    const corpus = tasks(10, "batch");
    const { corpusPath, ledger } = fixture(t, corpus);
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    const allFingerprints = new Set(corpus.map(materialTaskFingerprint));

    assert.throws(
      () => ledger.claimBatch({
        sourceCorpusSha256: campaign.sourceCorpusSha256,
        owner: "wrong-size",
        batchSize: 3,
      }),
      /exactly 4/u,
    );
    const first = ledger.claimBatch({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker-a",
      leaseMs: 100,
      nowMs: 1,
      excludedMaterialTaskSha256s: corpus.slice(0, 2).map(materialTaskFingerprint),
    });
    const second = ledger.claimBatchOfFour({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker-b",
      leaseMs: 100,
      nowMs: 1,
    });
    const partial = ledger.claimBatch({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker-c",
      leaseMs: 100,
      nowMs: 1,
    });
    assert.equal(first.length, CAMPAIGN_BATCH_SIZE);
    assert.equal(second.length, CAMPAIGN_BATCH_SIZE);
    assert.deepEqual(partial, []);
    assert.equal(new Set(first.map((claim) => claim.lease.batchId)).size, 1);
    assert.equal(new Set(second.map((claim) => claim.lease.batchId)).size, 1);
    assert.notEqual(first[0].lease.batchId, second[0].lease.batchId);
    assert.equal(new Set([...first, ...second].map((claim) => claim.lease.id)).size, 8);
    assert.equal(new Set([...first, ...second].map((claim) => claim.materialTaskSha256)).size, 8);
    assert.ok([...first, ...second].every((claim) => allFingerprints.has(claim.materialTaskSha256)));
    assert.ok(first.every((claim) => !corpus.slice(0, 2)
      .map(materialTaskFingerprint)
      .includes(claim.materialTaskSha256)));

    const remaining = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "single-worker",
      leaseMs: 100,
      nowMs: 1,
    });
    assert.ok(remaining);

    const shardCorpus = tasks(40, "shard-scope");
    const scoped = fixture(t, shardCorpus);
    const scopedCampaign = scoped.ledger.initializeCorpus(scoped.corpusPath, { nowMs: 0 });
    const selectedShards = [...new Set(shardCorpus.slice(0, 12)
      .map((task) => shardForMaterialTaskSha256(materialTaskFingerprint(task))))];
    const scopedBatch = scoped.ledger.claimBatch({
      sourceCorpusSha256: scopedCampaign.sourceCorpusSha256,
      owner: "shard-worker",
      shards: selectedShards,
      leaseMs: 100,
      nowMs: 1,
    });
    assert.equal(scopedBatch.length, 4);
    assert.ok(scopedBatch.every((claim) => selectedShards.includes(claim.logicalShard)));
  });

  test("expired execution leases are reclaimed with monotonic fences and stale writers cannot mutate", (t) => {
    const { corpusPath, ledger } = fixture(t, tasks(1, "fence"));
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    const firstLease = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "old-worker",
      leaseMs: 10,
      nowMs: 100,
    });
    const oldExecution = ledger.startExecution(firstLease, { nowMs: 101 });
    const replacement = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "new-worker",
      leaseMs: 20,
      nowMs: 110,
    });
    assert.equal(replacement.materialTaskSha256, oldExecution.materialTaskSha256);
    assert.equal(replacement.lease.fence, oldExecution.lease.fence + 1);
    assert.equal(replacement.attempts.claims, 2);
    assert.equal(replacement.attempts.executions, 1);
    assert.equal(replacement.attempts.leaseRecoveries, 1);

    const staleOperations = [
      () => ledger.heartbeatTask(oldExecution, { nowMs: 111, leaseMs: 20 }),
      () => ledger.releaseLease(oldExecution, { nowMs: 111 }),
      () => ledger.deferTask(oldExecution, { nowMs: 111, nextEligibleAtMs: 120 }),
      () => ledger.blockSetup(oldExecution, { nowMs: 111 }),
      () => ledger.completeExecution(oldExecution, { nowMs: 111, evidence: receipt("stale") }),
    ];
    for (const operation of staleOperations) {
      assert.throws(operation, LeaseFenceError);
    }
    assert.throws(
      () => ledger.startExecution({
        ...replacement,
        lease: { ...replacement.lease, owner: "wrong-owner" },
      }, { nowMs: 111 }),
      LeaseFenceError,
    );

    const replacementExecution = ledger.startExecution(replacement, { nowMs: 111 });
    const completed = ledger.completeExecution(replacementExecution, {
      nowMs: 112,
      evidence: { ...receipt("final"), metadata: { runner: "fixture" } },
    });
    assert.equal(completed.state, "executed");
    assert.equal(completed.attempts.executions, 2);
    assert.equal(completed.evidence.receipt.metadata.runner, "fixture");
    assert.throws(
      () => ledger.database.prepare(`
        UPDATE campaign_tasks SET evidence_path = '/tampered'
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
      `).run(campaign.sourceCorpusSha256, completed.materialTaskSha256),
      /evidence receipt is immutable/u,
    );
    assert.equal(
      ledger.getTask(campaign.sourceCorpusSha256, completed.materialTaskSha256).evidence.path,
      receipt("final").path,
    );
  });

  test("deferred eligibility, setup blocking, lease release, and counters are durable", (t) => {
    const { corpusPath, ledger } = fixture(t, tasks(3, "states"));
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    const first = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker",
      leaseMs: 100,
      nowMs: 1,
    });
    const deferred = ledger.deferTask(first, {
      nowMs: 2,
      nextEligibleAtMs: 50,
      reason: "rate-limited",
      details: { status: 429 },
    });
    assert.equal(deferred.state, "deferred");
    assert.equal(deferred.attempts.deferrals, 1);
    assert.equal(deferred.lastTransition.details.status, 429);

    const other = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker",
      shards: [deferred.logicalShard],
      leaseMs: 100,
      nowMs: 49,
    });
    assert.equal(other, null);
    const retried = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker",
      shards: [deferred.logicalShard],
      leaseMs: 100,
      nowMs: 50,
    });
    assert.equal(retried.materialTaskSha256, deferred.materialTaskSha256);
    const blocked = ledger.blockSetup(retried, {
      nowMs: 51,
      reason: "fixture-missing",
      details: { dependency: "local-service" },
    });
    assert.equal(blocked.state, "blocked_setup");
    assert.equal(blocked.lease, null);

    const releasable = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "worker",
      leaseMs: 100,
      nowMs: 52,
    });
    const released = ledger.releaseLease(releasable, {
      nowMs: 53,
      nextEligibleAtMs: 60,
      reason: "graceful-stop",
    });
    assert.equal(released.state, "pending");
    assert.equal(released.nextEligibleAtMs, 60);
    const summary = ledger.summary(campaign.sourceCorpusSha256, { nowMs: 59 });
    assert.equal(summary.states.blocked_setup, 1);
    assert.equal(summary.eligibleTasks, 1);
    assert.equal(summary.attempts.deferrals, 1);
  });

  test("provider cooldown metadata is recorded atomically and gates only that provider", (t) => {
    const { corpusPath, ledger } = fixture(t, tasks(4, "cooldown"));
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    const claim = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-a-worker",
      providerKey: "provider-a",
      leaseMs: 100,
      nowMs: 1,
    });
    const execution = ledger.startExecution(claim, { nowMs: 2 });
    const deferred = ledger.deferTask(execution, {
      nowMs: 3,
      nextEligibleAtMs: 100,
      reason: "provider-overloaded",
      providerCooldown: {
        untilMs: 50,
        reason: "retry-after",
        metadata: { httpStatus: 429, requestClass: "fixture" },
      },
    });
    assert.deepEqual(deferred.providerCooldown, {
      providerKey: "provider-a",
      untilMs: 50,
      reason: "retry-after",
      metadata: { httpStatus: 429, requestClass: "fixture" },
    });
    assert.equal(
      ledger.getProviderCooldown({
        sourceCorpusSha256: campaign.sourceCorpusSha256,
        providerKey: "provider-a",
        nowMs: 10,
      }).untilMs,
      50,
    );
    assert.equal(ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-a-worker-2",
      providerKey: "provider-a",
      leaseMs: 100,
      nowMs: 10,
    }), null);
    const providerB = ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-b-worker",
      providerKey: "provider-b",
      leaseMs: 100,
      nowMs: 10,
    });
    assert.ok(providerB);
    ledger.releaseLease(providerB, { nowMs: 11 });
    assert.ok(ledger.claimTask({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "provider-a-recovered",
      providerKey: "provider-a",
      leaseMs: 100,
      nowMs: 50,
    }));
    const status = ledger.status(campaign.sourceCorpusSha256, { nowMs: 20, limit: 0 });
    assert.equal(status.providerCooldowns[0].active, true);
    assert.equal(status.providerCooldowns[0].metadata.httpStatus, 429);
  });

  test("provider evidence and evaluator leases, retries, and results remain independent", (t) => {
    const { corpusPath, ledger } = fixture(t, tasks(2, "evaluator"));
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    const execution = execute(ledger, campaign.sourceCorpusSha256, 1);
    const completed = ledger.completeExecution(execution, {
      nowMs: 3,
      evidence: receipt("provider-result"),
    });
    assert.equal(completed.evaluator.status, "pending");
    assert.equal(completed.evaluator.result, null);

    const oldEvaluation = ledger.claimEvaluation({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "old-evaluator",
      leaseMs: 10,
      nowMs: 10,
    });
    const oldRunning = ledger.startEvaluation(oldEvaluation, { nowMs: 11 });
    const replacement = ledger.claimEvaluation({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "new-evaluator",
      leaseMs: 20,
      nowMs: 20,
    });
    assert.equal(replacement.materialTaskSha256, completed.materialTaskSha256);
    assert.equal(replacement.evaluator.lease.fence, oldRunning.evaluator.lease.fence + 1);
    assert.throws(
      () => ledger.heartbeatEvaluation(oldRunning, { nowMs: 21, leaseMs: 20 }),
      LeaseFenceError,
    );
    assert.throws(
      () => ledger.completeEvaluation(oldRunning, { nowMs: 21, result: { score: 0 } }),
      LeaseFenceError,
    );
    const running = ledger.startEvaluation(replacement, { nowMs: 21 });
    const evaluated = ledger.completeEvaluation(running, {
      nowMs: 22,
      status: "evaluated",
      result: { score: 1, evaluator: "fixture-v1" },
      reason: "passed",
    });
    assert.equal(evaluated.state, "executed");
    assert.deepEqual(evaluated.evidence, completed.evidence);
    assert.equal(evaluated.evaluator.status, "evaluated");
    assert.deepEqual(evaluated.evaluator.result, { score: 1, evaluator: "fixture-v1" });
    assert.equal(evaluated.evaluator.attempts.claims, 2);
    assert.equal(evaluated.evaluator.attempts.evaluations, 2);
    assert.equal(evaluated.evaluator.attempts.leaseRecoveries, 1);
    assert.throws(
      () => ledger.database.prepare(`
        UPDATE campaign_tasks SET evaluator_result_json = '{"score":0}'
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
      `).run(campaign.sourceCorpusSha256, completed.materialTaskSha256),
      /evaluator result is immutable/u,
    );

    const secondExecution = execute(ledger, campaign.sourceCorpusSha256, 30, "provider-2");
    ledger.completeExecution(secondExecution, { nowMs: 32, evidence: receipt("provider-result-2") });
    const evaluation = ledger.claimEvaluation({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "retrying-evaluator",
      leaseMs: 20,
      nowMs: 33,
    });
    const evaluating = ledger.startEvaluation(evaluation, { nowMs: 34 });
    const deferred = ledger.deferEvaluation(evaluating, {
      nowMs: 35,
      nextEligibleAtMs: 50,
      reason: "evaluator-service-busy",
    });
    assert.equal(deferred.evaluator.status, "deferred");
    assert.equal(deferred.evaluator.attempts.deferrals, 1);
    assert.equal(ledger.claimEvaluation({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "too-early",
      leaseMs: 20,
      nowMs: 49,
    }), null);
    const failedLease = ledger.claimEvaluation({
      sourceCorpusSha256: campaign.sourceCorpusSha256,
      owner: "eligible",
      leaseMs: 20,
      nowMs: 50,
    });
    const failedRunning = ledger.startEvaluation(failedLease, { nowMs: 51 });
    const failed = ledger.completeEvaluation(failedRunning, {
      nowMs: 52,
      status: "failed",
      result: { score: 0, error: "fixture evaluator rejected evidence" },
      reason: "rejected",
    });
    assert.equal(failed.evaluator.status, "failed");
    assert.equal(failed.evaluator.result.score, 0);
    const summary = ledger.summary(campaign.sourceCorpusSha256, { nowMs: 52 });
    assert.equal(summary.evaluatorStates.evaluated, 1);
    assert.equal(summary.evaluatorStates.failed, 1);
  });

  test("summary and status CLI commands expose execution and evaluator progress", (t) => {
    const root = mkdtempSync(join(tmpdir(), "campaign-ledger-cli-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const corpusPath = join(root, "corpus.json");
    const databasePath = join(root, "campaign.sqlite");
    writeFileSync(corpusPath, `${JSON.stringify(tasks(3, "cli"))}\n`);
    const init = spawnSync(process.execPath, [
      ledgerProgram,
      "init",
      "--db",
      databasePath,
      "--corpus",
      corpusPath,
      "--now-ms",
      "10",
    ], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const campaign = JSON.parse(init.stdout);
    const summary = spawnSync(process.execPath, [
      ledgerProgram,
      "summary",
      "--db",
      databasePath,
      "--corpus-sha",
      campaign.sourceCorpusSha256,
      "--now-ms",
      "11",
    ], { encoding: "utf8" });
    assert.equal(summary.status, 0, summary.stderr);
    assert.deepEqual(JSON.parse(summary.stdout).states, {
      pending: 3,
      leased: 0,
      executing: 0,
      deferred: 0,
      blocked_setup: 0,
      executed: 0,
    });
    const status = spawnSync(process.execPath, [
      ledgerProgram,
      "status",
      "--db",
      databasePath,
      "--corpus",
      corpusPath,
      "--state",
      "pending",
      "--limit",
      "2",
      "--now-ms",
      "11",
    ], { encoding: "utf8" });
    assert.equal(status.status, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.tasks.length, 2);
    assert.ok(parsed.tasks.every((task) => task.state === "pending"));
    assert.ok(parsed.tasks.every((task) => task.task === undefined));
  });

  test("two processes atomically claim exact-four batches with zero duplicate fingerprints", async (t) => {
    const { root, corpusPath, databasePath, ledger } = fixture(t, tasks(12, "concurrent"));
    const campaign = ledger.initializeCorpus(corpusPath, { nowMs: 0 });
    ledger.close();
    const gatePath = join(root, "claim-gate");
    const readyA = join(root, "ready-a");
    const readyB = join(root, "ready-b");

    function start(owner, readyPath) {
      const child = spawn(process.execPath, [
        thisFile,
        "--batch-claim-helper",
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
      const result = new Promise((resolvePromise, rejectPromise) => {
        child.once("error", rejectPromise);
        child.once("close", (code, signal) => {
          if (code !== 0) {
            rejectPromise(new Error(`claim helper exited ${code ?? signal}: ${stderr}`));
            return;
          }
          resolvePromise(JSON.parse(stdout));
        });
      });
      return { child, result };
    }

    const first = start("process-a", readyA);
    const second = start("process-b", readyB);
    const deadline = Date.now() + 5_000;
    while ((!existsSync(readyA) || !existsSync(readyB)) && Date.now() < deadline) await delay(5);
    assert.equal(existsSync(readyA), true, "first process did not reach the claim gate");
    assert.equal(existsSync(readyB), true, "second process did not reach the claim gate");
    writeFileSync(gatePath, "claim");
    const [claimsA, claimsB] = await Promise.all([first.result, second.result]);
    assert.equal(claimsA.length, 4);
    assert.equal(claimsB.length, 4);
    const combined = [...claimsA, ...claimsB];
    assert.equal(new Set(combined.map((claim) => claim.materialTaskSha256)).size, 8);
    assert.equal(new Set(combined.map((claim) => claim.leaseId)).size, 8);
    assert.equal(new Set(claimsA.map((claim) => claim.batchId)).size, 1);
    assert.equal(new Set(claimsB.map((claim) => claim.batchId)).size, 1);
    assert.notEqual(claimsA[0].batchId, claimsB[0].batchId);

    const verify = new CampaignLedger(databasePath);
    try {
      const summary = verify.summary(campaign.sourceCorpusSha256, { nowMs: 1_001 });
      assert.equal(summary.states.leased, 8);
      assert.equal(summary.attempts.claims, 8);
    } finally {
      verify.close();
    }
  });
}
