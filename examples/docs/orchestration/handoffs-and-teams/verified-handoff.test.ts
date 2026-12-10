// makeVerifiedHandoff keeps only the payload that matches `verified`, and drops one with no command
// (a pass) or no reason and evidence (a fail); buildReconciliationPrompt renders the refutation after
// the current context, and maxFieldChars clips each carried field.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./verified-handoff.ts";

test("handoff shapes and the reconciliation prompt", async () => {
  const { passed, failed, empty, next, clipped } = await main();
  assert.deepEqual(passed, {
    verified: true,
    scoredHandoff: { verificationCommand: "node check-total.mjs 64.80", observedOutput: "ok total=64.80" }
  });
  assert.deepEqual(failed, {
    verified: false,
    refutation: { role: "price-checker", reason: "Tax applied twice.", evidence: "expected 64.80, got 69.98" }
  });
  assert.deepEqual(empty, { verified: true });
  assert.ok(next.startsWith("--- YOUR CURRENT DELIVERABLE / CONTEXT ---\nQuote: total $69.98\n\n"));
  assert.match(next, /Decisive disagreement: Tax applied twice\./);
  assert.ok(clipped.startsWith("--- INDEPENDENT VERIFIER REFUTATION"), "no context block when the context is empty");
});

test("maxFieldChars clips carried fields, never below 80", async () => {
  const { buildReconciliationPrompt, makeVerifiedHandoff } = await import("@omega/core");
  const long = makeVerifiedHandoff({ verified: false, refutation: { reason: "x".repeat(500) } });
  const line = (prompt: string) => prompt.split("\n").find((entry) => entry.startsWith("Decisive"))!;
  assert.equal(line(buildReconciliationPrompt(long, "", { maxFieldChars: 100 })).length, "Decisive disagreement: ".length + 100);
  assert.equal(line(buildReconciliationPrompt(long, "", { maxFieldChars: 10 })).length, "Decisive disagreement: ".length + 80);
  assert.equal(line(buildReconciliationPrompt(long, "")).length, "Decisive disagreement: ".length + 500);
});
