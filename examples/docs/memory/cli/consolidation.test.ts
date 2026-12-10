// A plan proposes archive, prune and index-refresh actions; a receipt holds until it is reviewed and
// carries eval evidence; a rehearsal needs evidence and action coverage; apply defaults to a dry run
// and only --mode apply changes the store; the rollback restores the snapshot the plan was made from.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./consolidation.ts";

interface Plan { actions: Array<{ kind: string }>; gates: Array<{ name: string; status: string }> }
interface Receipt { status: string; applyDecision: string; reviewStatus: string; reviewerId: string; evalEvidenceRefs: string[] }

test("plan, receipt, rehearse, apply and roll back", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, afterApply, store, plan, receipt } = await main();
  assert.ok(runs.every((run) => run.status === 0));

  const { actions, gates } = plan as unknown as Plan;
  assert.deepEqual(
    actions.map((action) => action.kind).sort(),
    ["archive_working_memory", "prune_memory", "refresh_retrieval_index"],
    "record actions come in record-id order, so compare them as a set"
  );
  assert.deepEqual(gates.find((gate) => gate.name === "operator_review_required")?.status, "pending");

  assert.match(runs[5]!.stdout, /^memory consolidation receipt: held\/hold; 2 pending checks/);
  const approved = receipt as unknown as Receipt;
  assert.deepEqual(
    [approved.status, approved.applyDecision, approved.reviewStatus, approved.reviewerId],
    ["ready", "apply", "approved", "dana"]
  );
  assert.deepEqual(approved.evalEvidenceRefs, ["eval:retrieval-smoke"]);

  assert.match(runs[8]!.stdout, /^memory consolidation apply: ready\/dry_run; 0 open checks\n$/, "no --mode: a dry run");
  assert.match(runs[9]!.stdout, /^memory consolidation apply: applied\/apply; 0 open checks; restored memv_/);

  // After apply: the working note is archived to episodic and the older duplicate is pruned (the
  // keeper is the copy with the higher importance, then the newer one).
  assert.deepEqual(
    afterApply.records.map((record) => [record.kind, record.content]),
    [["episodic", "Standup moved to 10:00."], ["procedural", "Deploys need the staging smoke test first."]]
  );
  // After the rollback: the store is back to the three records the plan started from.
  assert.deepEqual(store.records.map((record) => record.kind), ["working", "procedural", "procedural"]);
  assert.match(runs[13]!.stdout, /^memory consolidation rollback apply: applied\/apply; 0 open checks; restored memv_/);
  assert.match(runs[16]!.stdout, /memconrollback_[0-9a-f]+ applied\/apply receipt memconrec_/);
});
