import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  buildJobbenchTasks,
  defaultJobbenchCacheDir,
  defaultJobbenchLockPath,
  jobbenchRubricShape,
  validateJobbenchLock,
  JOBBENCH_EASY_TASKS,
  JOBBENCH_FAMILY,
  JOBBENCH_MAIN_TASKS,
  JOBBENCH_ORACLE_KIND,
  JOBBENCH_TASKS,
  JOBBENCH_TIMEOUT_MS,
  JOBBENCH_UNRUNNABLE_REASON,
  jobbenchCacheFileName,
  jobbenchCategorySlug,
  jobbenchParquetCacheFileName,
  jobbenchStubTask,
} from "./jobbench-corpus.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * Replica of the select-batch.mjs gradeability predicate. Every stub record must
 * be excluded from runnable selection.
 */
function jobbenchTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== JOBBENCH_FAMILY) return true;
  return task?.runnable === true;
}

const OCCUPATIONS = ["biostatisticians", "lawyers", "civil_engineers", "reporters_and_correspondents"];

// The rubric embeds reference answers; the fixture plants an obvious secret so the
// leak tests can prove none of it reaches turns/sourcePrompt/oracle text.
function fixtureRubricJson(occupation, index) {
  return JSON.stringify({
    rubrics: [
      {
        rubric: `Does the deliverable report ANSWER-${occupation}-${index} = 20.2% (236/1166)?`,
        weight: 10,
        criterion: [`States ANSWER-${occupation}-${index}`, "Cites 236/1166"],
      },
      {
        rubric: "Is the methodology sound?",
        weight: 5,
        criterion: ["Uses correct test"],
      },
    ],
  });
}

function fixtureRows(split, count) {
  const rows = [];
  for (let i = 1; i <= count; i++) {
    const occupation = OCCUPATIONS[i % OCCUPATIONS.length];
    rows.push({
      task_id: `${occupation}__task${i}`,
      occupation,
      task_num: i,
      prompt: `SECRET-PROMPT-${split}-${i}: do the ${occupation} work for task ${i}.`,
      reference_files: [`dataset/${occupation}/task${i}/task_folder/a.csv`, `dataset/${occupation}/task${i}/task_folder/b.csv`],
      reference_file_urls: [],
      reference_file_hf_uris: [],
      rubric_json: fixtureRubricJson(occupation, i),
      task_card: `# ${occupation} task ${i}\nSECRET-CARD-${split}-${i}`,
    });
  }
  return rows;
}

function fixtureSource(cacheDir, splitRows, pageSize = 100) {
  const source = {
    family: JOBBENCH_FAMILY,
    dataset: "fixture/job-bench",
    revision: "0000000000000000000000000000000000000000",
    config: "default",
    rowsApi: "https://datasets-server.invalid/rows",
    pageSize,
    splits: {},
    availability: { status: "released-judge-only", checkedAt: "2026-07-12" },
  };
  mkdirSync(cacheDir, { recursive: true });
  for (const [split, rows] of Object.entries(splitRows)) {
    const parquetBytes = Buffer.from(`fixture-jobbench-${split}-parquet-${rows.length}`);
    source.splits[split] = {
      rows: rows.length,
      tasks: rows.length,
      parquetPath: `${split}.parquet`,
      parquetSha256: sha256(parquetBytes),
    };
    writeFileSync(resolve(cacheDir, jobbenchParquetCacheFileName(source, split)), parquetBytes);
    for (let offset = 0; offset < rows.length; offset += pageSize) {
      writeFileSync(
        resolve(cacheDir, jobbenchCacheFileName(source, split, offset)),
        JSON.stringify({
          num_rows_total: rows.length,
          rows: rows.slice(offset, offset + pageSize).map((row, index) => ({ row_idx: offset + index, row })),
        }),
      );
    }
  }
  return source;
}

function fixtureSplitRows() {
  return { main: fixtureRows("main", JOBBENCH_MAIN_TASKS), easy: fixtureRows("easy", JOBBENCH_EASY_TASKS) };
}

function writeFixtureLock(root, source) {
  const lockPath = resolve(root, "jobbench.lock.json");
  writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, source }));
  return lockPath;
}

