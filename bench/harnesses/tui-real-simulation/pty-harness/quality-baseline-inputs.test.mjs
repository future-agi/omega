import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  QualityBaselineInputsError,
  assembleQualityBaselineInputs,
  writeQualityBaselineInputsAtomic,
} from "./quality-baseline-inputs.mjs";

function result({
  id = "task-1",
  material = "a".repeat(64),
  corpus = "b".repeat(64),
  category = "browser",
  backend = "codex",
  model = "gpt-5.6-terra",
  evaluator = {},
  summary = { uiOk: true, taskOk: true },
  objectiveEvidence = {},
  provenance = {},
  attemptId,
  campaign = {},
  diag = {},
} = {}) {
  const { provider: campaignProvider = {}, ...campaignState } = campaign;
  const value = {
    id,
    category,
    fingerprints: {
      materialFingerprintAlgorithm: "sha256",
      materialTaskSha256: material,
      sourceCorpusSha256: corpus,
    },
    campaign: {
      provider_attempted: true,
      executed: true,
      accepted: true,
      evaluator_ran: true,
      provider: {
        backend,
        model,
        effort: "xhigh",
        mock: false,
        oauth: {
          kind: "omega-runtime-oauth-witness/v1",
          source: "stored-connect-read-after-provider-attempt",
          accountBindingSha256: "f".repeat(64),
        },
        ...campaignProvider,
      },
      raw_pty: { ok: true, path: "capture.raw", sizeBytes: 1, sha256: "c".repeat(64) },
      raw_actions: { ok: true, path: "capture.raw.actions.jsonl" },
      raw_timeline: { ok: true, captureBound: true, artifact: "capture.xterm-timeline.json.gz", receipt: {} },
      ...campaignState,
    },
    summary,
    objectiveEvidence,
    provenance,
    diag,
  };
  if (evaluator !== null) {
    value.evaluator = { ran: true, pass: true, taskId: id, resultId: material, kind: "native-grader/v1", ...evaluator };
  }
  if (attemptId !== undefined) value.attemptId = attemptId;
  return value;
}

async function fixture(values) {
  const root = await mkdtemp(join(tmpdir(), "omega-quality-inputs-"));
  const files = [];
  for (const [index, value] of values.entries()) {
    const path = join(root, `result-${index}.json`);
    await writeFile(path, JSON.stringify(value), "utf8");
    files.push(path);
  }
  return { root, files };
}

const dependencies = { verifyEvidence: () => true };

test("produces deterministic output regardless of explicit input order", async () => {
  const { files } = await fixture([
    result({ id: "b", material: "d".repeat(64), category: "coding" }),
    result({ id: "a", material: "e".repeat(64), category: "browser" }),
  ]);
  const left = await assembleQualityBaselineInputs({ inputs: files }, dependencies);
  const right = await assembleQualityBaselineInputs({ inputs: [...files].reverse() }, dependencies);
  assert.deepEqual(left, right);
  assert.equal(left.population.attempts, 2);
});

test("deduplicates the same bound attempt/task identity", async () => {
  const duplicate = result();
  const { files } = await fixture([duplicate, duplicate]);
  const output = await assembleQualityBaselineInputs({ inputs: files }, dependencies);
  assert.equal(output.population.attempts, 1);
  assert.equal(output.population.uniqueTasks, 1);
});

test("rejects mock providers, unbound OAuth witnesses, and missing evaluator verdicts", async () => {
  const noWitness = result();
  delete noWitness.campaign.provider.oauth;
  const unboundWitness = result();
  delete unboundWitness.campaign.provider.oauth.accountBindingSha256;
  const noVerdict = result({ evaluator: { pass: undefined, taskPassed: undefined } });
  for (const value of [result({ backend: "mock-provider" }), noWitness, unboundWitness, noVerdict]) {
    const { files } = await fixture([value]);
    await assert.rejects(() => assembleQualityBaselineInputs({ inputs: files }, dependencies), QualityBaselineInputsError);
  }
});

test("counts failed UI, grader, and provider attempts in the quality denominators", async () => {
  const rows = [
    result({
      id: "ui-failure",
      material: "1".repeat(64),
      category: "browser",
      evaluator: { pass: true },
      summary: { uiOk: false, taskOk: false },
    }),
    result({
      id: "grader-failure",
      material: "2".repeat(64),
      category: "coding",
      evaluator: { pass: false },
      summary: { uiOk: true, taskOk: false },
    }),
    result({
      id: "provider-failure",
      material: "3".repeat(64),
      category: "research",
      evaluator: null,
      campaign: {
        accepted: false,
        executed: false,
        evaluator_ran: false,
        failure_kind: "provider",
      },
      diag: { providerError: true },
      summary: { uiOk: false, taskOk: false, reason: "provider-error" },
    }),
  ];
  const { files } = await fixture(rows);
  const output = await assembleQualityBaselineInputs({ inputs: files }, dependencies);
  assert.deepEqual(
    {
      attempts: output.population.attempts,
      providerErrors: output.population.providerErrors,
      taskPassed: output.population.taskPassed,
      uiPassed: output.population.uiPassed,
    },
    { attempts: 3, providerErrors: 1, taskPassed: 0, uiPassed: 1 },
  );
  assert.equal(output.population.categories.research.providerErrors, 1);
  assert(output.releaseReadiness.reasons.includes("provider_error_rate_above_release_maximum"));
});

