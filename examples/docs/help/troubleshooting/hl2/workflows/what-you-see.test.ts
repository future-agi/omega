// Pins every message the Workflows and durable runs troubleshooting page quotes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as cli } from "./cli.ts";
import { CASES, main } from "./what-you-see.ts";

export const EXPECTED: Readonly<Record<string, string>> = {
  "max-supersteps": 'failed: {"error":"Workflow exceeded max supersteps: 2"}',
  "still-waiting":
    'waiting: {"waiting":{"kind":"wait","nodeId":"reply","reason":"Workflow is waiting for external input.",' +
    '"resumeKey":"customer-reply","input":{"ticket":"T-77"}}}',
  "unknown-node": "Error: Checkpoint workflow_checkpoint_<id> references unknown workflow node: reply",
  "journal-conflict":
    "Error: Omega durable-task journal transition conflict for dtsk-9abd3f957e7aeca116d5cfeb: cannot replace succeeded with succeeded.",
  "failed-epoch":
    "Error: Omega durable-task journal transition conflict for dtsk-511f2139110b728927056390: cannot replace failed with started.",
  "run-not-found": "Error: Durable run not found: durable_run_missing",
  "claim-running": "DurableRunClaimError: Durable run durable_run_<id> is running and cannot be claimed.",
  "budget-exceeded": "status: killed\nHarnessSdkError (budget_exceeded): Agent process agent_process_<id> killed on budget breach."
};

test("every library case prints the text the page quotes", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
  for (const [name, text] of Object.entries(EXPECTED)) assert.equal(await main(name), text, name);
});

test("the CLI cases fail with their messages, and the fixes exit 0", () => {
  const notFound = cli("run-not-found");
  assert.deepEqual(notFound.statuses, [1]);
  assert.match(notFound.transcript, /\nWorkflow run not found: workflow_run_missing\nStore: runs\.json\n\(exit status 1\)$/);
  const agent = cli("unknown-agent");
  assert.deepEqual(agent.statuses, [1]);
  assert.ok(agent.transcript.includes("Failed node: draft Workflow node draft references unknown agent: drafter"));
  const approval = cli("approval-not-found");
  assert.deepEqual(approval.statuses, [0, 1, 1]);
  assert.ok(approval.transcript.includes("Workflow approval not found: <workflow_run> approval=sign-off\nStore: runs.json"));
  assert.ok(approval.transcript.includes("Store: .omega/workflow-runs.json"));
  const invalid = cli("invalid");
  assert.deepEqual(invalid.statuses, [1]);
  assert.ok(invalid.transcript.includes("Validation: blocked"));
  assert.ok(invalid.transcript.includes('- error $.edges: Workflow graph must be acyclic; cycle includes "draft".'));
  assert.ok(cli("fix-agent").transcript.includes("Status: waiting"));
  const fixed = cli("fix-approval");
  assert.deepEqual(fixed.statuses, [0, 0, 0]);
  assert.ok(fixed.transcript.includes("approval=release-manager"));
  assert.ok(fixed.transcript.includes("Status: succeeded"));
  const listed = cli("fix-list");
  assert.deepEqual(listed.statuses, [0, 0]);
  assert.match(listed.transcript, /\nWorkflow run store: runs\.json\nRuns: 1\n\n- <workflow_run> waiting workflow=release-notes /);
});
