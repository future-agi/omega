// The smallest bench run: two smoke tasks, both passed, graded by the adapter; the run and each
// attempt land in outDir; the pass rate comes with a Wilson interval, and unknown cost stays unknown.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { SMOKE_REPLIES } from "./replies.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

const PRINTED = [
  ["PASS  answer-pong  graded by smoke-output-contains"],
  ["PASS  read-file  graded by smoke-output-contains"],
  ["pass rate 1 over 2 attempts; cost known: false"],
  ["95% interval: 0.342 to 1.000"]
];

test("runs, grades and scores the two tasks, and writes the run to outDir", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const outDir = mkdtempSync(join(tmpdir(), "omega-docs-bench-test-"));
  try {
    const { result, requests } = await withReplay({ exchanges: SMOKE_REPLIES }, () => main(outDir));
    assert.deepEqual(result.run.attempts.map((a) => [a.taskId, a.result.status, a.result.toolCalls]), [
      ["answer-pong", "completed", 0],
      ["read-file", "completed", 1]
    ]);
    // The agent read the seeded file through its tool, and the model was shown its contents.
    assert.deepEqual(requests[2]!.view.toolResults.map((r) => JSON.parse(r.output).contents), ["The code is MAGIC-73."]);
    assert.equal(result.scored.rollup.totalCostUsd, null, "no priced usage: cost is null, never 0");
    assert.equal(result.scored.rollup.totalTokens, 180);
    const lines = readFileSync(join(outDir, "attempts.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.ok(existsSync(join(outDir, "run.json")));
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), PRINTED);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), PRINTED);
});
