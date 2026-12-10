// A producer that is not the grader passes the independence rule; the grader's own id as producer
// is rejected; requiredTrustTier is the tier written into the receipt's contract.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./provenance.ts";

test("producer feeds the independence rule and requiredTrustTier sets the contract tier", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.byAgent, "promote codes=[]; contract asks strong");
  assert.equal(result.selfGraded, "reject codes=[self_authored_grader]; contract asks strong");
  assert.equal(result.weakContract, "promote codes=[]; contract asks weak");
});
