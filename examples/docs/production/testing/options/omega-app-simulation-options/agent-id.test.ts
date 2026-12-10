// agentId picks the agent every turn runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./agent-id.ts";

test("the default agent, then the named one", async () => {
  const { byDefault, billing } = await main();
  assert.equal(byDefault.turnResults[0]!.output.agentId, "triage");
  assert.equal(billing.turnResults[0]!.output.agentId, "billing");
  assert.equal(billing.passed, true);
});
