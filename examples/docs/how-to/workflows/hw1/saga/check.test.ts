// Pins what the "Check that it works" script prints: a SIGKILL mid-checkout, one charge, one undo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "crash: killed by SIGKILL while the carrier call was in flight",
  "journal: reserve succeeded, charge succeeded, ship started",
  "plan: needs_review (blocked), unsafe: ship",
  "re-drive: reserve replayed, charge replayed, ship ran, receipt ran -> succeeded",
  "calls: bank.charge 1, carrier.ship 2 with 1 key",
  "receipt: Order 1042: charged ch_1042, tracking trk_1042.",
  "order 1043: failed at ship (carrier rejected the delivery address); plan needs_compensation",
  "undo: bank.refund ch_1043, warehouse.release res_1043; second pass 0; plan now terminal"
];

test("the check crashes checkout 1042, re-drives it with one charge, and undoes checkout 1043", async () => {
  assert.deepEqual(await main(), EXPECTED);
});
