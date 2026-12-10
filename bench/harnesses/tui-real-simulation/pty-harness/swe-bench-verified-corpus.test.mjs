import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  isSWEbenchTask,
  makeSWEbenchEnvironmentPlan,
  normalizeSWEbenchMetadata,
} from "./swebench-environment.mjs";
import {
  buildSweBenchVerifiedTasks,
  defaultSweBenchVerifiedCacheDir,
  defaultSweBenchVerifiedLockPath,
  SWE_BENCH_VERIFIED_FAMILY,
  SWE_BENCH_VERIFIED_ORACLE_KIND,
  SWE_BENCH_VERIFIED_RECORDS,
  SWE_BENCH_VERIFIED_TIMEOUT_MS,
  sweBenchVerifiedCacheFileName,
  sweBenchVerifiedParquetCacheFileName,
  sweBenchVerifiedTask,
  validateSweBenchVerifiedLock,
} from "./swe-bench-verified-corpus.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * Replica of select-batch.mjs sweBenchTaskIsGradeable — asserting the shipped
 * predicate accepts every record without editing the read-only shared file.
 */
function sweBenchTaskIsGradeable(task) {
  if (!/^swe-bench/iu.test(String(task?.family ?? ""))) return true;
  const meta = task?.swebench ?? {};
  const failToPass = Array.isArray(meta.failToPass) ? meta.failToPass : [];
  const hasTestPatch = typeof meta.testPatch === "string" && meta.testPatch.length > 0;
  return failToPass.length > 0 || hasTestPatch;
}

/** Replica of select-batch.mjs compactSWEbenchMeta (spec projection). */
function compactSWEbenchMeta(meta) {
  const keys = ["instanceId", "repo", "baseCommit", "environmentSetupCommit", "version", "failToPass", "passToPass", "testPatch"];
  return Object.fromEntries(keys.map((key) => [key, meta[key]]).filter(([, value]) => value !== undefined));
}

function fixtureRow(index) {
  return {
    repo: "fixture/repo",
    instance_id: `fixture__repo-${index}`,
    base_commit: createHash("sha1").update(`base-${index}`).digest("hex"),
    patch: `diff --git a/fix_${index}.py b/fix_${index}.py\n`,
    test_patch: `diff --git a/tests/test_${index}.py b/tests/test_${index}.py\n`,
    problem_statement: `Fix verified issue ${index}`,
    hints_text: "",
    created_at: "2024-01-01",
    version: "1.0",
    FAIL_TO_PASS: JSON.stringify([`tests/test_${index}.py::test_case`]),
    PASS_TO_PASS: JSON.stringify(["tests/test_existing.py::test_existing"]),
    environment_setup_commit: createHash("sha1").update(`env-${index}`).digest("hex"),
    difficulty: "15 min - 1 hour",
  };
}

function fixtureSource(cacheDir, records = 4, pageSize = 2) {
  const parquetBytes = Buffer.from(`fixture-parquet-${records}`);
  const source = {
    family: SWE_BENCH_VERIFIED_FAMILY,
    dataset: "fixture/SWE-bench_Verified",
    revision: "0000000000000000000000000000000000000000",
    config: "default",
    rowsApi: "https://datasets-server.invalid/rows",
    pageSize,
    splits: {
      test: {
        records,
        parquetPath: "data/test-00000-of-00001.parquet",
        parquetSha256: sha256(parquetBytes),
      },
    },
  };
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(resolve(cacheDir, sweBenchVerifiedParquetCacheFileName(source, "test")), parquetBytes);
  const rows = Array.from({ length: records }, (_, index) => fixtureRow(index));
  for (let offset = 0; offset < records; offset += pageSize) {
    writeFileSync(
      resolve(cacheDir, sweBenchVerifiedCacheFileName(source, "test", offset)),
      JSON.stringify({
        num_rows_total: records,
        rows: rows.slice(offset, offset + pageSize).map((row, index) => ({ row_idx: offset + index, row })),
      }),
    );
  }
  return source;
}

function writeFixtureLock(root, source, records) {
  const lockPath = resolve(root, "swe-bench-verified.lock.json");
  writeFileSync(lockPath, JSON.stringify({
    schemaVersion: 1,
    source: {
      ...source,
      splits: { test: { ...source.splits.test, records } },
    },
  }));
  return lockPath;
}

