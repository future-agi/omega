import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CAMPAIGN_TASK_STATE_KIND } from "./batch-drive.mjs";
import { CampaignLedger } from "./campaign-ledger.mjs";
import {
  materialTaskEvidenceFingerprints,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";
import { sanitizePublicResult } from "./public-result.mjs";

const runCycle = resolve(import.meta.dirname, "run-cycle.mjs");

function campaignTasks(count, prefix) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    family: "fixture",
    category: ["research", "coding", "tool-call", "terminal"][index % 4],
    prompt: `Return the public observation for ${prefix} task ${index}.`,
    evaluator: { privateExpected: `${prefix}-expected-${index}` },
  }));
}

function fixture(t, count, prefix) {
  const root = mkdtempSync(join(tmpdir(), `omega-cycle-ledger-${prefix}-`));
  const corpusPath = resolve(root, "corpus.json");
  const runsDir = resolve(root, "runs");
  const databasePath = resolve(runsDir, ".private", "campaign.sqlite");
  const tasks = campaignTasks(count, prefix);
  writeFileSync(corpusPath, `${JSON.stringify(tasks, null, 2)}\n`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, corpusPath, runsDir, databasePath, tasks };
}

function writeFakeNode(root, lines) {
  const binDir = resolve(root, "bin");
  const nodePath = resolve(binDir, "node");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(nodePath, `${lines.join("\n")}\n`);
  chmodSync(nodePath, 0o755);
  return binDir;
}

function cycleArgs(fixtureValue, label) {
  return [
    runCycle,
    "--corpus",
    fixtureValue.corpusPath,
    "--label",
    label,
    "--backend",
    "codex",
    "--runs-dir",
    fixtureValue.runsDir,
    "--campaign-db",
    fixtureValue.databasePath,
    "--campaign-lease-ms",
    "10000",
    "--skip-attempted",
    fixtureValue.runsDir,
    "--no-readiness",
    "--no-preflight",
    "--allow-concurrent",
  ];
}

function acceptedPrivateResult(task, sourceCorpusSha256, rawPath, rawBytes) {
  return {
    id: task.id,
    family: task.family,
    category: task.category,
    fingerprints: materialTaskEvidenceFingerprints(task, sourceCorpusSha256),
    campaign: {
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
        path: rawPath,
        sizeBytes: Buffer.byteLength(rawBytes),
        sha256: sha256Hex(rawBytes),
      },
    },
    verdict: { ok: true, submitEchoed: true, answer: `Public answer for ${task.id}.` },
    diag: { providerError: false, answered: true },
    evaluator: { privateExpected: task.evaluator.privateExpected },
    summary: { uiOk: true, taskOk: true, reason: "pass" },
  };
}

