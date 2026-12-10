import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  buildCodingBenchTasks,
  evalplusHumanEvalRecord,
  evalplusMbppRecord,
  bigcodebenchRecord,
  parseBigcodebenchLibs,
  livecodebenchRecordsFromCache,
  livecodebenchCacheFileName,
} from "./coding-bench-corpus.mjs";
import { loadLiveCodeBenchRowMaterial } from "./coding-bench-environment.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const clean = (v) => { const t = String(v ?? "").trim(); return t.length > 0 ? t : undefined; };
const GRADING = { image: "python:3.11-slim@sha256:" + "a".repeat(64) };

const HE_ROW = {
  task_id: "HumanEval/0",
  prompt: "def f(x):\n    \"\"\"double\"\"\"\n",
  canonical_solution: "    return x * 2\n",
  entry_point: "f",
  test: "\n\ndef check(candidate):\n    assert candidate(2) == 4\n",
};
const MBPP_ROW = {
  task_id: "11",
  prompt: "Write a function to triple a number.",
  code: "\ndef triple(n):\n    return n * 3\n",
  test: "\ninputs = [[2]]\nresults = [6]\nfor inp, exp in zip(inputs, results):\n    assert triple(*inp) == exp\n",
};
const BCB_ROW = {
  task_id: "BigCodeBench/0",
  complete_prompt: "import math\n\ndef task_func(x):\n    \"\"\"square\"\"\"\n",
  canonical_solution: "    return x * x\n",
  entry_point: "task_func",
  test: "import unittest\nclass TestCases(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(task_func(3), 9)\n",
  libs: ["math", "numpy"],
};

const HE_LOCK = { dataset: "evalplus/humanevalplus", revision: "rev1", split: "test" };
const MBPP_LOCK = { dataset: "evalplus/mbppplus", revision: "rev2", split: "test" };
const BCB_LOCK = { dataset: "bigcode/bigcodebench", revision: "rev3", split: "v0.1.4" };

test("HumanEval+ record: id/family/contract and grader-aligned testsSha256", () => {
  const r = evalplusHumanEvalRecord(HE_ROW, HE_LOCK, GRADING);
  assert.equal(r.id, "evalplus-HumanEval-0");
  assert.equal(r.family, "evalplus");
  assert.equal(r.category, "coding");
  assert.equal(r.codingBench.entryPoint, "f");
  assert.equal(r.evaluator.kind, "evalplus-tests/v1");
  // The grader computes sha256(`${entryPoint} ${cleanText(test)}`).
  assert.equal(r.evaluator.testsSha256, sha(`f ${clean(HE_ROW.test)}`));
  // The turn is the entry contract only: never the test or the canonical body.
  assert.ok(!r.turns[0].includes("candidate"));
  assert.ok(!r.turns[0].includes("return x * 2"));
  assert.ok(r.turns[0].includes("def f(x)"));
  assert.equal(r.codingBench.canonicalSolution, `${HE_ROW.prompt}${HE_ROW.canonical_solution}`);
});

test("MBPP+ record: entryPoint null (self-executing test), name stated in turn", () => {
  const r = evalplusMbppRecord(MBPP_ROW, MBPP_LOCK, GRADING);
  assert.equal(r.id, "evalplus-mbpp-11");
  assert.equal(r.family, "evalplus");
  assert.equal(r.codingBench.entryPoint, null);
  assert.equal(r.codingBench.functionName, "triple");
  // grader uses empty entryPoint for the hash when entryPoint is null.
  assert.equal(r.evaluator.testsSha256, sha(` ${clean(MBPP_ROW.test)}`));
  assert.ok(r.turns[0].includes("triple(n)"));
  assert.ok(!r.turns[0].includes("assert"));
  assert.ok(!r.turns[0].includes("return n * 3"));
});

test("BigCodeBench record: libs->pip packages, complete-prompt contract", () => {
  const r = bigcodebenchRecord(BCB_ROW, BCB_LOCK, GRADING);
  assert.equal(r.id, "bigcodebench-BigCodeBench-0");
  assert.equal(r.family, "bigcodebench");
  assert.equal(r.evaluator.kind, "bigcodebench-tests/v1");
  assert.deepEqual(r.codingBench.libs, ["math", "numpy"]);
  // math is stdlib (not mapped); numpy maps to numpy.
  assert.deepEqual(r.codingBench.pipPackages, ["numpy"]);
  assert.equal(r.evaluator.testsSha256, sha(`task_func ${clean(BCB_ROW.test)}`));
  assert.ok(!r.turns[0].includes("assertEqual"));
  assert.ok(r.turns[0].includes("def task_func"));
  // The record carries the raw complete_prompt so the grader can grade in
  // official "complete" mode (complete_prompt + completion).
  assert.equal(r.codingBench.completePrompt, BCB_ROW.complete_prompt);
});

test("parseBigcodebenchLibs decodes the Python-list-literal string libs form", () => {
  // BigCodeBench rows encode libs as a Python list *literal string*, not JSON.
  // The old Array.isArray check yielded [] here, suppressing pip provisioning
  // and false-failing tasks with ModuleNotFoundError.
  assert.deepEqual(parseBigcodebenchLibs("['pandas', 'numpy', 'matplotlib', 'sklearn']"), ["pandas", "numpy", "matplotlib", "sklearn"]);
  assert.deepEqual(parseBigcodebenchLibs('["requests", "bs4"]'), ["requests", "bs4"]);
  assert.deepEqual(parseBigcodebenchLibs(["math", " numpy "]), ["math", "numpy"]);
  assert.deepEqual(parseBigcodebenchLibs("[]"), []);
  assert.deepEqual(parseBigcodebenchLibs(""), []);
  assert.deepEqual(parseBigcodebenchLibs(null), []);
});