test("lock validation enforces schema, family, record count, and sha shape", () => {
  const parquetSha256 = sha256("bytes");
  const goodSource = {
    family: SWE_BENCH_VERIFIED_FAMILY,
    dataset: "princeton-nlp/SWE-bench_Verified",
    revision: "c104f840cc67f8b6eec6f759ebc8b2693d585d4a",
    config: "default",
    rowsApi: "https://datasets-server.huggingface.co/rows",
    pageSize: 100,
    splits: { test: { records: SWE_BENCH_VERIFIED_RECORDS, parquetPath: "data/test-00000-of-00001.parquet", parquetSha256 } },
  };
  assert.equal(validateSweBenchVerifiedLock({ schemaVersion: 1, source: goodSource }).dataset, goodSource.dataset);
  assert.throws(() => validateSweBenchVerifiedLock({ schemaVersion: 2, source: goodSource }), /schemaVersion/);
  assert.throws(
    () => validateSweBenchVerifiedLock({ schemaVersion: 1, source: { ...goodSource, family: "swe-bench" } }),
    /family/,
  );
  assert.throws(
    () => validateSweBenchVerifiedLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { test: { ...goodSource.splits.test, records: 499 } } },
    }),
    /exactly 500/,
  );
  assert.throws(
    () => validateSweBenchVerifiedLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { test: { ...goodSource.splits.test, parquetSha256: "not-a-sha" } } },
    }),
    /sha256/,
  );
});

test("cache file names are family-distinct from the swe-bench dataset cache", () => {
  const source = { revision: "e48e2bd1e9fecd5bbd641e9414ac59da9f2e69f6" };
  assert.notEqual(sweBenchVerifiedCacheFileName(source, "test", 0), `swebench-${source.revision}-test-0.json`);
  assert.match(sweBenchVerifiedCacheFileName(source, "test", 0), /^swebench-verified-/);
  assert.match(sweBenchVerifiedParquetCacheFileName(source, "test"), /^swebench-verified-.*\.parquet$/);
});

test("record normalization: existing SWE-bench runtime accepts every field", () => {
  const source = { dataset: "fixture/SWE-bench_Verified", revision: "0".repeat(40) };
  const task = sweBenchVerifiedTask(fixtureRow(7), source);
  assert.equal(task.id, "swe-bench-verified-fixture__repo-7");
  assert.equal(task.family, SWE_BENCH_VERIFIED_FAMILY);
  assert.equal(task.category, "coding");
  assert.equal(task.timeout, SWE_BENCH_VERIFIED_TIMEOUT_MS);
  assert.equal(task.longRunning, true);
  assert.equal(isSWEbenchTask(task), true);
  const meta = normalizeSWEbenchMetadata(task);
  assert.equal(meta.instanceId, "fixture__repo-7");
  assert.equal(meta.repo, "fixture/repo");
  assert.deepEqual(meta.failToPass, ["tests/test_7.py::test_case"]);
  assert.deepEqual(meta.passToPass, ["tests/test_existing.py::test_existing"]);
  assert.equal(meta.version, "1.0");
  assert.equal(sweBenchTaskIsGradeable(task), true);
  assert.equal(task.oracle.kind, SWE_BENCH_VERIFIED_ORACLE_KIND);
  assert.equal(task.oracle.operatorSide, true);
  assert.equal(task.oracle.redacted, true);
});

test("oracle material never appears in model-visible turn text", () => {
  const source = { dataset: "fixture/SWE-bench_Verified", revision: "0".repeat(40) };
  const task = sweBenchVerifiedTask(fixtureRow(3), source);
  const turnText = task.turns.join("\n");
  assert.equal(turnText.includes(task.swebench.testPatch), false);
  for (const testName of [...task.swebench.failToPass, ...task.swebench.passToPass]) {
    assert.equal(turnText.includes(testName), false, `turn leaks test identity ${testName}`);
  }
  assert.equal(turnText.includes(task.sourcePrompt), true);
});

test("rows without FAIL_TO_PASS or test_patch are rejected, never emitted ungradeable", () => {
  const source = { dataset: "fixture/SWE-bench_Verified", revision: "0".repeat(40) };
  assert.throws(() => sweBenchVerifiedTask({ ...fixtureRow(1), FAIL_TO_PASS: "[]" }, source), /FAIL_TO_PASS/);
  assert.throws(() => sweBenchVerifiedTask({ ...fixtureRow(1), test_patch: "" }, source), /test_patch/);
});

