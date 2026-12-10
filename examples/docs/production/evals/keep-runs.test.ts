// What the eval registry keeps: a suite version, and runs linked to it that survive a reload.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileEvalRegistry } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./keep-runs-output.ts";
import { main } from "./keep-runs.ts";
import { BASELINE_AND_CANDIDATE_REPLIES } from "./replies.ts";

test("a saved suite, two recorded runs, and a filtered read from the file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-evals-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const storePath = join(dir, "evals.json");
  const { result } = await withReplay({ exchanges: BASELINE_AND_CANDIDATE_REPLIES }, () => main(storePath));
  const { suiteRecord, runs, failing } = result;

  assert.deepEqual([suiteRecord.suiteId, suiteRecord.version, suiteRecord.authorId, suiteRecord.tags], ["order-desk", 1, "qa", ["orders"]]);
  // Each run names the suite version it ran against, the agent and its fingerprint, and its label.
  const byLabel = [...runs].sort((a, b) => String(a.label).localeCompare(String(b.label)));
  assert.deepEqual(byLabel.map((run) => [run.label, run.agentId, run.suiteRecordId, run.suiteVersion, run.passed]), [
    ["baseline", "desk-v1", suiteRecord.id, 1, false],
    ["candidate", "desk-v2", suiteRecord.id, 1, true]
  ]);
  assert.notEqual(byLabel[0]!.agentFingerprint, byLabel[1]!.agentFingerprint);
  assert.deepEqual(byLabel.map((run) => [run.score, run.traceIds.length]), [[0.75, 2], [1, 2]]);
  assert.deepEqual(failing.map((run) => run.label), ["baseline"]);
  // The file holds the suite version and both runs, with the full result of each.
  const saved = JSON.parse(readFileSync(storePath, "utf8"));
  assert.deepEqual([saved.version, saved.suites.length, saved.runs.length], [2, 1, 2]);
  const reloaded = await new FileEvalRegistry(storePath).getRun(byLabel[1]!.id);
  assert.equal(reloaded?.result.caseResults.length, 2);
});

test("the output script prints the runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "suite order-desk v1: evalsuite_4c0f137d6651056f",
    "baseline: desk-v1, 1/2 cases, failed",
    "candidate: desk-v2, 2/2 cases, passed",
    "failing runs: baseline"
  ]);
});
