import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  buildZclawbenchTasks,
  defaultZclawbenchCacheDir,
  defaultZclawbenchLockPath,
  extractFirstUserInstruction,
  validateZclawbenchLock,
  ZCLAWBENCH_FAMILY,
  ZCLAWBENCH_ORACLE_KIND,
  ZCLAWBENCH_TASKS,
  ZCLAWBENCH_TIMEOUT_MS,
  ZCLAWBENCH_TRAJECTORY_ROWS,
  ZCLAWBENCH_UNRUNNABLE_REASON,
  zclawbenchCacheFileName,
  zclawbenchCategorySlug,
  zclawbenchParquetCacheFileName,
  zclawbenchStubTask,
} from "./zclawbench-corpus.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * Replica of the select-batch.mjs gradeability predicate. Every stub record must
 * be excluded from runnable selection.
 */
function zclawbenchTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== ZCLAWBENCH_FAMILY) return true;
  return task?.runnable === true;
}

const CATEGORIES = [
  "Office & Daily Tasks",
  "Automation",
  "Development & Operations",
  "Information Search & Gathering",
  "Data Analysis",
  "Security",
];
const MODELS = ["model-a", "model-b", "model-c", "model-d", "model-e", "model-f"];

function fixtureInstruction(taskIndex, modelIndex) {
  // Mirror the real dataset property that instruction text drifts per model.
  return `Fixture instruction for task ${taskIndex}, prompt variant ${modelIndex % 2}. SECRET-CHECKLIST-${taskIndex}`;
}

function fixtureRows() {
  const rows = [];
  for (let modelIndex = 0; modelIndex < MODELS.length; modelIndex++) {
    for (let taskIndex = 1; taskIndex <= ZCLAWBENCH_TASKS; taskIndex++) {
      rows.push({
        task_id: `zcb_${String(taskIndex).padStart(3, "0")}`,
        task_category: CATEGORIES[taskIndex % CATEGORIES.length],
        model_name: MODELS[modelIndex],
        trajectory: JSON.stringify([
          { role: "user", content: [{ type: "text", text: fixtureInstruction(taskIndex, modelIndex) }] },
          { role: "assistant", content: [{ type: "text", text: `fixture answer ${taskIndex}` }] },
        ]),
      });
    }
  }
  return rows;
}

function fixtureSource(cacheDir, rows, pageSize = 100) {
  const parquetBytes = Buffer.from(`fixture-zclawbench-parquet-${rows.length}`);
  const source = {
    family: ZCLAWBENCH_FAMILY,
    dataset: "fixture/ZClawBench",
    revision: "0000000000000000000000000000000000000000",
    config: "default",
    rowsApi: "https://datasets-server.invalid/rows",
    pageSize,
    splits: {
      train: {
        rows: rows.length,
        tasks: ZCLAWBENCH_TASKS,
        parquetPath: "train.parquet",
        parquetSha256: sha256(parquetBytes),
      },
    },
    availability: { status: "harness-unreleased-judge-heavy", checkedAt: "2026-07-12" },
  };
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(resolve(cacheDir, zclawbenchParquetCacheFileName(source, "train")), parquetBytes);
  for (let offset = 0; offset < rows.length; offset += pageSize) {
    writeFileSync(
      resolve(cacheDir, zclawbenchCacheFileName(source, "train", offset)),
      JSON.stringify({
        num_rows_total: rows.length,
        rows: rows.slice(offset, offset + pageSize).map((row, index) => ({ row_idx: offset + index, row })),
      }),
    );
  }
  return source;
}

function writeFixtureLock(root, source) {
  const lockPath = resolve(root, "zclawbench.lock.json");
  writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, source }));
  return lockPath;
}