test("offline fixture build is deterministic, unique, and spec-projection safe", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swe-bench-verified-"));
  try {
    const cacheDir = resolve(root, "cache");
    const source = fixtureSource(cacheDir, 4, 2);
    const lockPath = writeFixtureLock(root, source, 4);
    // The lock is validated against the real 500-record constant, so the
    // fixture-scale build must monkey-lock through the same entry point.
    await assert.rejects(
      buildSweBenchVerifiedTasks({ lockPath, cacheDir, offline: true }),
      /exactly 500/,
    );
    // Rebuild the fixture at the locked scale the validator requires.
    const fullSource = fixtureSource(cacheDir, 500, 100);
    const fullLockPath = writeFixtureLock(root, fullSource, 500);
    const first = await buildSweBenchVerifiedTasks({ lockPath: fullLockPath, cacheDir, offline: true });
    const second = await buildSweBenchVerifiedTasks({ lockPath: fullLockPath, cacheDir, offline: true });
    assert.equal(first.length, 500);
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((task) => task.id)).size, 500);
    assert.equal(new Set(first.map((task) => materialTaskFingerprint(task))).size, 500);
    for (const task of first) {
      assert.equal(sweBenchTaskIsGradeable(task), true);
      // select-batch's spec projection must not change the material payload.
      const spec = {
        id: task.id,
        category: task.category,
        family: task.family,
        timeout: task.timeout,
        turns: task.turns.map(String),
        sourcePrompt: task.sourcePrompt,
        oracle: task.oracle,
        swebench: compactSWEbenchMeta(task.swebench),
      };
      assert.equal(materialTaskFingerprint(spec), materialTaskFingerprint(task));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline build refuses uncached pages and tampered parquet pins", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-swe-bench-verified-"));
  try {
    const cacheDir = resolve(root, "cache");
    const source = fixtureSource(cacheDir, 500, 100);
    const lockPath = writeFixtureLock(root, source, 500);
    rmSync(resolve(cacheDir, sweBenchVerifiedCacheFileName(source, "test", 400)));
    await assert.rejects(
      buildSweBenchVerifiedTasks({ lockPath, cacheDir, offline: true }),
      /offset 400.*--offline|not cached/,
    );
    // Tampered parquet: rewrite pinned bytes without updating the lock.
    fixtureSource(cacheDir, 500, 100);
    writeFileSync(resolve(cacheDir, sweBenchVerifiedParquetCacheFileName(source, "test")), "tampered");
    await assert.rejects(
      buildSweBenchVerifiedTasks({ lockPath, cacheDir, offline: true }),
      /sha256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const realLockPath = defaultSweBenchVerifiedLockPath();
const realCacheReady = (() => {
  if (!existsSync(realLockPath)) return false;
  try {
    const lock = JSON.parse(readFileSync(realLockPath, "utf8"));
    const source = lock.source;
    const cacheDir = defaultSweBenchVerifiedCacheDir();
    return existsSync(resolve(cacheDir, sweBenchVerifiedParquetCacheFileName(source, "test")))
      && existsSync(resolve(cacheDir, sweBenchVerifiedCacheFileName(source, "test", 0)));
  } catch {
    return false;
  }
})();

test("pinned real dataset builds 500 gradeable records the runtime accepts", { skip: !realCacheReady }, async () => {
  const records = await buildSweBenchVerifiedTasks({ offline: true });
  assert.equal(records.length, SWE_BENCH_VERIFIED_RECORDS);
  assert.equal(new Set(records.map((task) => task.id)).size, SWE_BENCH_VERIFIED_RECORDS);
  assert.equal(new Set(records.map((task) => materialTaskFingerprint(task))).size, SWE_BENCH_VERIFIED_RECORDS);
  for (const task of records) {
    assert.match(task.id, /^swe-bench-verified-/);
    assert.equal(task.family, SWE_BENCH_VERIFIED_FAMILY);
    assert.equal(sweBenchTaskIsGradeable(task), true);
    assert.ok(task.swebench.failToPass.length > 0);
    assert.ok(task.swebench.testPatch.length > 0);
    assert.equal(isSWEbenchTask(task), true);
    const meta = normalizeSWEbenchMetadata(task);
    assert.equal(meta.instanceId, task.source.sourceTaskId);
    // The official problem_statement is the sanctioned model-visible input and
    // may itself quote failing test names (e.g. django__django-14349). The
    // leak invariant is on HARNESS-ADDED text: everything we append around the
    // problem statement must never carry test identities or the test patch.
    const addedText = task.turns.join("\n").split(task.sourcePrompt).join("");
    for (const testName of task.swebench.failToPass) {
      assert.equal(addedText.includes(testName), false, `${task.id} harness text leaks ${testName}`);
    }
    assert.equal(addedText.includes(task.swebench.testPatch), false);
    assert.equal(task.turns.join("\n").includes(task.swebench.testPatch), false, `${task.id} leaks the hidden test patch`);
  }
  // The provisioning plan builder must accept a sample record end-to-end.
  const sample = records.find((task) => task.swebench.repo === "psf/requests") ?? records[0];
  const plan = makeSWEbenchEnvironmentPlan(sample, resolve(tmpdir(), "omega-swe-bench-verified-plan"));
  assert.equal(plan.kind, "swebench-task-environment/v1");
  assert.equal(plan.testDirectiveSource, "test-patch");
  assert.ok(plan.testDirectives.length > 0);
});
