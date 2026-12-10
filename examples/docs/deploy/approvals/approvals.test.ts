// The "Approvals" reference page (deploy/approvals.md): its curl and `omega approvals` commands, run as written against a
// served governed project, list, read and decide the run's workflow approval; a deny without a reason is refused 422
// APPROVAL_REASON_REQUIRED; a repeat of the same decision answers duplicate:true and a different one 409
// APPROVAL_ALREADY_DECIDED; a deny stops the run. Keyless: the `omega init` project runs on its echo model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  APPROVE_COMMAND, CLI_DENY_COMMAND, CLI_GET_COMMAND, CLI_LIST_COMMAND, DENY_COMMAND, GET_COMMAND, INIT_COMMAND, LIST_COMMAND,
  SERVE_COMMAND, START_COMMAND, main
} from "./approvals.ts";

type Json = Record<string, unknown>;
const refusalOf = (body: Json) => ((body.error as Json | undefined)?.details as { refusal?: Json } | undefined)?.refusal ?? {};

test("the page's commands list, read and decide a workflow approval", { timeout: 115_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const ran = await main();
  const approvals = ran.listed.approvals as Json[];
  assert.equal(approvals.length, 1, ran.serveLog);
  const [record] = approvals;
  // The record the page's fields table describes, for the init project's required approval step.
  assert.equal(record?.schema, "omega.approval/v1");
  assert.equal(record?.kind, "interrupt");
  assert.equal(record?.source, "studio");
  assert.equal(record?.status, "pending");
  assert.deepEqual(record?.allowed, ["approve", "deny"]);
  assert.equal(record?.onDeny, "stop_run");
  assert.equal(record?.title, "Approve Policy approval");
  assert.equal((record?.subject as Json).nodeId, ran.approvalNodeId);
  assert.deepEqual((record?.whoMayDecide as Json).roles, ["runs:update"]);
  assert.equal(typeof (record?.times as Json).requestedAt, "string");
  assert.equal(typeof ran.listed.pending, "number");
  // The get command answers the same record.
  assert.equal(ran.got.id, record?.id);
  assert.equal(ran.got.status, "pending");

  // A deny without a reason: 422 invalid_decision, refusal APPROVAL_REASON_REQUIRED, still pending.
  assert.equal(ran.denyWithoutReason.status, 422);
  assert.equal((ran.denyWithoutReason.body.error as Json).code, "invalid_decision");
  assert.equal(refusalOf(ran.denyWithoutReason.body).code, "APPROVAL_REASON_REQUIRED");
  assert.equal(typeof refusalOf(ran.denyWithoutReason.body).next, "string");
  assert.equal(ran.stillPending, true);
  // A body with no decision is 400 invalid_request; an unknown id is 404 approval_not_found.
  assert.equal(ran.badBody.status, 400);
  assert.equal((ran.badBody.body.error as Json).code, "invalid_request");
  assert.equal(ran.unknown.status, 404);
  assert.equal((ran.unknown.body.error as Json).code, "approval_not_found");

  // The approve command: the decided record, the deployment token shown as the operator key.
  const approval = ran.approved.approval as Json;
  assert.equal(approval.status, "resolved");
  const resolution = approval.resolution as Json;
  assert.equal(resolution.decision, "approve");
  assert.deepEqual({ kind: (resolution.actor as Json).kind, display: (resolution.actor as Json).display }, { kind: "operator", display: "operator key" });
  assert.equal(typeof (approval.times as Json).decidedAt, "string");
  assert.equal(ran.approvedRun.status, "succeeded");
  // The same decision again changes nothing; a different one is refused 409.
  assert.equal(ran.approvedAgain.duplicate, true);
  assert.equal(ran.approvedThenDenied.status, 409);
  assert.equal((ran.approvedThenDenied.body.error as Json).code, "approval_already_decided");
  assert.equal(refusalOf(ran.approvedThenDenied.body).code, "APPROVAL_ALREADY_DECIDED");

  // The curl deny: the reason is kept, and the required approval's deny stops the run.
  const denied = ran.denied.approval as Json;
  assert.equal((denied.resolution as Json).decision, "deny");
  assert.equal((denied.resolution as Json).reason, "Wrong customer");
  assert.equal(ran.deniedRun.status, "failed");
  assert.match(JSON.stringify(ran.deniedRun), /was rejected: Wrong customer/);

  // The omega approvals commands.
  assert.equal(ran.cliList.exit, 0, ran.cliList.stderr);
  assert.match(ran.cliList.stdout, /pending/);
  assert.equal(ran.cliGet.exit, 0, ran.cliGet.stderr);
  assert.match(ran.cliGet.stdout, /On deny +stop_run/);
  assert.match(ran.cliGet.stdout, /Who +roles runs:update/);
  assert.equal(ran.cliDeny.exit, 0, ran.cliDeny.stderr);
  assert.match(ran.cliDeny.stdout, /^Decided \S+: deny \(receipt [^)]+\)\nDenied by operator key: Wrong customer\n$/);
  assert.equal(ran.cliDeniedRun.status, "failed");

  // The stream names the third run's approval as approval.requested.
  assert.match(ran.streamed, /^HTTP 200 text\/event-stream/);
  assert.match(ran.streamed, /approval\.requested/);
});

/** The bodies of the approvals page's ```bash fences. */
function bashFences(): string[] {
  let text: string;
  try { text = readFileSync(new URL("../../../../docs/public-docs/deploy/approvals.md", import.meta.url), "utf8"); } catch { return []; }
  return [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
}

test("the page shows the setup, approvals and CLI commands exactly as they run", () => {
  const fences = bashFences();
  const check = "node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/approvals/approvals.ts";
  const commands = [INIT_COMMAND, SERVE_COMMAND, START_COMMAND, LIST_COMMAND, GET_COMMAND, APPROVE_COMMAND, DENY_COMMAND,
    CLI_LIST_COMMAND, CLI_GET_COMMAND, CLI_DENY_COMMAND, check];
  assert.deepEqual(commands.filter((command) => !fences.some((fence) => fence.includes(command))), []);
});
