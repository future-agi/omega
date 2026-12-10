// A rollback rehearsal needs rehearsal evidence; a rollback needs the undo rehearsal, the apply
// result and a checked current state; --require-approval (the default under --mode apply) needs an
// --approval-ref. `dry-run` is apply in dry-run mode. --include-bundles, --proof-out, --proof-store
// and --proof-tag add the bundles and a proof receipt; --no-record keeps the result out of the store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rollback-gates.ts";

test("rollback gates, proof and recording", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, rollback, proof, proofs, store } = await main();
  const shown = runs.slice(6);
  assert.ok(shown.every((run) => run.status === 0));
  const out = shown.map((run) => run.stdout);

  assert.match(out[0]!, /rehearsal: held; 1 open checks/);
  assert.match(out[1]!, /rehearsal: ready; 0 open checks/);
  assert.match(out[2]!, /apply: blocked\/dry_run; 3 open checks/);
  assert.match(out[3]!, /apply: blocked\/dry_run; 1 open checks/, "--require-approval with no --approval-ref");
  assert.match(out[4]!, /apply: ready\/dry_run; 0 open checks; recorded in .*; proof opr-/);
  assert.match(out[5]!, /apply: blocked\/apply; 1 open checks\n$/, "apply mode needs approval evidence");
  assert.match(out[6]!, /apply: applied\/apply; 0 open checks; restored memv_[0-9a-f]+\n$/);
  assert.equal(out[7]!.trim().split("\n").length, 3, "the two --no-record runs are not listed");

  const result = rollback as Record<string, unknown>;
  assert.equal(result.mode, "dry_run");
  assert.equal(result.approvedBy, "dana");
  assert.ok("rollbackBundle" in result && "currentBundle" in result, "--include-bundles");
  assert.equal((proof as { protocol: string }).protocol, "omega-evidence-proof/v0");
  const [record] = (proofs as { records: Array<{ tags: string[]; source: string }> }).records;
  assert.equal(record?.source, "omega-cli");
  assert.ok(record?.tags.includes("drill"));
  assert.deepEqual(store.records.map((entry) => entry.kind), ["working"], "rolled back to the working note");
});