test("lock validation enforces schema, family, counts, sha shape, and honesty guard", () => {
  const parquetSha256 = sha256("bytes");
  const goodSource = {
    family: ZCLAWBENCH_FAMILY,
    dataset: "zai-org/ZClawBench",
    revision: "1827e7630e3650c27bc0189e099490824a05ce0a",
    config: "default",
    rowsApi: "https://datasets-server.huggingface.co/rows",
    pageSize: 100,
    splits: { train: { rows: ZCLAWBENCH_TRAJECTORY_ROWS, tasks: ZCLAWBENCH_TASKS, parquetPath: "train.parquet", parquetSha256 } },
    availability: { status: "harness-unreleased-judge-heavy", checkedAt: "2026-07-12" },
  };
  assert.equal(validateZclawbenchLock({ schemaVersion: 1, source: goodSource }).dataset, goodSource.dataset);
  assert.throws(() => validateZclawbenchLock({ schemaVersion: 2, source: goodSource }), /schemaVersion/);
  assert.throws(
    () => validateZclawbenchLock({ schemaVersion: 1, source: { ...goodSource, family: "clawbench" } }),
    /family/,
  );
  assert.throws(
    () => validateZclawbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { train: { ...goodSource.splits.train, rows: 695 } } },
    }),
    /exactly 696/,
  );
  assert.throws(
    () => validateZclawbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { train: { ...goodSource.splits.train, tasks: 100 } } },
    }),
    /exactly 116/,
  );
  assert.throws(
    () => validateZclawbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { train: { ...goodSource.splits.train, parquetSha256: "not-a-sha" } } },
    }),
    /sha256/,
  );
  assert.throws(
    () => validateZclawbenchLock({ schemaVersion: 1, source: { ...goodSource, availability: undefined } }),
    /availability/,
  );
  // Honesty guard: this stub refuses to build under a released-deterministic claim.
  assert.throws(
    () => validateZclawbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, availability: { status: "released-deterministic", checkedAt: "2026-07-12" } },
    }),
    /stub builder must be replaced/,
  );
});

test("shipped lock file matches the pinned unreleased status", () => {
  const lock = JSON.parse(readFileSync(defaultZclawbenchLockPath(), "utf8"));
  const source = validateZclawbenchLock(lock);
  assert.equal(source.dataset, "zai-org/ZClawBench");
  assert.equal(source.revision, "1827e7630e3650c27bc0189e099490824a05ce0a");
  assert.equal(source.splits.train.rows, ZCLAWBENCH_TRAJECTORY_ROWS);
  assert.equal(source.splits.train.tasks, ZCLAWBENCH_TASKS);
  assert.equal(
    source.splits.train.parquetSha256,
    "498e7c496f5cc22d706236e91e1c81d217a24148d95a0a2d079c05072aa83e75",
  );
  assert.equal(source.availability.status, "harness-unreleased-judge-heavy");
  assert.equal(source.runtime, null);
  assert.match(source.availability.harness, /preparing the code for open-source release/u);
  assert.ok(Array.isArray(source.availability.evidence) && source.availability.evidence.length >= 2);
});

test("cache file names are family-distinct", () => {
  const source = { revision: "1827e7630e3650c27bc0189e099490824a05ce0a" };
  assert.match(zclawbenchCacheFileName(source, "train", 0), /^zclawbench-.*-train-0\.json$/);
  assert.match(zclawbenchParquetCacheFileName(source, "train"), /^zclawbench-.*-train\.parquet$/);
});

test("category slugs map every official category and degrade safely", () => {
  assert.equal(zclawbenchCategorySlug("Office & Daily Tasks"), "office-daily");
  assert.equal(zclawbenchCategorySlug("Automation"), "automation");
  assert.equal(zclawbenchCategorySlug("Development & Operations"), "devops");
  assert.equal(zclawbenchCategorySlug("Information Search & Gathering"), "research");
  assert.equal(zclawbenchCategorySlug("Data Analysis"), "data-analysis");
  assert.equal(zclawbenchCategorySlug("Security"), "security");
  assert.equal(zclawbenchCategorySlug("Some Future Category!"), "some-future-category");
  assert.throws(() => zclawbenchCategorySlug(""), /task_category/);
});

