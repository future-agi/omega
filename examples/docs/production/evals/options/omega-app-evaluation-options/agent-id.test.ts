// agentId picks the agent every case runs; an unknown id throws before any case runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./agent-id.ts";

test("the default agent, a named agent, and an unknown id", async () => {
  const { byDefault, billing, unknown } = await main();
  assert.equal(byDefault.caseResults[0]!.output.agentId, "triage");
  assert.equal(billing.caseResults[0]!.output.agentId, "billing");
  assert.equal(billing.passed, true);
  assert.equal(unknown, "Unknown agent: refunds");
});
