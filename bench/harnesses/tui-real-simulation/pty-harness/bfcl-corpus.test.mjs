import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  bfclManifestDigest,
  bfclTask,
  bfclTurnText,
  buildBfclTasks,
  loadBfclCategoryTasks,
} from "./bfcl-corpus.mjs";
import { BFCL_AST_KIND, BFCL_FAMILY, BFCL_RUNTIME } from "./bfcl-evaluator.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe, sanitizePublicResult } from "./public-result.mjs";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function writeJsonl(path, rows) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function makeBfclRoot(root) {
  const dataDir = resolve(root, "bfcl_eval", "data");
  mkdirSync(join(dataDir, "possible_answer"), { recursive: true });
  writeJsonl(join(dataDir, "BFCL_v4_simple_python.json"), [
    {
      id: "simple_python_0",
      question: [[{ role: "system", content: "You are helpful." }, { role: "user", content: "Area base 10 height 5." }]],
      function: [{ name: "calculate_triangle_area", description: "Area.", parameters: { type: "dict", properties: { base: { type: "integer" }, height: { type: "integer" } }, required: ["base", "height"] } }],
    },
    {
      id: "simple_python_1",
      question: [[{ role: "user", content: "Add 2 and 3." }]],
      function: [{ name: "add", description: "Add.", parameters: { type: "dict", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } }],
    },
  ]);
  writeJsonl(join(dataDir, "possible_answer", "BFCL_v4_simple_python.json"), [
    { id: "simple_python_0", ground_truth: [{ calculate_triangle_area: { base: [10], height: [5] } }] },
    { id: "simple_python_1", ground_truth: [{ add: { a: [2], b: [3] } }] },
  ]);
  return root;
}

test("bfclTurnText presents schema + question + emit instructions and never leaks ground truth", () => {
  const turn = bfclTurnText({
    functionSchema: [{ name: "add", description: "Add.", parameters: { type: "dict", properties: { a: { type: "integer" } } } }],
    messages: [{ role: "user", content: "Add 2 and 3." }],
    language: "python",
  });
  assert.match(turn, /Available functions:/u);
  assert.match(turn, /"name": "add"/u);
  assert.match(turn, /USER: Add 2 and 3\./u);
  assert.match(turn, /Python list/u);
  assert.match(turn, /\[function_name\(param1=value1, param2=value2\)\]/u);
});

test("java and javascript turns instruct the matching call syntax", () => {
  assert.match(bfclTurnText({ functionSchema: [{ name: "f" }], messages: [{ role: "user", content: "x" }], language: "java" }), /Java call syntax/u);
  assert.match(bfclTurnText({ functionSchema: [{ name: "f" }], messages: [{ role: "user", content: "x" }], language: "javascript" }), /JavaScript call syntax/u);
});

test("bfclTask emits a normalized record with grading material hashed, never embedded", () => {
  const record = bfclTask({
    category: "simple_python",
    index: 3,
    sourceId: "simple_python_3",
    functionSchema: [{ name: "add", parameters: { type: "dict", properties: {} } }],
    messages: [{ role: "user", content: "Add." }],
    contentSha256: HASH_A,
    source: { commit: "deadbeefcafe", versionPrefix: "BFCL_v4" },
  });
  assert.equal(record.id, "bfcl-simple_python-3");
  assert.equal(record.family, BFCL_FAMILY);
  assert.equal(record.category, "tool-call");
  assert.equal(record.runnable, true);
  assert.equal(record.runtime, BFCL_RUNTIME);
  assert.equal(record.turns.length, 1);
  assert.equal(record.evaluator.kind, BFCL_AST_KIND);
  assert.equal(record.evaluator.bfclCategory, "simple_python");
  assert.equal(record.evaluator.sourceId, "simple_python_3");
  assert.equal(record.evaluator.contentSha256, HASH_A);
  assert.equal(record.bfcl.language, "python");
  assert.equal(record.source.commit, "deadbeefcafe");
  assert.ok(!JSON.stringify(record).includes("ground_truth"));
  assert.throws(() => bfclTask({ category: "simple_python", index: 0, sourceId: "x", functionSchema: [{ name: "f" }], messages: [], contentSha256: "short" }), /valid content hash/u);
  assert.throws(() => bfclTask({ category: "exec_simple", index: 0, sourceId: "x", functionSchema: [{ name: "f" }], messages: [], contentSha256: HASH_A }), /unsupported BFCL AST category/u);
});

test("loadBfclCategoryTasks pairs on-disk questions with manifest hashes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bfcl-load-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeBfclRoot(root);
  const tasks = loadBfclCategoryTasks(root, "simple_python", { simple_python_0: HASH_A, simple_python_1: HASH_B }, { commit: "abc" });
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((task) => task.id), ["bfcl-simple_python-0", "bfcl-simple_python-1"]);
  assert.equal(tasks[0].evaluator.contentSha256, HASH_A);
  // System + user messages both rendered into the turn.
  assert.match(tasks[0].turns[0], /SYSTEM: You are helpful\./u);
  assert.match(tasks[0].turns[0], /USER: Area base 10 height 5\./u);
  // Distinct material fingerprints (turns + evaluator differ per task).
  assert.notEqual(materialTaskFingerprint(tasks[0]), materialTaskFingerprint(tasks[1]));
  assert.throws(
    () => loadBfclCategoryTasks(root, "simple_python", { simple_python_0: HASH_A }, {}),
    /missing a content hash for simple_python simple_python_1/u,
  );
});

test("buildBfclTasks builds every locked category and enforces counts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bfcl-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeBfclRoot(resolve(root, "checkout"));
  const source = {
    path: "checkout",
    commit: "deadbeef",
    versionPrefix: "BFCL_v4",
    categories: ["simple_python"],
    records: 2,
    tasks: { simple_python: { records: 2 } },
  };
  const manifestResponse = { ok: true, categories: { simple_python: { simple_python_0: HASH_A, simple_python_1: HASH_B } } };
  const records = await buildBfclTasks(root, source, { runShim: () => manifestResponse });
  assert.equal(records.length, 2);
  assert.ok(records.every((record) => record.family === BFCL_FAMILY));
  const publicResult = sanitizePublicResult({ id: records[0].id, family: records[0].family, oracle: undefined });
  assertPublicArtifactSafe(publicResult, { kind: "result" });

  // Count mismatch must fail loud.
  await assert.rejects(
    buildBfclTasks(root, { ...source, records: 5 }, { runShim: () => manifestResponse }),
    /produced 2 records, lock expects 5/u,
  );

  // Unsupported category in the lock must fail loud.
  await assert.rejects(
    buildBfclTasks(root, { ...source, categories: ["exec_simple"] }, { runShim: () => manifestResponse }),
    /unsupported AST category: exec_simple/u,
  );

  // A locked manifest digest is enforced; drift fails loud.
  const digest = bfclManifestDigest(manifestResponse.categories);
  const good = await buildBfclTasks(root, { ...source, manifestSha256: digest }, { runShim: () => manifestResponse });
  assert.equal(good.length, 2);
  await assert.rejects(
    buildBfclTasks(root, { ...source, manifestSha256: "f".repeat(64) }, { runShim: () => manifestResponse }),
    /drifted from its locked manifest digest/u,
  );
});