test("trajectory instruction extraction handles string, parts, and junk", () => {
  const parts = JSON.stringify([{ role: "user", content: [{ type: "text", text: "hello" }] }]);
  assert.equal(extractFirstUserInstruction(parts), "hello");
  const plain = JSON.stringify([{ role: "system", content: "sys" }, { role: "user", content: "plain" }]);
  assert.equal(extractFirstUserInstruction(plain), "plain");
  assert.equal(extractFirstUserInstruction("not json"), null);
  assert.equal(extractFirstUserInstruction(JSON.stringify({ role: "user" })), null);
  assert.equal(extractFirstUserInstruction(JSON.stringify([{ role: "user", content: [{ type: "image" }] }])), null);
});

test("stub record shape: runnable:false, precise reason, redacted unavailable oracle", () => {
  const source = { dataset: "fixture/ZClawBench", revision: "0".repeat(40) };
  const task = zclawbenchStubTask({
    taskId: "zcb_007",
    taskCategory: "Security",
    models: ["model-b", "model-a", "model-a"],
    instructionVariants: ["variant two", "variant one", "variant one"],
  }, source);
  assert.equal(task.id, "zclawbench-zcb_007");
  assert.equal(task.family, ZCLAWBENCH_FAMILY);
  assert.equal(task.category, "security");
  assert.equal(task.timeout, ZCLAWBENCH_TIMEOUT_MS);
  assert.equal(task.longRunning, true);
  assert.equal(task.runnable, false);
  assert.equal(task.runnableReason, ZCLAWBENCH_UNRUNNABLE_REASON);
  assert.match(task.runnableReason, /harness\/dataset unreleased as of 07-12/u);
  assert.equal(task.oracle.kind, ZCLAWBENCH_ORACLE_KIND);
  assert.equal(task.oracle.operatorSide, true);
  assert.equal(task.oracle.redacted, true);
  assert.equal(task.oracle.available, false);
  assert.equal(task.oracle.grader, "unreleased-official-evaluator");
  assert.deepEqual(task.zclawbench.trajectoryModels, ["model-a", "model-b"]);
  assert.equal(task.zclawbench.instructionVariantCount, 2);
  assert.equal(
    task.zclawbench.instructionVariantsSha256,
    sha256(JSON.stringify(["variant one", "variant two"])),
  );
  assert.equal(task.source.sourceTaskId, "zcb_007");
  assert.equal(zclawbenchTaskIsRunnable(task), false);
  assert.equal(zclawbenchTaskIsRunnable({ family: "webarena" }), true);
});

test("no dataset text leaks: turns carry only the placeholder, never instruction variants", () => {
  const source = { dataset: "fixture/ZClawBench", revision: "0".repeat(40) };
  const variants = ["do the secret thing SECRET-CHECKLIST-9", "alternate secret wording"];
  const task = zclawbenchStubTask({
    taskId: "zcb_009",
    taskCategory: "Automation",
    models: MODELS,
    instructionVariants: variants,
  }, source);
  const turnText = task.turns.join("\n");
  for (const variant of variants) {
    assert.equal(turnText.includes(variant), false, "turn leaks instruction variant text");
  }
  assert.equal(turnText.includes("SECRET-CHECKLIST-9"), false);
  assert.match(turnText, /NOT RUNNABLE/u);
  assert.match(turnText, /zcb_009/u);
  assert.equal(task.sourcePrompt, task.turns[0]);
  // Public projection safety: the only dataset-derived material outside id and
  // category labels is a hash.
  assert.match(task.oracle.instructionVariantsSha256, /^[a-f0-9]{64}$/u);
});

