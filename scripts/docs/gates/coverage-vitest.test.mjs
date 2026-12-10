import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ciCoverage, commandEntries } from "./_coverage.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RUNNER = "pnpm --filter @omega/core exec vitest run";

test("a core vitest run names each listed suite as an entry", () => {
  assert.deepEqual(commandEntries(ROOT, `${RUNNER} src/event-workflow.test.ts src/prompt-templates.test.ts`), [
    "packages/core/src/event-workflow.test.ts",
    "packages/core/src/prompt-templates.test.ts"
  ]);
});

test("a core vitest run with a flag, a glob or a missing file names nothing it cannot prove", () => {
  assert.deepEqual(commandEntries(ROOT, `${RUNNER} --coverage src/event-workflow.test.ts`), []);
  assert.deepEqual(commandEntries(ROOT, `${RUNNER} src/*.test.ts`), []);
  assert.deepEqual(commandEntries(ROOT, `${RUNNER} src/no-such-suite.test.ts`), []);
  assert.deepEqual(commandEntries(ROOT, `${RUNNER}`), []);
});

test("REAL REPO: CI runs the core suites the docs include", () => {
  const coverage = ciCoverage(ROOT);
  for (const file of [
    "packages/core/src/prompt-templates.test.ts",
    "packages/core/src/answer-correctness-evaluators.test.ts",
    "packages/core/src/event-workflow-retry.test.ts",
    "packages/core/src/event-workflow.test.ts"
  ]) {
    assert.ok(coverage.covers(file), `${file} is not reached by a CI runner`);
  }
});
