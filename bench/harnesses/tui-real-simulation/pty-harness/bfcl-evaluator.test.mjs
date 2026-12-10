import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  BFCL_AST_KIND,
  BFCL_FAMILY,
  bfclCategoryDataPaths,
  bfclLanguageForCategory,
  bfclManifest,
  evaluateBfclTask,
  isBfclTask,
  readBfclCategoryQuestions,
  resolveBfclRoot,
  runBfclGoldCheck,
} from "./bfcl-evaluator.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator, sanitizePublicResult } from "./public-result.mjs";

function writeJsonl(path, rows) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

// Minimal on-disk BFCL data layout for hermetic tests (no real checkout needed).
function makeBfclRoot(root) {
  const dataDir = resolve(root, "bfcl_eval", "data");
  mkdirSync(join(dataDir, "possible_answer"), { recursive: true });
  writeJsonl(join(dataDir, "BFCL_v4_simple_python.json"), [
    {
      id: "simple_python_0",
      question: [[{ role: "user", content: "Area of a triangle base 10 height 5." }]],
      function: [{
        name: "calculate_triangle_area",
        description: "Area of a triangle.",
        parameters: { type: "dict", properties: { base: { type: "integer" }, height: { type: "integer" } }, required: ["base", "height"] },
      }],
    },
  ]);
  writeJsonl(join(dataDir, "possible_answer", "BFCL_v4_simple_python.json"), [
    { id: "simple_python_0", ground_truth: [{ calculate_triangle_area: { base: [10], height: [5] } }] },
  ]);
  return root;
}

function bfclTaskRecord(overrides = {}) {
  return {
    id: "bfcl-simple_python-0",
    family: BFCL_FAMILY,
    evaluator: {
      kind: BFCL_AST_KIND,
      bfclCategory: "simple_python",
      sourceId: "simple_python_0",
      language: "python",
      contentSha256: "a".repeat(64),
    },
    bfcl: { category: "simple_python", sourceId: "simple_python_0" },
    ...overrides,
  };
}

// A fake shim: replays canned grade/manifest responses and records requests.
function fakeShim(responses, calls = []) {
  return (mode, request) => {
    calls.push({ mode, request });
    const responder = responses[mode];
    return typeof responder === "function" ? responder(request) : responder;
  };
}

test("isBfclTask recognises the family and rejects others", () => {
  assert.equal(isBfclTask(bfclTaskRecord()), true);
  assert.equal(isBfclTask({ family: "webarena" }), false);
  assert.equal(isBfclTask({ family: "bfcl" }), false, "family alone without bfcl metadata is not a bfcl task");
  assert.equal(isBfclTask({ family: "bfcl", bfcl: { category: "simple_python" } }), true);
});

test("language mapping and path resolution match BFCL naming", () => {
  assert.equal(bfclLanguageForCategory("simple_python"), "python");
  assert.equal(bfclLanguageForCategory("simple_java"), "java");
  assert.equal(bfclLanguageForCategory("simple_javascript"), "javascript");
  assert.equal(bfclLanguageForCategory("live_parallel_multiple"), "python");
  assert.throws(() => bfclLanguageForCategory("exec_simple"), /unsupported BFCL AST category/u);
  const paths = bfclCategoryDataPaths("/root", "simple_python");
  assert.match(paths.questionPath, /bfcl_eval\/data\/BFCL_v4_simple_python\.json$/u);
  assert.match(paths.possibleAnswerPath, /possible_answer\/BFCL_v4_simple_python\.json$/u);
  assert.throws(() => bfclCategoryDataPaths("/root", "../etc"), /invalid BFCL category/u);
});

test("readBfclCategoryQuestions reads non-secret questions and never touches ground truth", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bfcl-q-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeBfclRoot(root);
  const rows = readBfclCategoryQuestions(root, "simple_python");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceId, "simple_python_0");
  assert.equal(rows[0].functionSchema[0].name, "calculate_triangle_area");
  assert.equal(rows[0].messages[0].role, "user");
  assert.ok(!JSON.stringify(rows).includes("ground_truth"));
});

test("bfclManifest surfaces the shim hashes and fails loud on shim error", () => {
  const hashes = bfclManifest("/root", ["simple_python"], {
    runShim: fakeShim({ manifest: { ok: true, categories: { simple_python: { simple_python_0: "b".repeat(64) } } } }),
  });
  assert.equal(hashes.simple_python.simple_python_0, "b".repeat(64));
  assert.throws(
    () => bfclManifest("/root", ["simple_python"], { runShim: fakeShim({ manifest: { ok: false, error: "boom" } }) }),
    /BFCL manifest failed: boom/u,
  );
});

test("evaluateBfclTask returns undefined for non-bfcl tasks (composes in the oracle chain)", () => {
  assert.equal(evaluateBfclTask({ family: "webarena" }, { answer: "x" }), undefined);
});

test("evaluateBfclTask passes iff the official checker reports valid", () => {
  const calls = [];
  const pass = evaluateBfclTask(bfclTaskRecord(), { answer: "[calculate_triangle_area(base=10, height=5)]" }, {
    runShim: fakeShim({ grade: { ok: true, valid: true, errorType: null, contentSha256: "a".repeat(64), driftOk: true, decodePreview: "[{...}]" } }, calls),
  });
  assert.equal(pass.kind, BFCL_AST_KIND);
  assert.equal(pass.required, true);
  assert.equal(pass.pass, true);
  assert.equal(pass.evidence.referenceValuesRedacted, true);
  assert.equal(pass.evidence.errorType, null);
  // The shim was asked to grade with the locked hash for drift protection.
  assert.equal(calls[0].request.lockedContentSha256, "a".repeat(64));
  assert.equal(calls[0].request.sourceId, "simple_python_0");

  const fail = evaluateBfclTask(bfclTaskRecord(), { answer: "[calculate_triangle_area(base=99, height=1)]" }, {
    runShim: fakeShim({ grade: { ok: true, valid: false, errorType: "value_error:others", contentSha256: "a".repeat(64), driftOk: true, decodePreview: "[{...}]" } }),
  });
  assert.equal(fail.pass, false);
  assert.equal(fail.evidence.errorType, "value_error:others");
});