test("BigCodeBench record populates libs+pipPackages from the string-literal libs field", () => {
  const r = bigcodebenchRecord({ ...BCB_ROW, libs: "['pandas', 'numpy', 'matplotlib', 'sklearn']" }, BCB_LOCK, GRADING);
  assert.deepEqual(r.codingBench.libs, ["pandas", "numpy", "matplotlib", "sklearn"]);
  assert.deepEqual(r.codingBench.pipPackages, ["matplotlib", "numpy", "pandas", "scikit-learn"]);
});

test("codingBench material is excluded from the fingerprint projection so the spec stays stable", () => {
  const r = bigcodebenchRecord(BCB_ROW, BCB_LOCK, GRADING);
  const withoutCodingBench = { ...r };
  delete withoutCodingBench.codingBench;
  // genericProjection scores on evaluator/oracle/prompt only; dropping the
  // (redacted) codingBench section must not change the material identity.
  assert.equal(materialTaskFingerprint(r), materialTaskFingerprint(withoutCodingBench));
  // Distinct problems remain materially distinct.
  const other = bigcodebenchRecord({ ...BCB_ROW, task_id: "BigCodeBench/1", test: BCB_ROW.test + "\n# more\n" }, BCB_LOCK, GRADING);
  assert.notEqual(materialTaskFingerprint(r), materialTaskFingerprint(other));
});

test("buildCodingBenchTasks assembles injected rows and rejects duplicate ids", async () => {
  const lock = {
    schemaVersion: 1,
    grading: GRADING,
    subbenches: {
      "evalplus-humanevalplus": HE_LOCK,
      "evalplus-mbppplus": MBPP_LOCK,
      bigcodebench: BCB_LOCK,
    },
  };
  const records = await buildCodingBenchTasks({
    lock,
    subbenches: ["evalplus-humanevalplus", "evalplus-mbppplus", "bigcodebench"],
    rows: {
      "evalplus-humanevalplus": [HE_ROW],
      "evalplus-mbppplus": [MBPP_ROW],
      bigcodebench: [BCB_ROW],
    },
  });
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((r) => r.family).sort(), ["bigcodebench", "evalplus", "evalplus"]);
  const serialized = JSON.stringify(records.map((r) => ({ id: r.id, turns: r.turns })));
  assert.ok(!serialized.includes("candidate("));
  assert.ok(!serialized.includes("assertEqual"));
});

test("LiveCodeBench records stay by-reference and re-verify against the cache slice", () => {
  const root = mkdtempSync(join(tmpdir(), "cb-lcb-"));
  test.after?.(() => rmSync(root, { recursive: true, force: true }));
  const subLock = {
    dataset: "livecodebench/code_generation_lite",
    revision: "0fe84c3912ea0c4d",
    variant: "code_generation_lite",
    file: "test.jsonl",
  };
  const row = {
    question_id: "abc123",
    question_content: "Return the sum.",
    public_test_cases: JSON.stringify([{ input: "1 2", output: "3", testtype: "stdin" }]),
    private_test_cases: JSON.stringify([{ input: "4 5", output: "9", testtype: "stdin" }]),
    metadata: JSON.stringify({ func_name: null }),
  };
  const cacheDir = resolve(root, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const cacheFileName = livecodebenchCacheFileName(subLock);
  writeFileSync(resolve(cacheDir, cacheFileName), JSON.stringify(row) + "\n");

  const records = livecodebenchRecordsFromCache(subLock, GRADING, { cacheDir });
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.id, "livecodebench-abc123");
  assert.equal(rec.family, "livecodebench");
  assert.equal(rec.evaluator.kind, "livecodebench-tests/v1");
  // The record carries NO test material inline, only a byte-slice reference.
  assert.ok(!JSON.stringify(rec).includes("\"output\":\"9\""));
  assert.ok(rec.codingBench.testsRef.byteLength > 2);

  // The environment loader reads that exact slice back and matches the hashes.
  const material = loadLiveCodeBenchRowMaterial(rec, { cacheDir });
  assert.equal(material.testsSha256, rec.codingBench.testsRef.testsSha256);
  assert.equal(material.questionId, "abc123");
});

test("buildCodingBenchTasks reports LiveCodeBench as a non-throwing block when uncached", async () => {
  const lock = {
    schemaVersion: 1,
    grading: GRADING,
    subbenches: {
      livecodebench: {
        dataset: "livecodebench/code_generation_lite",
        revision: "0fe84c3912ea0c4d",
        variant: "code_generation_lite",
        file: "test.jsonl",
        materialization: { unmetRequirement: "1.25 GB jsonl not cached" },
      },
    },
  };
  const emptyCache = mkdtempSync(join(tmpdir(), "cb-empty-"));
  const records = await buildCodingBenchTasks({ lock, subbenches: ["livecodebench"], cacheDir: emptyCache });
  assert.equal(records.length, 0);
  assert.equal(records.blocks.length, 1);
  assert.equal(records.blocks[0].runnable, false);
  assert.match(records.blocks[0].reason, /not cached|1\.25 GB/u);
  rmSync(emptyCache, { recursive: true, force: true });
});
