// extendToolsetForGap: the signed artifact registers a callable tool that rollback removes; the same
// signature over widened permissions is refused before the tool factory runs; a failed sandbox check
// blocks at the sandbox gate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NoopSandbox, createReversibleToolRegistry, defineSkillArtifact, extendToolsetForGap } from "@omega/core";
import { main } from "./self-extension.ts";

test("widened permissions fail the signature check; the signed artifact registers and rolls back", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "widened after signing: applied=false; skill-artifact verification failed: skill artifact signature verification failed (untrusted key or tampered content)",
    "signed: applied=true",
    "  registered: p95_latency",
    "  after rollback: 0 tool(s)"
  ]);
});

test("a failing sandbox validation blocks at the sandbox gate, and nothing is registered", async () => {
  const registry = createReversibleToolRegistry();
  let built = 0;
  const receipt = await extendToolsetForGap(
    { capability: "p95_latency", reason: "r" },
    {
      registry,
      sandbox: new NoopSandbox(),
      validateInSandbox: () => ({ ok: false, reason: "2/3 tests failed" }),
      artifact: defineSkillArtifact({ name: "s", version: "1", description: "d", tools: [] }, { allowedTools: ["p95_latency"] }),
      verification: { requireSignature: false },
      toolFactory: (proposal) => (built += 1, { name: proposal.proposedName, description: "d", inputSchema: {}, execute: () => null })
    }
  );
  assert.equal(receipt.applied, false);
  assert.equal(receipt.blockedGate, "sandbox");
  assert.equal(receipt.blockedReason, "sandbox validation failed: 2/3 tests failed");
  assert.equal(built, 0);
  assert.equal(registry.list().length, 0);
});