test("evaluateBfclTask fails closed on drift, shim error, and missing metadata", () => {
  const drift = evaluateBfclTask(bfclTaskRecord(), { answer: "x" }, {
    runShim: fakeShim({ grade: { ok: true, valid: false, errorType: "material_drift", contentSha256: "c".repeat(64), driftOk: false } }),
  });
  assert.equal(drift.pass, false);
  assert.match(drift.error, /drifted from its locked content hash/u);

  const shimError = evaluateBfclTask(bfclTaskRecord(), { answer: "x" }, {
    runShim: fakeShim({ grade: { ok: false, error: "interpreter missing" } }),
  });
  assert.equal(shimError.pass, false);
  assert.match(shimError.error, /interpreter missing/u);
  assert.equal(shimError.evidence.evaluated, false);

  const noMeta = evaluateBfclTask({ family: "bfcl", bfcl: { category: "simple_python" } }, { answer: "x" }, {
    runShim: fakeShim({ grade: { ok: true, valid: true } }),
  });
  assert.equal(noMeta.pass, false);
  assert.match(noMeta.error, /missing evaluator\.bfclCategory or evaluator\.sourceId/u);
});

test("oracle survives the public projection with no gold or error text leak", () => {
  const oracle = evaluateBfclTask(bfclTaskRecord(), { answer: "[calculate_triangle_area(base=99)]" }, {
    runShim: fakeShim({ grade: { ok: true, valid: false, errorType: "value_error:base expected [10]", contentSha256: "a".repeat(64), driftOk: true, decodePreview: "[{'calculate_triangle_area': {'base': 99}}]" } }),
  });
  const publicOracle = sanitizePublicEvaluator(oracle);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.equal(publicOracle.kind, BFCL_AST_KIND);
  assert.equal(publicOracle.pass, false);
  const serialized = JSON.stringify(publicOracle);
  assert.ok(!serialized.includes("value_error:base expected"), "checker error text (may echo gold) must not survive public projection");
  assert.ok(!serialized.includes("[10]"));

  const publicResult = sanitizePublicResult({ id: "bfcl-simple_python-0", family: BFCL_FAMILY, oracle });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
  assert.ok(!JSON.stringify(publicResult).includes("[10]"));
});

test("runBfclGoldCheck is flag-gated and reports statuses only", () => {
  const task = bfclTaskRecord();
  assert.throws(() => runBfclGoldCheck(task, { goldAnswer: "x" }), /gated/u);
  const responses = {
    grade: (request) => request.answer.includes("calculate_triangle_area")
      ? { ok: true, valid: true, errorType: null, contentSha256: "a".repeat(64), driftOk: true, decodePreview: "" }
      : { ok: true, valid: false, errorType: "simple_function_checker:wrong_func_name", contentSha256: "a".repeat(64), driftOk: true, decodePreview: "" },
  };
  const gc = runBfclGoldCheck(task, {
    confirmGold: true,
    goldAnswer: "[calculate_triangle_area(base=10, height=5)]",
    runShim: fakeShim(responses),
  });
  assert.equal(gc.goldPass, true);
  assert.equal(gc.wrongPass, false);
  assert.equal(gc.pass, true);
  assert.ok(!JSON.stringify(gc).includes("[10]"));
});

// Integration test against the REAL pinned checkout + grading venv. Skips
// cleanly when they are absent so the unit suite stays hermetic.
test("official checker grades the real simple_python_0 task (gold pass, wrong fail)", (t) => {
  const bfclRoot = resolveBfclRoot(process.env);
  const questionFile = bfclCategoryDataPaths(bfclRoot, "simple_python").questionPath;
  let real;
  try {
    real = readBfclCategoryQuestions(bfclRoot, "simple_python");
  } catch {
    real = undefined;
  }
  if (real === undefined) {
    t.skip(`BFCL checkout not present at ${questionFile}`);
    return;
  }
  const hashes = (() => {
    try {
      return bfclManifest(bfclRoot, ["simple_python"], {});
    } catch (error) {
      return { error: String(error) };
    }
  })();
  if (hashes.error !== undefined || hashes.simple_python === undefined) {
    t.skip(`BFCL grading venv/shim not available: ${hashes.error ?? "no hashes"}`);
    return;
  }
  const sourceId = "simple_python_0";
  const task = {
    id: "bfcl-simple_python-0",
    family: BFCL_FAMILY,
    evaluator: { kind: BFCL_AST_KIND, bfclCategory: "simple_python", sourceId, language: "python", contentSha256: hashes.simple_python[sourceId] },
    bfcl: { category: "simple_python", sourceId },
  };
  const gold = evaluateBfclTask(task, { answer: "[calculate_triangle_area(base=10, height=5)]" });
  assert.equal(gold.pass, true, JSON.stringify(gold));
  const wrong = evaluateBfclTask(task, { answer: "[calculate_triangle_area(base=99, height=1)]" });
  assert.equal(wrong.pass, false);
});
