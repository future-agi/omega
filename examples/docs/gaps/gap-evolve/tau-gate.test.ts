// The tau-bench evidence example: pure and keyless; the import reads a committed results file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tau-gate.ts";

export const EXPECTED = [
  "plan: tau2 run --domain retail ... (pass^k for k = 1,2,3,4)",
  "imported: 3 tasks x 4 trials, success 0.75",
  "  pass^1 0.75, pass^2 0.56, pass^3 0.42, pass^4 0.33",
  "transcripts imported: false",
  "release gate: pass",
  "leaderboard gate: fail; pass^4 0.3333 is below required 0.5000; " +
    "core domains retail, airline, and telecom are not all present"
];

test("the import keeps counts and hashes, and each gate names every reason it fails", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const evidence = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.doesNotMatch(JSON.stringify(evidence), /not imported/, "no transcript or task text is kept");
  assert.equal(evidence.domains[0]!.artifactRefs[0]!.sha256.length, 64);
  assert.equal(evidence.summary.datasetVersion, "1746a25", "pinned from the run's git commit");
});

test("an import with no paths and a threshold outside 0 to 1 are refused", async () => {
  const { importTauBenchReferenceRunEvidence, createTauBenchReferenceGateResult } = await import("@omega/bench");
  await assert.rejects(importTauBenchReferenceRunEvidence({ paths: [] }), /requires at least one results directory/);
  const evidence = await main().catch(() => undefined);
  assert.ok(evidence);
  assert.throws(() => createTauBenchReferenceGateResult(evidence, { minSuccessRate: 1.5 }), /minSuccessRate/);
});
