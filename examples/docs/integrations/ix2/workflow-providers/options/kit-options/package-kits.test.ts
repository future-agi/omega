// The package kits' options: a fixed check time and evidence labels; a forbidden value found in the
// evidence fails the kit (and is not redacted); the graph kit's runtime-session proof.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./package-kits.ts";

test("labels, the forbidden input, and the session proof", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { local, graph } = await main();
  assert.equal(local.checkedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(local.releaseEvidence.uri, "s3://evidence/invoice-batch.json");
  assert.ok(JSON.stringify(local.report).includes("batch 2026-09-25"), "the workflow kit does not redact");
  assert.equal(local.report.invocation?.record.invocation.conversationId, "billing-2026-09-25");
  assert.equal(graph.report.resume?.record.invocation.input, "Sync is twice as fast. Fixed the login loop.");
  assert.ok(graph.nativeRuntimeSession, "the proof is attached to the result");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "local: failed; invoice-batch-kit (fingerprint: a sha256 of the report)",
    "  no_secret_values failed; receipt billing-runtimes",
    "graph: passed; resume succeeded",
    "  session proof: 2 workflow runs, eval true"
  ]);
});
