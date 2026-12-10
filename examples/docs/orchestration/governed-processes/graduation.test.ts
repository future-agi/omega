// graduate() maps the definition onto a managed agent spec: a slug id, duty as purpose, tokens as a
// per-task budget and wall time as the process budget, scopes kept in metadata, and a fail-closed
// approval policy. createManagedAgentSpec accepts it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graduation.ts";

test("the process definition graduates to a valid managed spec", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { input, spec } = await main();

  assert.equal(input.id, "report-writer");
  assert.equal(input.accountId, "acct-acme");
  assert.equal(input.schedule, "0 2 * * *");
  assert.deepEqual(input.allowedTools, []);
  assert.deepEqual(input.metadata, { graduatedScopes: ["reports:write"] });
  assert.deepEqual(input.sandboxPolicy, { kind: "local", envPassthrough: [] });
  assert.deepEqual(input.approvalPolicy, { riskyActions: "require_approval" });
  assert.equal(spec.memoryScope.id, "agent:report-writer");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "id: report-writer; purpose: write tonight's support status report",
    'budget: {"perTask":{"maxTokens":4000},"monthly":{"maxWallMs":60000}}',
    'approval: {"riskyActions":"require_approval","approvers":[]}',
    "sandbox: local"
  ]);
});