test("offline fixture build is deterministic, unique, complete, and never runnable", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-zclawbench-"));
  try {
    const cacheDir = resolve(root, "cache");
    const source = fixtureSource(cacheDir, fixtureRows());
    const lockPath = writeFixtureLock(root, source);
    const first = await buildZclawbenchTasks({ lockPath, cacheDir, offline: true });
    const second = await buildZclawbenchTasks({ lockPath, cacheDir, offline: true });
    assert.equal(first.length, ZCLAWBENCH_TASKS);
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((task) => task.id)).size, ZCLAWBENCH_TASKS);
    assert.equal(new Set(first.map((task) => materialTaskFingerprint(task))).size, ZCLAWBENCH_TASKS);
    for (const task of first) {
      assert.equal(task.runnable, false);
      assert.equal(zclawbenchTaskIsRunnable(task), false);
      assert.equal(task.zclawbench.instructionVariantCount, 2);
      assert.deepEqual(task.zclawbench.trajectoryModels, [...MODELS].sort());
      const turnText = task.turns.join("\n");
      assert.equal(/SECRET-CHECKLIST-/u.test(turnText), false, `${task.id} leaks fixture instruction`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline build refuses uncached pages, tampered parquet, and short row streams", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-zclawbench-"));
  try {
    const cacheDir = resolve(root, "cache");
    const rows = fixtureRows();
    const source = fixtureSource(cacheDir, rows);
    const lockPath = writeFixtureLock(root, source);
    rmSync(resolve(cacheDir, zclawbenchCacheFileName(source, "train", 600)));
    await assert.rejects(
      buildZclawbenchTasks({ lockPath, cacheDir, offline: true }),
      /offset 600.*--offline|not cached/,
    );
    // Tampered parquet pin.
    fixtureSource(cacheDir, rows);
    writeFileSync(resolve(cacheDir, zclawbenchParquetCacheFileName(source, "train")), "tampered");
    await assert.rejects(
      buildZclawbenchTasks({ lockPath, cacheDir, offline: true }),
      /sha256 mismatch/,
    );
    // Row-count drift: page claims a different total than the lock.
    fixtureSource(cacheDir, rows);
    const page0Path = resolve(cacheDir, zclawbenchCacheFileName(source, "train", 0));
    const page0 = JSON.parse(readFileSync(page0Path, "utf8"));
    writeFileSync(page0Path, JSON.stringify({ ...page0, num_rows_total: 695 }));
    await assert.rejects(
      buildZclawbenchTasks({ lockPath, cacheDir, offline: true }),
      /locked row count/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("conflicting categories for one task_id are rejected", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-zclawbench-"));
  try {
    const cacheDir = resolve(root, "cache");
    const rows = fixtureRows();
    rows[0] = { ...rows[0], task_category: "Security" };
    rows[ZCLAWBENCH_TASKS] = { ...rows[ZCLAWBENCH_TASKS], task_category: "Automation" };
    if (rows[0].task_id !== rows[ZCLAWBENCH_TASKS].task_id) {
      throw new Error("fixture assumption broken: rows 0 and 116 must share a task_id");
    }
    const source = fixtureSource(cacheDir, rows);
    const lockPath = writeFixtureLock(root, source);
    await assert.rejects(
      buildZclawbenchTasks({ lockPath, cacheDir, offline: true }),
      /conflicting categories/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const realLockPath = defaultZclawbenchLockPath();
const realCacheReady = (() => {
  if (!existsSync(realLockPath)) return false;
  try {
    const lock = JSON.parse(readFileSync(realLockPath, "utf8"));
    const source = lock.source;
    const cacheDir = defaultZclawbenchCacheDir();
    return existsSync(resolve(cacheDir, zclawbenchParquetCacheFileName(source, "train")))
      && existsSync(resolve(cacheDir, zclawbenchCacheFileName(source, "train", 0)));
  } catch {
    return false;
  }
})();

test("pinned real dataset builds 116 grounded, non-runnable stub records", { skip: !realCacheReady }, async () => {
  const records = await buildZclawbenchTasks({ offline: true });
  assert.equal(records.length, ZCLAWBENCH_TASKS);
  assert.equal(new Set(records.map((task) => task.id)).size, ZCLAWBENCH_TASKS);
  assert.equal(new Set(records.map((task) => materialTaskFingerprint(task))).size, ZCLAWBENCH_TASKS);
  const categories = new Set();
  for (const task of records) {
    assert.match(task.id, /^zclawbench-zcb_\d{3}$/u);
    assert.equal(task.family, ZCLAWBENCH_FAMILY);
    assert.equal(task.runnable, false);
    assert.equal(zclawbenchTaskIsRunnable(task), false);
    assert.equal(task.oracle.available, false);
    assert.ok(task.zclawbench.trajectoryModels.length >= 1);
    assert.ok(task.zclawbench.instructionVariantCount >= 1);
    categories.add(task.zclawbench.taskCategory);
  }
  // All six official categories represented.
  assert.equal(categories.size, 6);
});
