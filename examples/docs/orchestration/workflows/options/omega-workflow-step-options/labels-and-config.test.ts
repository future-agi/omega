// label and description land on the node; config keys are merged, and the step option wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./labels-and-config.ts";

test("label, description and config", async () => {
  const [input, reply] = await main();
  assert.equal(input!.label, "Ticket");
  assert.equal(input!.description, "The ticket as it arrived.");
  assert.deepEqual(reply!.config, { resumeKey: "customer-reply", timeoutMs: 60_000 });
});
