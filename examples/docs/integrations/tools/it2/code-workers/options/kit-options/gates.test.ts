// The kit's gates: missing evidence fails (or warns with allowPendingEvidence), attached evidence
// passes, a failed pool eval, a transcript policy of none and a secret in the result each fail one
// gate. The same options always give the same kit id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaCodeWorkerAdapterKitResult } from "@omega/code-worker-adapter";
import { main as evidenceRefs } from "./evidence-refs.ts";
import { main } from "./gates.ts";

test("each kit option moves exactly the gate it governs", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "no evidence yet: failed, ready=false (delegated_work_execution=failed, worker_pool_receipt=failed, worker_pool_eval=failed)",
    "no evidence, allowPendingEvidence: warning, ready=false (delegated_work_execution=warning, worker_pool_receipt=warning, worker_pool_eval=warning)",
    "trial evidence attached: passed, ready=true (all gates passed)",
    "pool eval did not pass: failed, ready=false (worker_pool_eval=failed)",
    "transcripts not kept: failed, ready=false (redaction=failed)",
    "a secret in the manifest: failed, ready=false (no_forbidden_substrings=failed)"
  ]);
});

test("a fixed generatedAt gives the same kit id; a manifest or manifestInput is required", () => {
  const options = { manifestInput: { command: "my-coding-cli", createdAt: "2026-09-01T00:00:00.000Z" }, generatedAt: "2026-09-01T00:00:00.000Z" };
  assert.equal(createOmegaCodeWorkerAdapterKitResult(options).kitId, createOmegaCodeWorkerAdapterKitResult(options).kitId);
  assert.throws(() => createOmegaCodeWorkerAdapterKitResult({}), /requires a manifest or manifestInput/);
});

test("record ids become omega:// refs, given refs are kept, and kitId replaces the derived id", async (t) => {
  t.mock.method(console, "log", () => {});
  const { kit, lines } = await evidenceRefs();
  assert.equal(kit.kitId, "typo-fixer-admission");
  assert.equal(kit.ready, true, "refs with no status count as attached");
  assert.deepEqual(kit.metadata, { ticket: "OPS-12" });
  assert.equal(kit.gates.find((g) => g.id === "no_forbidden_substrings")!.status, "passed");
  assert.equal(lines[1], "adapter record: omega://delegated-worker-adapter-records/adapter-7");
  assert.equal(lines[4], "pool eval: https://ci.example.com/evals/42");
});
