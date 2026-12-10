import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import test from "node:test";
import {
  CAMPAIGN_TASK_RUNNER_PROTOCOL,
  COORDINATOR_TASK_FINGERPRINT_ALGORITHM,
  MAX_ENVELOPE_BYTES,
  createBatchDriveLauncher,
  readCampaignTaskEnvelope,
  runCampaignTaskEnvelope,
} from "./campaign-task-runner.mjs";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  canonicalJson,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";

const sourceCorpusSha256 = "a".repeat(64);
const requiredModel = "gpt-test-required";

function envelope(overrides = {}) {
  const task = {
    id: "task-1",
    family: "fixture",
    prompt: "Return the fixture answer.",
    evaluator: { privateExpected: "ok" },
    requiredModel,
  };
  const materialTaskSha256 = materialTaskFingerprint(task);
  return {
    protocol: CAMPAIGN_TASK_RUNNER_PROTOCOL,
    campaign: { sourceCorpusSha256, materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM },
    claim: {
      materialTaskSha256, corpusIndex: 0, taskId: task.id, logicalShard: 0,
      attempts: { claims: 1, executions: 1, deferrals: 0, leaseRecoveries: 0 },
      lease: { owner: "test", leaseId: "lease", fence: 1 },
    },
    task,
    ...overrides,
  };
}

function canonicalEnvelope() {
  const input = envelope();
  input.campaign.materialFingerprintAlgorithm = COORDINATOR_TASK_FINGERPRINT_ALGORITHM;
  input.claim.materialTaskSha256 = sha256Hex(canonicalJson(input.task));
  return input;
}

function resultFor(input, overrides = {}) {
  return {
    status: "completed",
    results: [{
      id: input.task.id,
      fingerprints: {
        materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
        materialTaskSha256: materialTaskFingerprint(input.task),
        sourceCorpusSha256: input.campaign.sourceCorpusSha256,
      },
      campaign: { accepted: true, executed: true, provider_attempted: true, evaluator_ran: true },
      summary: { uiOk: true, taskOk: true },
      ...overrides,
    }],
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "campaign-task-runner-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function launcher(result, options = {}) {
  return async ({ runDir, privateDir, specPath }) => {
    const spec = JSON.parse(readFileSync(specPath, "utf8"));
    assert.equal(spec.length, 1);
    if (options.writeResults !== false) {
      writeFileSync(join(runDir, "result.json"), `${JSON.stringify(result)}\n`);
      writeFileSync(join(privateDir, "result.json"), `${JSON.stringify(result)}\n`);
    }
    return { code: options.code ?? 0, failureCode: options.failureCode, stdout: options.stdout ?? JSON.stringify(result), stderr: options.stderr ?? "" };
  };
}

test("runs a bound one-task batch and retains only canonical evidence references", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const result = await runCampaignTaskEnvelope(input, { outputRoot: root, launchBatchDrive: launcher(resultFor(input)) });
  assert.equal(result.status, "executed");
  assert.equal(isAbsolute(result.evidence.path), true);
  const path = result.evidence.path;
  const evidence = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(evidence.materialTaskSha256, input.claim.materialTaskSha256);
  assert.equal(evidence.outcomes.uiOk, true);
  assert.equal(evidence.outcomes.taskOk, true);
  assert.equal(evidence.artifacts.privateResult.path, ".private/result.json");
  assert.equal(JSON.stringify(result.evidence.metadata).includes("privateExpected"), false);
  assert.equal(relative(root, path), `${input.claim.materialTaskSha256}/attempt-1/campaign-evidence.json`);
});

