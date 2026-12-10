// The capped run fails past its third superstep. The handler's error fails the mail run, and the
// email was sent once despite `retry`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./limits-and-events.ts";

test("maxSupersteps fails a long run; a throwing onEvent fails the run without a retry", async () => {
  const { capped, broken, emails } = await main();
  assert.equal(capped.status, "failed");
  assert.deepEqual(capped.output, { error: "Workflow exceeded max supersteps: 3" });
  assert.equal(capped.supersteps, 3);

  assert.equal(broken.status, "failed");
  assert.deepEqual(broken.output, { error: "audit log unavailable" });
  assert.equal(emails, 1);
});