function launchCycle(args, env) {
  const child = spawn(process.execPath, args, { encoding: "utf8", env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  return {
    child,
    result: new Promise((resolvePromise) => {
      child.once("close", (status, signal) => resolvePromise({ status, signal, stdout, stderr }));
    }),
  };
}

async function waitForFiles(paths, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (paths.some((path) => !existsSync(path))) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${paths.join(", ")}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

test("sanitized public results compose with persisted ledger completion without reselection", (t) => {
  const value = fixture(t, 8, "composition");
  const runDir = resolve(value.runsDir, "accepted-cycle");
  const privateDir = resolve(runDir, ".private");
  const privateResultPath = resolve(privateDir, "result.json");
  const publicResultPath = resolve(runDir, "result.json");
  const fakeOutputPath = resolve(value.root, "batch-output.json");
  mkdirSync(privateDir, { recursive: true });

  const ledger = new CampaignLedger(value.databasePath);
  const campaign = ledger.initializeCorpus(value.corpusPath);
  const nextRows = ledger.status(campaign.sourceCorpusSha256, { limit: 8 }).tasks.slice(0, 4);
  ledger.close();
  const byFingerprint = new Map(value.tasks.map((task) => [materialTaskFingerprint(task), task]));
  const privateResults = nextRows.map((row) => {
    const task = byFingerprint.get(row.materialTaskSha256);
    const rawName = `${row.materialTaskSha256}.raw`;
    const rawPath = `.private/${rawName}`;
    const rawBytes = `exact PTY evidence for ${task.id}\n`;
    writeFileSync(resolve(privateDir, rawName), rawBytes);
    return acceptedPrivateResult(task, campaign.sourceCorpusSha256, rawPath, rawBytes);
  });
  const privateOutput = {
    label: "accepted-cycle",
    runDir,
    status: "completed",
    credentials: { token: "PRIVATE_RESULT_TOKEN" },
    results: privateResults,
  };
  const publicOutput = sanitizePublicResult(privateOutput);
  writeFileSync(privateResultPath, `${JSON.stringify(privateOutput, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(publicResultPath, `${JSON.stringify(publicOutput, null, 2)}\n`);
  writeFileSync(fakeOutputPath, `${JSON.stringify(publicOutput, null, 2)}\n`);
  const serializedPublic = JSON.stringify(publicOutput);
  assert.doesNotMatch(serializedPublic, /raw_pty|PRIVATE_RESULT_TOKEN|privateExpected/u);

  const fakeBin = writeFakeNode(value.root, [
    "#!/bin/sh",
    "set -eu",
    "case \"$1\" in",
    "  *batch-drive.mjs) cat \"$FAKE_BATCH_OUTPUT\" ;;",
    "  *) exit 90 ;;",
    "esac",
  ]);
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    FAKE_BATCH_OUTPUT: fakeOutputPath,
    OMEGA_BIN: "/usr/bin/true",
  };
  const acceptedRun = spawnSync(process.execPath, cycleArgs(value, "accepted-cycle"), {
    encoding: "utf8",
    env,
  });
  assert.equal(acceptedRun.status, 0, acceptedRun.stderr || acceptedRun.stdout);
  const acceptedCyclePath = resolve(runDir, "cycle.json");
  const acceptedCycle = JSON.parse(readFileSync(acceptedCyclePath, "utf8"));
  assert.equal(acceptedCycle.status, "completed");
  assert.equal(acceptedCycle.campaignSettlement.completed, 4);
  assert.equal(acceptedCycle.campaignLedger.states.executed, 4);
  assert.doesNotMatch(readFileSync(acceptedCyclePath, "utf8"), /raw_pty|PRIVATE_RESULT_TOKEN|privateExpected|campaign\.sqlite/u);

  const verifyCompletion = new CampaignLedger(value.databasePath);
  const completedFingerprints = new Set(nextRows.map((row) => row.materialTaskSha256));
  assert.equal(verifyCompletion.summary(campaign.sourceCorpusSha256).states.executed, 4);
  verifyCompletion.close();

  writeFileSync(fakeOutputPath, `${JSON.stringify({ status: "deferred", results: [] })}\n`);
  const nextRun = spawnSync(process.execPath, cycleArgs(value, "next-cycle"), {
    encoding: "utf8",
    env,
  });
  assert.equal(nextRun.status, 1, nextRun.stderr || nextRun.stdout);
  const nextCycle = JSON.parse(readFileSync(resolve(value.runsDir, "next-cycle", "cycle.json"), "utf8"));
  const nextFingerprints = nextCycle.selected.map((task) => task.fingerprints.materialTaskSha256);
  assert.equal(nextFingerprints.length, 4);
  assert.equal(new Set(nextFingerprints).size, 4);
  assert.ok(nextFingerprints.every((fingerprint) => !completedFingerprints.has(fingerprint)));
});

test("concurrent run-cycle launches hold disjoint exact-four ledger claims", async (t) => {
  const value = fixture(t, 12, "concurrent");
  const setupLedger = new CampaignLedger(value.databasePath);
  setupLedger.initializeCorpus(value.corpusPath);
  setupLedger.close();
  const gatePath = resolve(value.root, "batch-gate");
  const fakeBin = writeFakeNode(value.root, [
    "#!/bin/sh",
    "set -eu",
    "case \"$1\" in",
    "  *batch-drive.mjs)",
    "    : > \"$TUI_SIM_RUN_DIR/batch-ready\"",
    "    while [ ! -e \"$FAKE_BATCH_GATE\" ]; do sleep 0.01; done",
    "    printf '%s\\n' '{\"status\":\"deferred\",\"results\":[]}'",
    "    ;;",
    "  *) exit 90 ;;",
    "esac",
  ]);
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    FAKE_BATCH_GATE: gatePath,
    OMEGA_BIN: "/usr/bin/true",
  };
  const first = launchCycle(cycleArgs(value, "concurrent-a"), env);
  const second = launchCycle(cycleArgs(value, "concurrent-b"), env);
  t.after(() => {
    if (existsSync(value.root)) writeFileSync(gatePath, "release\n");
    first.child.kill("SIGTERM");
    second.child.kill("SIGTERM");
  });

  const readyPaths = [
    resolve(value.runsDir, "concurrent-a", "batch-ready"),
    resolve(value.runsDir, "concurrent-b", "batch-ready"),
  ];
  try {
    await waitForFiles(readyPaths);
    const selectedA = JSON.parse(readFileSync(resolve(value.runsDir, "concurrent-a", "selected-batch.json"), "utf8"));
    const selectedB = JSON.parse(readFileSync(resolve(value.runsDir, "concurrent-b", "selected-batch.json"), "utf8"));
    const fingerprintsA = selectedA.map((task) => task.fingerprints.materialTaskSha256);
    const fingerprintsB = selectedB.map((task) => task.fingerprints.materialTaskSha256);
    assert.equal(fingerprintsA.length, 4);
    assert.equal(fingerprintsB.length, 4);
    assert.equal(new Set(fingerprintsA).size, 4);
    assert.equal(new Set(fingerprintsB).size, 4);
    assert.equal(new Set([...fingerprintsA, ...fingerprintsB]).size, 8);
  } finally {
    writeFileSync(gatePath, "release\n");
  }

  const [resultA, resultB] = await Promise.all([first.result, second.result]);
  assert.equal(resultA.status, 1, resultA.stderr || resultA.stdout);
  assert.equal(resultB.status, 1, resultB.stderr || resultB.stdout);
  const verify = new CampaignLedger(value.databasePath);
  const campaign = verify.initializeCorpus(value.corpusPath);
  const summary = verify.summary(campaign.sourceCorpusSha256);
  verify.close();
  assert.equal(summary.states.deferred, 8);
  assert.equal(summary.states.pending, 4);
  assert.equal(summary.activeLeases, 0);
  assert.equal(summary.attempts.claims, 8);
});
