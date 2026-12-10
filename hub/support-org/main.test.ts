// The keyless test `omega hub check` runs: a small refund goes through, a large one is refused with a
// reason, a security report is held for a person and stays held after a restart with no model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HELD_REPLY, demo, refunds } from "./main.ts";

test("the refund rule, the held security case and the restart", async () => {
  const { lines } = await demo();
  const text = lines.join("\n");
  assert.deepEqual(refunds, ["INV-2002"]);
  assert.match(text, /billing \(\d+ model calls\): Done: I refunded \$19 for INV-2002\./);
  assert.match(text, /Refunds over \$50 need a person/);
  assert.match(text, new RegExp(`security \\(\\d+ model calls\\): ${HELD_REPLY}`));
  assert.match(lines.at(-2)!, /human \(0 model calls\)/);
});
