// Declining to perturb reports the F-stored-perturb arm as skipped and fails the verdict; leaving
// perturbStoredVector out runs no such arm. dispose runs exactly once per store the kit created.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./perturb-and-dispose.ts";

test("perturbStoredVector and dispose", async () => {
  const result = await main();
  assert.equal(result.declined.verdict, "FAIL");
  assert.deepEqual(result.declined.arm, {
    arm: "F-stored-perturb",
    expected: "different",
    ok: false,
    skipped: "subject declined to perturb its stored vector"
  });
  assert.deepEqual(result.declined.reasons, [
    "arm F-stored-perturb skipped: subject declined to perturb its stored vector"
  ]);
  assert.equal(result.plain.verdict, "PASS-BASE-ONLY");
  assert.deepEqual(result.plain.arms, [
    "base",
    "F-seed-perturb",
    "identity-alive-list",
    "identity-alive-delete",
    "identity-list",
    "identity-delete"
  ]);
  assert.ok(result.created > 0);
  assert.equal(result.disposed, result.created);
  assert.equal(result.disposedEachOnce, true);
});
