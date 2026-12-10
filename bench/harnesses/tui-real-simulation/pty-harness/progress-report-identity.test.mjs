import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskEvidenceFingerprints,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";
import { CAMPAIGN_TASK_STATE_KIND } from "./batch-drive.mjs";

const progressReport = resolve(import.meta.dirname, "progress-report.mjs");

function runProgress(runsDir, corpusPath) {
  const run = spawnSync(process.execPath, [
    progressReport,
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    "1",
    "--count",
    "1",
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

function passingResult(id, fingerprints = undefined, campaign = undefined) {
  return {
    id,
    category: "research",
    family: "fixture",
    ...(fingerprints !== undefined ? { fingerprints } : {}),
    ...(campaign !== undefined ? { campaign } : {}),
    verdict: { ok: true, typed: true, settled: true, submitEchoed: true },
    diag: { answered: true, answerPreview: "public answer" },
  };
}

test("progress requires exact bound identity and retains old artifacts as legacy/unbound", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-progress-material-identity-"));
  try {
    const runsDir = resolve(root, "runs");
    const runDir = resolve(runsDir, "identity-fixture");
    const corpusPath = resolve(root, "corpus.json");
    mkdirSync(runDir, { recursive: true });

    const currentTask = {
      id: "current-task",
      category: "research",
      family: "fixture",
      turns: ["Return the current public payload."],
      evaluator: { answer: "CURRENT_EVALUATOR_ONLY_ANSWER" },
      gold: "CURRENT_EVALUATOR_ONLY_GOLD",
    };
    const nextTask = {
      id: "next-task",
      category: "browser",
      family: "fixture",
      turns: ["Return the next public payload."],
      evaluator: { answer: "NEXT_EVALUATOR_ONLY_ANSWER" },
      oracle: { expected: "NEXT_EVALUATOR_ONLY_ORACLE" },
      gold: "NEXT_EVALUATOR_ONLY_GOLD",
    };
    const corpusBytes = `${JSON.stringify([currentTask, nextTask], null, 2)}\n`;
    const sourceCorpusSha256 = sha256Hex(corpusBytes);
    writeFileSync(corpusPath, corpusBytes);

    const validBinding = materialTaskEvidenceFingerprints(currentTask, sourceCorpusSha256);
    const stalePayloadBinding = materialTaskEvidenceFingerprints({
      ...currentTask,
      turns: ["A replaced payload under the same id."],
    }, sourceCorpusSha256);
    const wrongCorpusBinding = {
      ...validBinding,
      sourceCorpusSha256: "00".repeat(32),
    };
    const rawName = "current-task.raw";
    const rawBytes = "verified provider PTY evidence\n";
    writeFileSync(resolve(runDir, rawName), rawBytes);
    const durableCampaign = {
      kind: CAMPAIGN_TASK_STATE_KIND,
      selected: true,
      setup_failed: false,
      preflight_failed: false,
      provider_attempted: true,
      executed: true,
      evaluator_ran: true,
      accepted: true,
      retryable: false,
      deferred: false,
      provider: { backend: "codex", mock: false },
      raw_pty: {
        path: rawName,
        sizeBytes: Buffer.byteLength(rawBytes),
        sha256: sha256Hex(rawBytes),
      },
    };
    writeFileSync(resolve(runDir, "result.json"), `${JSON.stringify({
      results: [
        passingResult(currentTask.id, validBinding, durableCampaign),
        passingResult(currentTask.id, stalePayloadBinding),
        passingResult("removed-task", validBinding),
        passingResult(currentTask.id, wrongCorpusBinding),
        passingResult(currentTask.id),
        passingResult(currentTask.id, { materialTaskSha256: validBinding.materialTaskSha256 }),
      ],
    }, null, 2)}\n`);

    const report = runProgress(runsDir, corpusPath);
    const progress = report.progress.currentCorpus;
    assert.equal(progress.materialFingerprintAlgorithm, MATERIAL_TASK_FINGERPRINT_ALGORITHM);
    assert.equal(progress.sourceCorpusSha256, sourceCorpusSha256);
    assert.equal(progress.resultAttempts, 1);
    assert.equal(progress.uniqueTaskIds, 1);
    assert.equal(progress.legacyUnboundAttempts, 2);
    assert.equal(progress.invalidBindingAttempts, 0);
    assert.equal(progress.boundMismatchAttempts, 3);
    assert.equal(progress.staleOrUnknownIdAttempts, 1);
    assert.equal(progress.materialFingerprintMismatchAttempts, 1);
    assert.equal(progress.sourceCorpusMismatchAttempts, 1);
    assert.equal(progress.externalOrLegacyAttempts, 5);
    assert.deepEqual(progress.byCategory, { research: 1 });
    assert.deepEqual(
      new Set(progress.recentBindingFailures.map((failure) => failure.reason)),
      new Set([
        "material-task-fingerprint-mismatch",
        "stale-or-unknown-task-id",
        "source-corpus-sha256-mismatch",
      ]),
    );

    assert.equal(report.nextBatch.length, 1);
    assert.equal(report.nextBatch[0].id, nextTask.id);
    assert.deepEqual(report.nextBatch[0].fingerprints, {
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
      materialTaskSha256: materialTaskFingerprint(nextTask),
      sourceCorpusSha256,
    });
    assert.equal(report.nextBatch[0].evaluator, undefined);
    assert.equal(report.nextBatch[0].oracle, undefined);
    assert.equal(report.nextBatch[0].gold, undefined);
    const serialized = JSON.stringify(report);
    for (const secret of [
      "CURRENT_EVALUATOR_ONLY_ANSWER",
      "CURRENT_EVALUATOR_ONLY_GOLD",
      "NEXT_EVALUATOR_ONLY_ANSWER",
      "NEXT_EVALUATOR_ONLY_ORACLE",
      "NEXT_EVALUATOR_ONLY_GOLD",
    ]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
