// request_changes keeps the candidate open; the note and the edit land on the receipt; approval
// stores the edit; a closed candidate needs reopen; list() filters by status and proposer kind and
// sorts by occurrences.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./note-and-filter.ts";

test("decision inputs and list filters", async () => {
  const result = await main();
  assert.deepEqual(result.asked, {
    status: "changes_requested",
    note: "Say which approver: finance or the requester's manager.",
    by: { kind: "human", id: "dana@acme", displayName: "Dana", role: "finance" }
  });
  const edit = "Refunds above 5,000 USD need a second approver from finance.";
  assert.deepEqual(result.approved, { status: "approved", approvedContent: edit, editedContent: edit });
  assert.equal(result.again, "memory_promotion_invalid_state");
  assert.deepEqual(result.reopened, { status: "pending", note: "The refund policy changed." });
  assert.deepEqual(result.pending, ["mpq_0001 x2", "mpq_0002 x1"]);
  assert.deepEqual(result.fromPeople, ["mpq_0002 x1"]);
  assert.deepEqual(result.receipts, ["0:request_changes", "1:approve", "2:reopen"]);
});