test("lock validation enforces schema, family, per-split counts, sha shape, and honesty guard", () => {
  const goodSource = {
    family: JOBBENCH_FAMILY,
    dataset: "JobBench/job-bench",
    revision: "934d4c93542c24926d0957ed6feecd6bbd922c41",
    config: "default",
    rowsApi: "https://datasets-server.huggingface.co/rows",
    pageSize: 100,
    splits: {
      main: { rows: JOBBENCH_MAIN_TASKS, tasks: JOBBENCH_MAIN_TASKS, parquetPath: "tasks.parquet", parquetSha256: sha256("m") },
      easy: { rows: JOBBENCH_EASY_TASKS, tasks: JOBBENCH_EASY_TASKS, parquetPath: "easy.parquet", parquetSha256: sha256("e") },
    },
    availability: { status: "released-judge-only", checkedAt: "2026-07-12" },
  };
  assert.equal(validateJobbenchLock({ schemaVersion: 1, source: goodSource }).dataset, goodSource.dataset);
  assert.throws(() => validateJobbenchLock({ schemaVersion: 2, source: goodSource }), /schemaVersion/);
  assert.throws(
    () => validateJobbenchLock({ schemaVersion: 1, source: { ...goodSource, family: "jobs" } }),
    /family/,
  );
  assert.throws(
    () => validateJobbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { ...goodSource.splits, main: { ...goodSource.splits.main, rows: 64 } } },
    }),
    /exactly 65/,
  );
  assert.throws(
    () => validateJobbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { ...goodSource.splits, easy: { ...goodSource.splits.easy, tasks: 10 } } },
    }),
    /exactly 63/,
  );
  assert.throws(
    () => validateJobbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { ...goodSource.splits, main: { ...goodSource.splits.main, parquetSha256: "nope" } } },
    }),
    /sha256/,
  );
  assert.throws(
    () => validateJobbenchLock({ schemaVersion: 1, source: { ...goodSource, availability: undefined } }),
    /availability/,
  );
  // Honesty guard: this stub refuses to build under a released-deterministic claim.
  assert.throws(
    () => validateJobbenchLock({
      schemaVersion: 1,
      source: { ...goodSource, availability: { status: "released-deterministic", checkedAt: "2026-07-12" } },
    }),
    /stub builder must be replaced/,
  );
});

test("shipped lock file matches the pinned judge-only status", () => {
  const lock = JSON.parse(readFileSync(defaultJobbenchLockPath(), "utf8"));
  const source = validateJobbenchLock(lock);
  assert.equal(source.dataset, "JobBench/job-bench");
  assert.equal(source.revision, "934d4c93542c24926d0957ed6feecd6bbd922c41");
  assert.equal(source.splits.main.rows, JOBBENCH_MAIN_TASKS);
  assert.equal(source.splits.easy.rows, JOBBENCH_EASY_TASKS);
  assert.equal(source.splits.main.parquetSha256, "2f54837a0cdff0b8f8e935120eba186b89fc19af9afafd1d5d61c65b498beac8");
  assert.equal(source.splits.easy.parquetSha256, "854e2dab66f218e6a63131e21b49c1c1d651f8d0281444e3305052fb819ef661");
  assert.equal(source.availability.status, "released-judge-only");
  assert.equal(source.runtime, null);
  assert.equal(source.harness.commit, "007b80648929131bd6aa8d01321360217f0f379e");
  assert.match(source.grading, /LLM-as-a-judge/u);
  assert.ok(Array.isArray(source.availability.evidence) && source.availability.evidence.length >= 3);
});

test("cache file names are family-distinct", () => {
  const source = { revision: "934d4c93542c24926d0957ed6feecd6bbd922c41" };
  assert.match(jobbenchCacheFileName(source, "main", 0), /^jobbench-.*-main-0\.json$/);
  assert.match(jobbenchParquetCacheFileName(source, "easy"), /^jobbench-.*-easy\.parquet$/);
});

test("category slug derives kebab occupation and degrades safely", () => {
  assert.equal(jobbenchCategorySlug("biostatisticians"), "biostatisticians");
  assert.equal(jobbenchCategorySlug("Human Resources Specialists"), "human-resources-specialists");
  assert.equal(jobbenchCategorySlug("financial_managers_branch_or_department"), "financial-managers-branch-or-department");
  assert.throws(() => jobbenchCategorySlug(""), /occupation/);
});

