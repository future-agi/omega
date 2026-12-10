// The "Answer an approval over HTTP" page (deploy/answer-an-approval.md): its two curl commands, run as written against a served governed project,
// list a waiting run's Policy approval and approve it; the receipt names the token as the actor; a rejection fails
// the run. Keyless: the `omega init` project runs on its echo model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { APPROVE_COMMAND, INIT_COMMAND, LIST_COMMAND, SERVE_COMMAND, START_COMMAND, main } from "./approval.ts";

test("the page's curl commands list and approve a run waiting at the governed project's approval", { timeout: 110_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const ran = await main();
  assert.equal(ran.listed.interrupts.length, 1, ran.serveLog);
  const [waiting] = ran.listed.interrupts;
  assert.equal(waiting?.kind, "approval");
  assert.equal(typeof ran.approvalNodeId, "string");
  assert.equal(waiting?.nodeId, ran.approvalNodeId);
  assert.equal(waiting?.status, "pending");
  assert.equal(ran.approved.interrupt.status, "resolved");
  assert.equal((ran.approved.interrupt.resolution as { decision?: string }).decision, "approve");
  assert.equal(ran.approved.receipt.actor, "token");
  assert.equal(ran.approved.run.id, ran.approvedRun.id);
  assert.equal(ran.approvedRun.status, "succeeded");
  // The statuses the page states: an approve answers 200; a reject without a reason is refused 422 invalid_decision.
  assert.equal(ran.approveStatus, 200);
  assert.equal(ran.refused.status, 422);
  assert.equal(ran.refused.error.code, "invalid_decision");
  assert.deepEqual((ran.refused.error.details as { field?: string }).field, "reason");
  assert.equal(ran.refused.stillPending, true);
  // The rejection the page describes: the run fails with the approval's message.
  assert.equal(ran.rejected.status, 200);
  assert.equal(ran.rejected.run.status, "failed");
  assert.match(JSON.stringify(ran.rejected.run), /Approval [^"]+ was rejected: Not today/);
});

/** The bodies of the approval page's ```bash fences. */
function bashFences(): string[] {
  let text: string;
  try { text = readFileSync(new URL("../../../../docs/public-docs/deploy/answer-an-approval.md", import.meta.url), "utf8"); } catch { return []; }
  return [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
}

test("the page shows the setup, approval and check commands exactly as they run", () => {
  const fences = bashFences();
  const check = "node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/approval.ts";
  assert.deepEqual([INIT_COMMAND, SERVE_COMMAND, START_COMMAND, LIST_COMMAND, APPROVE_COMMAND, check].filter((command) => !fences.some((fence) => fence.includes(command))), []);
});