test("resolves evidence beside the run root when the retained result is under .private", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-quality-private-result-"));
  const privateDirectory = join(root, ".private");
  const privateResult = join(privateDirectory, "result.json");
  await mkdir(privateDirectory);
  await writeFile(join(root, "capture.raw"), "x", "utf8");
  await writeFile(privateResult, JSON.stringify(result()), "utf8");

  let verified = false;
  await assembleQualityBaselineInputs(
    { inputs: [privateResult] },
    {
      verifyEvidence: async (value, artifactPath, context) => {
        assert.equal(artifactPath, privateResult);
        assert.equal(context.evidenceRoot, root);
        assert.equal(await readFile(join(context.evidenceRoot, value.campaign.raw_pty.path), "utf8"), "x");
        verified = true;
        return true;
      },
    },
  );
  assert.equal(verified, true);
});

test("requires the retained evidence verifier to return explicit success", async () => {
  const { files } = await fixture([result()]);
  await assert.rejects(
    () => assembleQualityBaselineInputs({ inputs: files }, { verifyEvidence: () => false }),
    (cause) => cause.code === "pty_evidence_invalid",
  );
});

test("rejects evaluator task/result identity mismatch", async () => {
  const { files } = await fixture([result({ evaluator: { taskId: "other-task" } })]);
  await assert.rejects(
    () => assembleQualityBaselineInputs({ inputs: files }, dependencies),
    (cause) => cause.code === "evaluator_identity_mismatch",
  );
});

test("rejects missing and unknown categories unless explicitly mapped", async () => {
  const missing = await fixture([result({ category: "" })]);
  await assert.rejects(() => assembleQualityBaselineInputs({ inputs: missing.files }, dependencies), /category/);
  const unknown = await fixture([result({ category: "computer-use" })]);
  await assert.rejects(() => assembleQualityBaselineInputs({ inputs: unknown.files }, dependencies), /Unknown quality category/);
  const output = await assembleQualityBaselineInputs({ inputs: unknown.files, categoryMap: { "computer-use": "browser" } }, dependencies);
  assert.equal(output.population.categories.browser.attempts, 1);
});

test("derives objectives only from observed evidence", async () => {
  const allEvidence = {
    final50FreezeVerified: true,
    final50TaskCount: 50,
    ongoingTaskInteraction: true,
    organIntegration: true,
    repeatBatchLoop: true,
    taskQualityProgress: true,
  };
  const rows = ["browser", "coding", "research", "terminal", "tool-call", "tool-use"].map((category, index) =>
    result({ id: `task-${category}`, material: String(index).repeat(64), category, objectiveEvidence: allEvidence }),
  );
  const { files } = await fixture(rows);
  const output = await assembleQualityBaselineInputs({ inputs: files }, dependencies);
  assert.equal(output.objectiveAudit.complete, true);
  assert.deepEqual(output.objectiveAudit.requirements.map((item) => item.status), Array(9).fill("pass"));
  assert.equal(output.releaseReadiness.ready, false);
});

test("authorizes only an exact 50-task retained result set", async () => {
  const categories = ["browser", "coding", "research", "terminal", "tool-call", "tool-use"];
  const objectiveEvidence = {
    final50FreezeVerified: true,
    final50TaskCount: 50,
    ongoingTaskInteraction: true,
    organIntegration: true,
    repeatBatchLoop: true,
    taskQualityProgress: true,
  };
  const rows = Array.from({ length: 50 }, (_, index) => result({
    id: `final-50-task-${index + 1}`,
    material: (index + 1).toString(16).padStart(64, "0"),
    category: categories[index % categories.length],
    objectiveEvidence,
  }));
  const { files } = await fixture(rows);
  const output = await assembleQualityBaselineInputs({ inputs: files }, dependencies);

  assert.equal(output.population.attempts, 50);
  assert.equal(output.population.uniqueTasks, 50);
  assert.equal(output.objectiveAudit.complete, true);
  assert.deepEqual(output.releaseReadiness, { ready: true, reasons: [] });
});

test("reports unmet objectives without inferring quality progress from a passing task", async () => {
  const { files } = await fixture([result()]);
  const output = await assembleQualityBaselineInputs({ inputs: files }, dependencies);
  const qualityProgress = output.objectiveAudit.requirements.find(({ id }) => id === "task_quality_progress");
  assert.equal(qualityProgress.status, "blocked");
  assert(output.objectiveAudit.unmetObjectives.includes("task_quality_progress"));
  assert(output.objectiveAudit.unmetObjectives.includes("final_50_release_gate"));
  assert.equal(output.objectiveAudit.complete, false);
});

test("rejects credential-bearing values and symbolic links", async () => {
  const secret = result();
  secret.providerToken = "sk-this-must-never-be-retained";
  const unsafe = await fixture([secret]);
  await assert.rejects(() => assembleQualityBaselineInputs({ inputs: unsafe.files }, dependencies), /credential-bearing/);
  const linked = join(unsafe.root, "linked.json");
  await symlink(unsafe.files[0], linked);
  await assert.rejects(() => assembleQualityBaselineInputs({ inputs: [linked] }, dependencies), /symbolic link/);
});

test("writes output atomically and leaves an existing output intact on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-quality-output-"));
  const output = join(root, "inputs.json");
  await writeFile(output, "old", "utf8");
  const io = { async rename() { throw new Error("rename failed"); } };
  await assert.rejects(() => writeQualityBaselineInputsAtomic(output, { ok: true }, { io }), /written atomically/);
  assert.equal(await readFile(output, "utf8"), "old");
  await writeQualityBaselineInputsAtomic(output, { ok: true });
  assert.match(await readFile(output, "utf8"), /"ok": true/);
});