test("rubric shape counts groups and binary criteria without retaining text", () => {
  const shape = jobbenchRubricShape(fixtureRubricJson("lawyers", 3));
  assert.deepEqual(shape, { rubricGroups: 2, binaryCriteria: 3 });
  assert.deepEqual(jobbenchRubricShape("not json"), { rubricGroups: 0, binaryCriteria: 0 });
  assert.deepEqual(jobbenchRubricShape(JSON.stringify({ rubrics: [{ criterion: "single" }] })), { rubricGroups: 1, binaryCriteria: 1 });
});

test("stub record shape: runnable:false, precise judge-only reason, redacted unavailable oracle", () => {
  const source = { dataset: "fixture/job-bench", revision: "0".repeat(40) };
  const row = fixtureRows("main", 7)[6]; // task7
  const task = jobbenchStubTask(row, "main", source);
  assert.equal(task.id, `jobbench-main-${row.task_id}`);
  assert.equal(task.family, JOBBENCH_FAMILY);
  assert.equal(task.category, jobbenchCategorySlug(row.occupation));
  assert.equal(task.timeout, JOBBENCH_TIMEOUT_MS);
  assert.equal(task.longRunning, true);
  assert.equal(task.runnable, false);
  assert.equal(task.runnableReason, JOBBENCH_UNRUNNABLE_REASON);
  assert.match(task.runnableReason, /judge-only as of 07-12/u);
  assert.equal(task.oracle.kind, JOBBENCH_ORACLE_KIND);
  assert.equal(task.oracle.operatorSide, true);
  assert.equal(task.oracle.redacted, true);
  assert.equal(task.oracle.available, false);
  assert.equal(task.oracle.deterministic, false);
  assert.equal(task.oracle.referenceValuesRedacted, true);
  assert.equal(task.jobbench.occupation, row.occupation);
  assert.equal(task.jobbench.split, "main");
  assert.equal(task.jobbench.taskNum, row.task_num);
  assert.equal(task.jobbench.referenceFileCount, 2);
  assert.equal(task.jobbench.rubricGroupCount, 2);
  assert.equal(task.jobbench.binaryCriteriaCount, 3);
  assert.equal(task.jobbench.promptSha256, sha256(row.prompt));
  assert.equal(task.jobbench.taskCardSha256, sha256(row.task_card));
  assert.equal(task.jobbench.rubricSha256, sha256(row.rubric_json));
  assert.equal(task.oracle.rubricSha256, sha256(row.rubric_json));
  assert.equal(task.source.sourceTaskId, row.task_id);
  assert.equal(jobbenchTaskIsRunnable(task), false);
  assert.equal(jobbenchTaskIsRunnable({ family: "webarena" }), true);
});

test("no dataset text leaks: prompt, task_card, and rubric answers never appear anywhere serialized", () => {
  const source = { dataset: "fixture/job-bench", revision: "0".repeat(40) };
  const row = fixtureRows("easy", 9)[8];
  const task = jobbenchStubTask(row, "easy", source);
  const serialized = JSON.stringify(task);
  for (const secret of ["SECRET-PROMPT-easy-9", "SECRET-CARD-easy-9", "ANSWER-", "236/1166", "20.2%"]) {
    assert.equal(serialized.includes(secret), false, `record leaks dataset material: ${secret}`);
  }
  const turnText = task.turns.join("\n");
  assert.match(turnText, /NOT RUNNABLE/u);
  assert.match(turnText, new RegExp(row.task_id.replace(/[^a-z0-9_]/giu, ".")));
  assert.equal(task.sourcePrompt, task.turns[0]);
  // The only dataset-derived material outside id/category labels are sha256 hashes.
  for (const hash of [task.jobbench.promptSha256, task.jobbench.taskCardSha256, task.jobbench.rubricSha256, task.oracle.rubricSha256]) {
    assert.match(hash, /^[a-f0-9]{64}$/u);
  }
});

