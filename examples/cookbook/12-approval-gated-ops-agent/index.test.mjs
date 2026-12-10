// Keyless test for cookbook 12. Run: node --test examples/cookbook/12-approval-gated-ops-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { approvalLog, changePolicyApprover, createModel, runOpsAgent } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const FROZEN = "Prod is frozen until the Thursday change window.";
const denyAll = (asked) => (request) => {
  asked.push(request);
  return { approved: false, reason: "Denied by the test.", reviewerId: "test" };
};
const byCall = (result, id) => result.toolResults.find((item) => item.id === id);

test("the policy approves the staging deploy, refuses prod, and prod never runs", async () => {
  const model = createModel();
  const asked = [];
  const { result, actions } = await runOpsAgent({ model, approveTool: changePolicyApprover(asked) });

  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), [
    "get_service_status",
    "restart_service",
    "deploy_release",
    "post_status_note"
  ]);

  // Only the two deploys reached the handler. Status (read-only), restart (medium, below the default
  // "high" threshold) and the unannotated note never did.
  assert.deepEqual(asked.map((request) => [request.toolName, request.callId]), [
    ["deploy_release", "call_staging"],
    ["deploy_release", "call_prod"]
  ]);
  const [staging, prod] = asked;
  assert.deepEqual(Object.keys(prod).sort(), ["annotations", "arguments", "callId", "id", "reason", "risk", "toolName"]);
  assert.match(prod.id, /^approval_/);
  assert.equal(prod.reason, "Deploys change what customers run.");
  assert.equal(prod.risk, "high");
  assert.deepEqual(prod.arguments, { service: "checkout", version: "2.3.1", environment: "prod" });
  assert.equal(staging.arguments.environment, "staging");

  // Every tool body ran except the refused prod deploy.
  assert.deepEqual(actions, [
    "get_service_status checkout",
    "restart_service checkout",
    "deploy_release checkout@2.3.1 -> staging",
    'post_status_note "checkout: restarted, 2.3.1 rolling out"'
  ]);

  // The refused call is a failed tool result that says why, with the decision in its metadata.
  const refused = byCall(result, "call_prod");
  assert.equal(refused.ok, false);
  assert.equal(refused.error, FROZEN);
  assert.deepEqual(refused.content, { approval: "rejected", reason: FROZEN });
  assert.deepEqual(refused.metadata.approval, { required: true, approved: false, reviewerId: "change-policy" });
  assert.deepEqual(byCall(result, "call_staging").content, {
    service: "checkout",
    version: "2.3.1",
    environment: "staging",
    deployed: true
  });

  // The model's second call was shown the refusal in place of a result, and the answer passes it on.
  const shown = model.requests[1].messages.find((message) => message.role === "tool" && message.toolCallId === "call_prod");
  assert.deepEqual(JSON.parse(shown.content), { approval: "rejected", reason: FROZEN });
  assert.equal(result.content, `Restarted checkout and shipped 2.3.1 to staging. The prod deploy was not approved: ${FROZEN}`);
});

test("the trace records each request and decision, with argument keys but not argument values", async () => {
  const { trace } = await runOpsAgent({ approveTool: changePolicyApprover() });
  const log = approvalLog(trace);
  assert.deepEqual(
    log.map(({ request, decision }) => [request.callId, decision.approved, decision.reviewerId, decision.reason]),
    [
      ["call_staging", true, "change-policy", "Allowed by the change policy."],
      ["call_prod", false, "change-policy", FROZEN]
    ]
  );
  const prodRequest = log[1].request;
  assert.deepEqual(prodRequest.argumentKeys, ["service", "version", "environment"]);
  assert.equal(prodRequest.risk, "high");
  assert.equal(JSON.stringify(prodRequest).includes('"prod"'), false);
});

test("with no approval handler, every gated call is denied and the rest still run", async () => {
  const { result, actions, trace } = await runOpsAgent();
  const message = "Tool approval is required, but no approval handler is configured.";
  for (const id of ["call_staging", "call_prod"]) {
    assert.equal(byCall(result, id).ok, false);
    assert.equal(byCall(result, id).error, message);
  }
  assert.deepEqual(actions, [
    "get_service_status checkout",
    "restart_service checkout",
    'post_status_note "checkout: restarted, 2.3.1 rolling out"'
  ]);
  assert.deepEqual(
    approvalLog(trace).map(({ request, decision }) => [request.callId, decision.approved, decision.reason]),
    [
      ["call_staging", false, message],
      ["call_prod", false, message]
    ]
  );
});

test("a deny-all handler is never asked about unannotated, read-only or below-threshold tools", async () => {
  const asked = [];
  const { actions } = await runOpsAgent({ approveTool: denyAll(asked) });
  assert.deepEqual(asked.map((request) => request.callId), ["call_staging", "call_prod"]);
  // post_status_note has no annotations at all, and it ran.
  assert.ok(actions.includes('post_status_note "checkout: restarted, 2.3.1 rolling out"'));
  assert.ok(actions.includes("restart_service checkout"));
});

test('approvalRiskThreshold: "medium" also gates the medium-risk restart', async () => {
  const asked = [];
  const { result, actions } = await runOpsAgent({ approveTool: denyAll(asked), approvalRiskThreshold: "medium" });
  assert.deepEqual(asked.map((request) => request.callId), ["call_restart", "call_staging", "call_prod"]);
  assert.equal(asked[0].reason, "Tool risk is medium; approval threshold is medium.");
  assert.equal(byCall(result, "call_restart").ok, false);
  assert.deepEqual(actions, ["get_service_status checkout", 'post_status_note "checkout: restarted, 2.3.1 rolling out"']);
});

test("an approval can carry edited arguments: the call runs with the approver's arguments", async () => {
  const { actions } = await runOpsAgent({
    approveTool: (request) =>
      request.toolName === "deploy_release"
        ? { approved: true, arguments: { ...request.arguments, environment: "staging" } }
        : { approved: true }
  });
  // The prod call ran with the approver's arguments, so both deploys went to staging.
  assert.ok(!actions.includes("deploy_release checkout@2.3.1 -> prod"));
  assert.equal(actions.filter((action) => action === "deploy_release checkout@2.3.1 -> staging").length, 2);
});

test("a handler that throws aborts the whole run; calls earlier in the turn have already run", async () => {
  const actions = [];
  await assert.rejects(
    runOpsAgent({
      actions,
      approveTool: () => {
        throw new Error("pager service unreachable");
      }
    }),
    /pager service unreachable/
  );
  // Tools run in call order. The first gated call threw, so neither deploy nor the later note ran.
  assert.deepEqual(actions, ["get_service_status checkout", "restart_service checkout"]);
});

test("node examples/cookbook/12-approval-gated-ops-agent/index.mjs prints the answer and both decisions", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Restarted checkout and shipped 2\.3\.1 to staging\. The prod deploy was not approved: Prod is frozen/m);
  assert.match(run.stdout, /^tool deploy_release ok=false -> Prod is frozen until the Thursday change window\.$/m);
  assert.match(run.stdout, /^approval deploy_release call_staging: approved by change-policy/m);
  assert.match(run.stdout, /^approval deploy_release call_prod: denied by change-policy/m);
  assert.match(run.stdout, /^ran: .*deploy_release checkout@2\.3\.1 -> staging;/m);
  assert.doesNotMatch(run.stdout, /-> prod/);
});
