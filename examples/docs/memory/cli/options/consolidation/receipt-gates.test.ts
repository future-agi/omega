// --require-eval-evidence holds an approved receipt that has no --eval-ref; a rejected review blocks
// it; the evidence flags, --cycle-id, --actor-id and the impact JSON are recorded; --no-record keeps
// it out of the receipt store. A rehearsal needs rehearsal evidence and action coverage unless told
// otherwise. Apply needs a rehearsal unless --no-rehearsal, and refuses a store that changed since
// the plan's snapshot unless --allow-source-snapshot-drift.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./receipt-gates.ts";

interface Receipt { cycleId: string; actorId: string; reviewEvidenceRefs: string[]; evalEvidenceRefs: string[]; retrievalImpact: Record<string, unknown> }

test("receipt, rehearsal and apply gates", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, receipt, applied, store } = await main();
  const shown = runs.slice(3);
  assert.ok(shown.every((run) => run.status === 0));
  const out = shown.map((run) => run.stdout);

  assert.match(out[0]!, /receipt: held\/hold; 1 pending checks/);
  assert.match(out[1]!, /receipt: blocked\/blocked/);
  assert.match(out[2]!, /receipt: ready\/apply; 0 pending checks\n$/, "--no-record: nothing recorded");
  const saved = receipt as unknown as Receipt;
  assert.equal(saved.cycleId, "weekly-39");
  assert.equal(saved.actorId, "ops-bot");
  assert.deepEqual(saved.reviewEvidenceRefs, ["review:OPS-12"]);
  assert.deepEqual(saved.evalEvidenceRefs, ["eval:retrieval"]);
  assert.deepEqual(saved.retrievalImpact, { recallAt10: "unchanged" });

  assert.match(out[3]!, /rehearsal: held\/hold; 2 pending checks/);
  assert.match(out[4]!, /rehearsal: ready\/apply; 0 pending checks/);
  assert.match(out[5]!, /apply: blocked\/dry_run; 1 open checks/, "no rehearsal given");
  assert.match(out[6]!, /apply: ready\/dry_run; 0 open checks/);
  assert.match(out[8]!, /apply: blocked\/apply; 1 open checks/, "the store drifted");
  assert.match(out[9]!, /apply: applied\/apply/);
  assert.ok("candidateBundle" in (applied as Record<string, unknown>), "--include-candidate-bundle");
  assert.deepEqual(
    store.records.map((record) => [record.kind ?? null, record.content]),
    [["episodic", "Standup moved to 10:00."], [null, "Retro moved to Thursday."]]
  );
  assert.equal(out[10]!.trim().split("\n").length, 2);
});
