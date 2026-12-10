// Patch checks, keyless: the default policy blocks a protected path and warns on a manifest, and
// two patches with the same line counts but different text compare as diverged by content.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaWorkerPatchCapture, compareOmegaWorkerPatchCaptures, evaluateOmegaWorkerPatchPolicy } from "@omega/core";
import { main } from "./patch-checks.ts";

export const EXPECTED = [
  "policy: blocked, risk critical",
  "  blocking protected_path_changed: .env",
  "  warning warning_path_changed: package.json",
  "  blocking risk_level_threshold: Patch risk critical exceeds max allowed risk high.",
  "compare: diverged; src/price.js content different",
  "  same line counts: true, digests f2dc2be7ff47 vs 7f44363b85ff"
];

test("policy and content comparison", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { policy, compared } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(policy.metrics.protectedPathHits, 1);
  assert.equal(compared.metrics.contentDivergentFiles, 1);
});

test("a capture with no diff body cannot be called identical", () => {
  const file = { path: "src/price.js", insertions: 1, deletions: 1 };
  const a = createOmegaWorkerPatchCapture({ captureId: "a", files: [file] });
  const b = createOmegaWorkerPatchCapture({ captureId: "b", files: [file] });
  const compared = compareOmegaWorkerPatchCaptures(a, b);
  assert.equal(compared.status, "compatible");
  assert.equal(compared.files[0]?.content, "unverified");
});

test("a policy can be loosened field by field", () => {
  const capture = createOmegaWorkerPatchCapture({ files: [{ path: ".env", changeKind: "added", insertions: 1 }] });
  const loose = evaluateOmegaWorkerPatchPolicy(capture, { policy: { protectedPathPatterns: [] } });
  assert.equal(loose.status, "passed");
});

test("a secret in the stored diff is masked by default", () => {
  const key = ["sk", "abcdefghijklmnopqrstuvwxyz"].join("-");
  const capture = createOmegaWorkerPatchCapture({
    files: [{ path: "src/client.js" }],
    diff: `+++ b/src/client.js\n@@ -0,0 +1 @@\n+const key = "${key}";\n`
  });
  assert.equal(capture.diffRedacted, true);
  assert.doesNotMatch(capture.diff ?? "", new RegExp(key));
});
