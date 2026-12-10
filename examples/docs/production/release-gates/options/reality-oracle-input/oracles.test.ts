// How each oracle field shapes the receipt a reality harness writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealityHarness } from "@omega/core";
import { deterministic, main } from "./oracles.ts";

test("tier filtering, strongest first, a crashing oracle, independence and refutation", async () => {
  const r = await main();

  // The weak judge is registered first, but the strong suite runs first and decides.
  assert.equal(r.strongestFirst.status, "passed");
  assert.deepEqual(r.strongestFirst.verifier, {
    id: "release-suite", kind: "execution", trustTier: "strong", independent: true, version: "ci-2026.09"
  });
  assert.deepEqual(r.strongestFirst.checks.map((c) => c.id), ["suite"], "the judge never ran");

  // Only a weak oracle for a strong contract: no pass, whatever it would have said.
  assert.equal(r.onlyWeak.status, "oracle_insufficient");

  // A throwing oracle becomes an inconclusive check, and the next oracle decides.
  assert.deepEqual(r.crashThenPass.checks.map((c) => [c.id, c.status]), [
    ["flaky-probe:insufficient", "oracle_insufficient"],
    ["suite", "passed"]
  ]);
  assert.equal(r.crashThenPass.status, "passed");

  // Two agreeing oracles, but only one independent: the quorum is not met.
  assert.equal(r.selfCheckInQuorum.status, "oracle_insufficient");
  // A refuter that finds nothing clears the quorum; one that finds a counterexample vetoes it.
  assert.equal(r.refuterCleared.status, "passed");
  assert.equal(r.refuterFound.status, "failed");
  assert.equal(r.refuterFound.verifier.id, "fuzzer");
});

test("an invalid oracle is refused when it is registered", () => {
  assert.throws(
    () => createRealityHarness({ oracles: [{ id: "x", kind: "vibes" as "custom", trustTier: "strong", run: () => ({ checks: [] }) }] }),
    /Unknown oracle kind: vibes/
  );
  assert.throws(
    () => createRealityHarness({ oracles: [{ id: " ", kind: "custom", trustTier: "strong", run: () => ({ checks: [] }) }] }),
    /oracle\.id is required/
  );
});

test("now, newId and verify metadata make a receipt reproducible", async () => {
  const receipt = await deterministic();
  assert.equal(receipt.id, "gtr_build-81");
  assert.equal(receipt.generatedAt, "2026-09-24T10:00:00.000Z");
  assert.deepEqual(receipt.checks.map((c) => c.id), ["smoke-81"], "the oracle read the metadata verify was given");
  assert.equal(receipt.status, "passed");
});