test("accepts the coordinator canonical fingerprint while binding batch results to material execution identity", async (t) => {
  const root = fixture(t);
  const input = canonicalEnvelope();
  const result = await runCampaignTaskEnvelope(input, {
    outputRoot: root,
    launchBatchDrive: launcher(resultFor(input)),
  });
  assert.equal(result.status, "executed");
  assert.equal(result.evidence.metadata.coordinatorIdentity.materialFingerprintAlgorithm, COORDINATOR_TASK_FINGERPRINT_ALGORITHM);
  assert.equal(result.evidence.metadata.coordinatorIdentity.materialTaskSha256, input.claim.materialTaskSha256);
  assert.equal(result.evidence.metadata.batchIdentity.materialFingerprintAlgorithm, MATERIAL_TASK_FINGERPRINT_ALGORITHM);
  assert.equal(result.evidence.metadata.batchIdentity.materialTaskSha256, materialTaskFingerprint(input.task));

  const tampered = structuredClone(input);
  tampered.task.prompt = "Tampered after the coordinator claim.";
  await assert.rejects(
    async () => runCampaignTaskEnvelope(tampered, { outputRoot: root, launchBatchDrive: launcher(resultFor(tampered)) }),
    /claim material identity does not match task/u,
  );
});

test("forwards the task-required model explicitly and ignores ambient model guesses", async (t) => {
  const root = fixture(t);
  const input = canonicalEnvelope();
  let observed;
  const result = await runCampaignTaskEnvelope(input, {
    outputRoot: root,
    env: { TUI_SIM_MODEL: "ambient-model-must-not-win" },
    launchBatchDrive: async (context) => {
      observed = context;
      return await launcher(resultFor(input))(context);
    },
  });
  assert.equal(result.status, "executed");
  assert.equal(observed.requiredModel, requiredModel);
  assert.equal(observed.env.TUI_SIM_REQUIRED_MODEL, requiredModel);
  assert.equal(result.evidence.metadata.requiredModel, requiredModel);
});

test("the spawned batch launcher appends an explicit model argument", async (t) => {
  const root = fixture(t);
  const scriptPath = join(root, "capture-model.mjs");
  writeFileSync(scriptPath, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));\n");
  const launch = createBatchDriveLauncher({ batchDrivePath: scriptPath });
  const output = await launch({
    specPath: join(root, "spec.json"),
    label: "fixture-label",
    requiredModel,
    env: process.env,
  });
  assert.equal(output.code, 0);
  assert.deepEqual(JSON.parse(output.stdout.toString("utf8")).argv.slice(-2), ["--model", requiredModel]);
});

test("uses only an explicit required-model policy fallback and otherwise fails closed", async (t) => {
  const root = fixture(t);
  const input = envelope();
  delete input.task.requiredModel;
  input.claim.materialTaskSha256 = materialTaskFingerprint(input.task);
  let observedModel;
  const withPolicy = await runCampaignTaskEnvelope(input, {
    outputRoot: root,
    env: { TUI_SIM_REQUIRED_MODEL: "policy-model" },
    launchBatchDrive: async (context) => {
      observedModel = context.requiredModel;
      return await launcher(resultFor(input))(context);
    },
  });
  assert.equal(withPolicy.status, "executed");
  assert.equal(observedModel, "policy-model");

  const missing = envelope();
  delete missing.task.requiredModel;
  missing.claim.materialTaskSha256 = materialTaskFingerprint(missing.task);
  const blocked = await runCampaignTaskEnvelope(missing, {
    outputRoot: join(root, "missing"),
    env: { TUI_SIM_MODEL: "ambient-model-must-not-be-used" },
    launchBatchDrive: async () => assert.fail("launcher must not run without an explicit required model"),
  });
  assert.deepEqual(blocked, {
    status: "blocked_setup",
    reason: "campaign-required-model-unavailable",
    details: { code: "REQUIRED_MODEL_UNAVAILABLE" },
  });
});

test("rejects malformed and oversized stdin envelopes before a batch can run", async () => {
  await assert.rejects(readCampaignTaskEnvelope(Readable.from(["{not-json"])), /exactly one JSON object/u);
  await assert.rejects(readCampaignTaskEnvelope(Readable.from(["x".repeat(MAX_ENVELOPE_BYTES + 1)])), /exceeds input limit/u);
});

test("fails closed to deferred when a batch result is bound to a different task", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const wrong = resultFor(input);
  wrong.results[0].fingerprints.materialTaskSha256 = "b".repeat(64);
  const result = await runCampaignTaskEnvelope(input, { outputRoot: root, launchBatchDrive: launcher(wrong) });
  assert.deepEqual(result, { status: "deferred", reason: "batch-result-invalid", details: { code: "RESULT_IDENTITY_MISMATCH" } });
});

