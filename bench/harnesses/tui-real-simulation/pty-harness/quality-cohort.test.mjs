import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  QUALITY_COHORT_MINIMUM_PER_CATEGORY,
  QUALITY_COHORT_REQUIRED_CATEGORIES,
  QUALITY_COHORT_SIZE,
  QualityCohortError,
  createQualityCohort,
} from "./quality-cohort.mjs";
import { verifyMaterialTaskEvidenceBinding } from "./corpus-task-fingerprint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const qualityCohortCli = resolve(here, "quality-cohort.mjs");

function corpusTasks(counts = {}) {
  const tasks = [];
  for (const category of QUALITY_COHORT_REQUIRED_CATEGORIES) {
    const count = counts[category] ?? 20;
    for (let index = 0; index < count; index += 1) {
      tasks.push({
        id: `${category}-${String(index + 1).padStart(3, "0")}`,
        category,
        family: `${category}-fixture`,
        prompt: `Complete ${category} quality task ${index + 1}.`,
        evaluator: {
          kind: "exact",
          expected: `${category}-answer-${index + 1}`,
        },
        runnable: true,
      });
    }
  }
  return tasks;
}

function corpusBytes(tasks) {
  return Buffer.from(`${JSON.stringify(tasks, null, 2)}\n`, "utf8");
}

test("materializes a deterministic, batch-drive-compatible 50-attempt cohort", () => {
  const bytes = corpusBytes(corpusTasks());
  const first = createQualityCohort(bytes, { seed: "release-alpha" });
  const second = createQualityCohort(bytes, { seed: "release-alpha" });
  const otherSeed = createQualityCohort(bytes, { seed: "release-beta" });

  assert.deepEqual(first, second);
  assert.notEqual(
    first.manifest.cohortFingerprint,
    otherSeed.manifest.cohortFingerprint,
  );
  assert.equal(first.spec.length, QUALITY_COHORT_SIZE);
  assert.equal(first.manifest.attemptCount, QUALITY_COHORT_SIZE);

  const taskIds = new Set(first.spec.map((task) => task.id));
  const attemptIds = new Set(first.spec.map((task) => task.attemptId));
  assert.equal(taskIds.size, QUALITY_COHORT_SIZE);
  assert.equal(attemptIds.size, QUALITY_COHORT_SIZE);
  assert.notDeepEqual(
    first.spec.map((task) => task.id),
    otherSeed.spec.map((task) => task.id),
  );

  for (const category of QUALITY_COHORT_REQUIRED_CATEGORIES) {
    assert.ok(
      first.manifest.categoryCounts[category] >=
        QUALITY_COHORT_MINIMUM_PER_CATEGORY,
      `${category} must meet the release quota`,
    );
  }
  for (const [index, task] of first.spec.entries()) {
    assert.equal(verifyMaterialTaskEvidenceBinding(task).status, "verified");
    assert.equal(task.qualityCohort.ordinal, index + 1);
    assert.equal(
      task.qualityCohort.cohortFingerprint,
      first.manifest.cohortFingerprint,
    );
    assert.equal(task.qualityCohort.attemptId, task.attemptId);
  }
});

test("fails explicitly when one required category cannot meet its quota", () => {
  const counts = Object.fromEntries(
    QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => [category, 20]),
  );
  counts["tool-use"] = QUALITY_COHORT_MINIMUM_PER_CATEGORY - 1;

  assert.throws(
    () => createQualityCohort(corpusBytes(corpusTasks(counts)), { seed: "7" }),
    (error) => {
      assert.ok(error instanceof QualityCohortError);
      assert.equal(error.code, "CATEGORY_QUOTA_UNSATISFIED");
      assert.equal(error.details.availableByCategory["tool-use"], 4);
      return true;
    },
  );
});

test("fails explicitly when fewer than 50 unique eligible tasks exist", () => {
  const counts = Object.fromEntries(
    QUALITY_COHORT_REQUIRED_CATEGORIES.map((category) => [category, 8]),
  );
  counts.browser = 9;

  assert.throws(
    () =>
      createQualityCohort(corpusBytes(corpusTasks(counts)), {
        seed: "not-enough",
      }),
    (error) => {
      assert.ok(error instanceof QualityCohortError);
      assert.equal(error.code, "COHORT_SIZE_UNSATISFIED");
      assert.equal(error.details.available, 49);
      return true;
    },
  );
});

test("rejects duplicate source task and material identities", () => {
  const duplicateId = corpusTasks();
  duplicateId.push({
    ...duplicateId[0],
    prompt: "A different material task with the same source id.",
  });
  assert.throws(
    () => createQualityCohort(corpusBytes(duplicateId)),
    (error) =>
      error instanceof QualityCohortError &&
      error.code === "DUPLICATE_TASK_ID",
  );

  const duplicateMaterial = corpusTasks();
  duplicateMaterial.push({
    ...duplicateMaterial[0],
    id: "different-id-same-material",
  });
  assert.throws(
    () => createQualityCohort(corpusBytes(duplicateMaterial)),
    (error) =>
      error instanceof QualityCohortError &&
      error.code === "DUPLICATE_MATERIAL_TASK",
  );
});

test("CLI writes the direct JSON-array spec and reports its stable fingerprint", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-quality-cohort-"));
  try {
    const corpusPath = resolve(root, "corpus.json");
    const specPath = resolve(root, "quality-spec.json");
    writeFileSync(corpusPath, corpusBytes(corpusTasks()));

    const run = spawnSync(
      process.execPath,
      [
        qualityCohortCli,
        corpusPath,
        "--seed",
        "cli-seed",
        "--out",
        specPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stdout, "");
    assert.match(
      run.stderr,
      /^quality cohort [a-f0-9]{64}: 50 attempts;/u,
    );

    const spec = JSON.parse(readFileSync(specPath, "utf8"));
    assert.ok(Array.isArray(spec));
    assert.equal(spec.length, QUALITY_COHORT_SIZE);
    assert.equal(
      new Set(spec.map((task) => task.attemptId)).size,
      QUALITY_COHORT_SIZE,
    );
    assert.ok(
      spec.every(
        (task) => verifyMaterialTaskEvidenceBinding(task).status === "verified",
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
