// HandoffRoutePolicy: the workflow runner shapes the route's context lease and delegated task from the
// policy, waits for an approval when it sets requireApproval, and limits the target's run by the budget and
// the lease; app.run does the same, without recording a lease.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel, defineTeam, InMemoryTraceSink } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { edgeOf, main } from "./route-policy.ts";

const handOff = (id: string) =>
  callTools([{ id: `call_${id}`, name: "omega_handoff", arguments: { agent: "security", reason: "account takeover" } }], id);

type Json = Record<string, unknown>;

test("the policy lands on the spec, shapes the workflow's lease and task, and app.run still routes within its limits", async () => {
  const exchanges = [
    answer("Account takeover reported for user 42.", "01"),
    answer("Security here: I locked the account.", "02"),
    handOff("03"),
    answer("Security here: I locked the account.", "04")
  ];
  const { result, requests } = await withReplay({ exchanges }, () => main());

  const policy = result.spec.handoffPolicies?.[0];
  assert.deepEqual(policy?.budget, { maxModelCalls: 4, maxToolCalls: 2 }, "agent() copies the policy to the spec");
  assert.equal(result.workflow.status, "succeeded");
  assert.equal(requests[1]!.view.system, "Handle account security.", "the security node ran in the workflow");

  const lease = result.lease as Json;
  assert.equal(lease.scope, "ticket:T-42", "contextLease.scope names the lease");
  assert.deepEqual(lease.permissions, ["read"], "contextLease.permissions replaces the default read and cite");
  assert.equal((lease.refs as unknown[]).length, 1, "maxRefs 1 keeps only the trace reference");
  const leaseMs = Date.parse(String(lease.expiresAt)) - Date.parse(String(lease.createdAt));
  // expiresAt is taken from the clock when the handoff starts, a moment before the lease record's
  // createdAt, so the gap is ttlMs minus the milliseconds between the two reads.
  assert.ok(leaseMs <= 60_000 && leaseMs > 59_000, `ttlMs becomes the lease's expiresAt (got ${leaseMs} ms)`);
  const leaseMeta = lease.metadata as Json;
  assert.equal(leaseMeta.retainable, false, "retainable is recorded in the lease metadata");
  const recorded = leaseMeta.handoffPolicy as Json;
  assert.equal(recorded.purpose, "Account takeovers go to the security desk.");
  assert.equal(recorded.trustLevel, "trusted");
  assert.equal(recorded.trustDomain, "support");
  assert.equal(recorded.escalationAgentId, "on-call");
  assert.deepEqual(recorded.metadata, { queue: "sec-1" });

  const task = result.task as Json;
  assert.deepEqual(task.budget, { maxModelCalls: 4, maxToolCalls: 2 }, "budget is copied onto the task");
  assert.deepEqual(task.expectedEvidence, ["incident_id"], "expectedEvidence replaces the default evidence list");
  assert.equal(task.approvalRequirements, undefined, "no approval requirement without requireApproval");
  assert.deepEqual((task.to as Json).agentId, "security");

  assert.equal(result.viaRun.agentId, "security", "app.run routes the handoff: a trusted route needs no approval, and the security agent stays within the budget and lease");
  assert.deepEqual(result.viaRun.metadata?.handoffChain, ["triage", "security"]);
  assert.equal(requests.length, 4);
});

test("with requireApproval, the workflow parks the target step for an approval; app.run refuses the route", async () => {
  const exchanges = [answer("Account takeover reported for user 42.", "01"), handOff("03")];
  const { result, requests } = await withReplay({ exchanges }, () => main(true));

  assert.equal(result.workflow.status, "waiting", "the workflow waits instead of running the security node");
  const parked = result.workflow.steps.find((step) => step.nodeId === "agent_2_security");
  assert.equal(parked?.status, "waiting");
  assert.equal(parked?.waiting?.kind, "approval");
  assert.equal(parked?.waiting?.approvalId, "handoff:agent-1-agent-2", "approve it under handoff:<edge id>");
  assert.deepEqual((result.task as Json).approvalRequirements, ["handoff_route_approval"]);

  assert.equal(result.viaRun.agentId, "triage");
  assert.deepEqual(result.viaRun.metadata?.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }."
  });
  assert.equal(requests.length, 2, "neither path ran the security agent");
});

test("without a policy the lease is scoped to the workflow, lends read and cite, and has no expiry", async () => {
  const model = "openai:gpt-4o-mini";
  const triage = agent({ id: "triage", name: "Triage", instructions: "Summarise the request.", model });
  const security = agent({ id: "security", name: "Security", instructions: "Handle account security.", model });
  const trace = new InMemoryTraceSink();
  const exchanges = [answer("Takeover reported.", "01"), answer("Account locked.", "02")];
  const { result } = await withReplay({ exchanges }, () => {
    const app = createOmega({ providers: [createProviderFromModel(model)], trace, agents: [triage, security] });
    return app.runWorkflow(defineTeam({ name: "Takeover desk", agents: [triage, security], handoff: "previous" }), "Help.");
  });
  assert.equal(result.status, "succeeded");

  const onRoute = (kind: string) =>
    trace.events.find((event) => event.kind === kind && edgeOf(event) === "agent-1-agent-2");
  const lease = onRoute("agent.context_lease.created")?.data.contextLease as Json;
  assert.equal(lease.scope, "workflow:takeover-desk");
  assert.deepEqual(lease.permissions, ["read", "cite"]);
  assert.equal(lease.expiresAt, undefined);
  const task = onRoute("agent.task.delegated")?.data.task as Json;
  assert.deepEqual(task.expectedEvidence, ["runtimeRunId", "runtimeTraceId", "workflow.step.finished"]);
  assert.equal(task.budget, undefined);
});