test("offline fixture build is deterministic, unique, complete, and never runnable", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-jobbench-"));
  try {
    const cacheDir = resolve(root, "cache");
    const source = fixtureSource(cacheDir, fixtureSplitRows());
    const lockPath = writeFixtureLock(root, source);
    const first = await buildJobbenchTasks({ lockPath, cacheDir, offline: true });
    const second = await buildJobbenchTasks({ lockPath, cacheDir, offline: true });
    assert.equal(first.length, JOBBENCH_TASKS);
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((task) => task.id)).size, JOBBENCH_TASKS);
    assert.equal(new Set(first.map((task) => materialTaskFingerprint(task))).size, JOBBENCH_TASKS);
    const splits = new Set(first.map((task) => task.jobbench.split));
    assert.deepEqual([...splits].sort(), ["easy", "main"]);
    for (const task of first) {
      assert.equal(task.runnable, false);
      assert.equal(jobbenchTaskIsRunnable(task), false);
      const serialized = JSON.stringify(task);
      assert.equal(/SECRET-PROMPT-|SECRET-CARD-|ANSWER-/u.test(serialized), false, `${task.id} leaks fixture material`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline build refuses uncached pages, tampered parquet, and short row streams", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-jobbench-"));
  try {
    const cacheDir = resolve(root, "cache");
    const rows = fixtureSplitRows();
    const source = fixtureSource(cacheDir, rows);
    const lockPath = writeFixtureLock(root, source);
    rmSync(resolve(cacheDir, jobbenchCacheFileName(source, "easy", 0)));
    await assert.rejects(
      buildJobbenchTasks({ lockPath, cacheDir, offline: true }),
      /not cached|--offline/,
    );
    // Tampered parquet pin.
    fixtureSource(cacheDir, rows);
    writeFileSync(resolve(cacheDir, jobbenchParquetCacheFileName(source, "main")), "tampered");
    await assert.rejects(
      buildJobbenchTasks({ lockPath, cacheDir, offline: true }),
      /sha256 mismatch/,
    );
    // Row-count drift: page claims a different total than the lock.
    fixtureSource(cacheDir, rows);
    const page0Path = resolve(cacheDir, jobbenchCacheFileName(source, "main", 0));
    const page0 = JSON.parse(readFileSync(page0Path, "utf8"));
    writeFileSync(page0Path, JSON.stringify({ ...page0, num_rows_total: 64 }));
    await assert.rejects(
      buildJobbenchTasks({ lockPath, cacheDir, offline: true }),
      /locked row count/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const realLockPath = defaultJobbenchLockPath();
const realCacheReady = (() => {
  if (!existsSync(realLockPath)) return false;
  try {
    const lock = JSON.parse(readFileSync(realLockPath, "utf8"));
    const source = lock.source;
    const cacheDir = defaultJobbenchCacheDir();
    return ["main", "easy"].every((split) =>
      existsSync(resolve(cacheDir, jobbenchParquetCacheFileName(source, split)))
      && existsSync(resolve(cacheDir, jobbenchCacheFileName(source, split, 0))));
  } catch {
    return false;
  }
})();

test("pinned real dataset builds 128 grounded, non-runnable stub records", { skip: !realCacheReady }, async () => {
  const records = await buildJobbenchTasks({ offline: true });
  assert.equal(records.length, JOBBENCH_TASKS);
  assert.equal(new Set(records.map((task) => task.id)).size, JOBBENCH_TASKS);
  assert.equal(new Set(records.map((task) => materialTaskFingerprint(task))).size, JOBBENCH_TASKS);
  const occupations = new Set();
  const splitCounts = { main: 0, easy: 0 };
  for (const task of records) {
    assert.match(task.id, /^jobbench-(main|easy)-[a-z0-9_]+__task\d+$/u);
    assert.equal(task.family, JOBBENCH_FAMILY);
    assert.equal(task.runnable, false);
    assert.equal(jobbenchTaskIsRunnable(task), false);
    assert.equal(task.oracle.available, false);
    assert.equal(task.oracle.deterministic, false);
    assert.match(task.jobbench.rubricSha256, /^[a-f0-9]{64}$/u);
    assert.ok(task.jobbench.binaryCriteriaCount >= 1);
    assert.ok(task.jobbench.referenceFileCount >= 1);
    occupations.add(task.jobbench.occupation);
    splitCounts[task.jobbench.split] += 1;
  }
  assert.equal(splitCounts.main, JOBBENCH_MAIN_TASKS);
  assert.equal(splitCounts.easy, JOBBENCH_EASY_TASKS);
  // 35 white-collar occupations represented across the corpus.
  assert.equal(occupations.size, 35);
});