test("counts provider-attempt failures and retains classified evidence with a safe cooldown", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const deferred = resultFor(input, {
    campaign: {
      accepted: false, executed: true, provider_attempted: true, evaluator_ran: true, deferred: true, failure_kind: "provider",
      providerCooldown: { untilMs: 1234, providerKey: "openai", reason: "RATE_LIMIT", metadata: { retryAfterMs: 1000, statusCode: 429, class: "RATE_LIMIT" } },
    },
    summary: { uiOk: false, taskOk: false },
  });
  const result = await runCampaignTaskEnvelope(input, { outputRoot: root, launchBatchDrive: launcher(deferred) });
  assert.equal(result.status, "executed");
  assert.equal(result.reason, "batch-provider-failure-counted");
  assert.equal(isAbsolute(result.evidence.path), true);
  assert.equal(result.evidence.metadata.classification.kind, "provider_failure");
  assert.equal(result.evidence.metadata.classification.countedAttempt, true);
  assert.equal(result.evidence.metadata.classification.providerError, true);
  assert.deepEqual(result.evidence.metadata.classification.providerCooldown, {
    untilMs: 1234,
    providerKey: "openai",
    reason: "RATE_LIMIT",
    metadata: { retryAfterMs: 1000, statusCode: 429, class: "RATE_LIMIT" },
  });
  assert.equal(result.evidence.metadata.outcomes.uiOk, false);
  assert.equal(result.evidence.metadata.outcomes.taskOk, false);
  assert.equal(existsSync(result.evidence.path), true);
});

test("counts a typed provider launch failure with runner-owned evidence", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const result = await runCampaignTaskEnvelope(input, {
    outputRoot: root,
    launchBatchDrive: async () => ({
      code: 17,
      failureCode: "PROVIDER_RATE_LIMIT",
      stdout: "",
      stderr: "secret provider detail must not be retained",
    }),
  });
  assert.equal(result.status, "executed");
  assert.equal(result.evidence.metadata.classification.kind, "provider_failure");
  assert.equal(result.evidence.metadata.classification.source, "launcher");
  assert.deepEqual(result.evidence.metadata.artifacts, {});
  assert.equal(JSON.stringify(result.evidence.metadata).includes("secret provider detail"), false);
});

test("does not count an unproven generic network launch failure as a provider attempt", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const result = await runCampaignTaskEnvelope(input, {
    outputRoot: root,
    launchBatchDrive: async () => ({
      code: 17,
      failureCode: "NETWORK_UNREACHABLE",
      stdout: "",
      stderr: "",
    }),
  });
  assert.deepEqual(result, {
    status: "deferred",
    reason: "batch-launch-transient-failure",
    details: { code: "BATCH_LAUNCH_TRANSIENT" },
  });
});

test("maps batch setup failures to blocked_setup", async (t) => {
  const root = fixture(t);
  const input = envelope();
  const blocked = resultFor(input, { campaign: { accepted: false, setup_failed: true, executed: false, provider_attempted: false, evaluator_ran: false, failure_kind: "setup" } });
  const result = await runCampaignTaskEnvelope(input, { outputRoot: root, launchBatchDrive: launcher(blocked) });
  assert.deepEqual(result, { status: "blocked_setup", reason: "batch-setup-failed", details: { code: "BATCH_SETUP_FAILED" } });
});

test("contains output and path attacks without deriving paths from task ids", async (t) => {
  const root = fixture(t);
  const input = envelope();
  input.task.id = "../../escape";
  input.claim.taskId = input.task.id;
  input.claim.materialTaskSha256 = materialTaskFingerprint(input.task);
  const result = await runCampaignTaskEnvelope(input, { outputRoot: root, maxBatchOutputBytes: 32, launchBatchDrive: launcher(resultFor(input), { stdout: "x".repeat(33) }) });
  assert.deepEqual(result, { status: "blocked_setup", reason: "batch-output-limit", details: { code: "BATCH_OUTPUT_LIMIT" } });
  assert.equal(existsSync(join(root, "escape")), false);
  assert.ok(existsSync(join(root, input.claim.materialTaskSha256, "attempt-1")));
});
