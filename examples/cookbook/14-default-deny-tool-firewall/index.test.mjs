// Keyless test for cookbook 14. Run: node --test examples/cookbook/14-default-deny-tool-firewall/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryTraceSink, composePreActionAuthorizers, runAgent } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { createFirewall, createModel, createSupportTools, firewallLog, runSupportAgent, supportPolicy } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const DENIED_CLOSE = "default-deny: 'close_account' is not trusted and no allow lease granted it";
const DENIED_400 = "Refunds over $50 need a person: $400 requested.";
const DENIED_BUDGET = "Refund budget: $45 more would pass $60 for this run ($20 used).";
const byCall = (result, id) => result.toolResults.find((item) => item.id === id);
const oneCall = (name, args) =>
  scriptedModel({ id: "scripted-one-call", turns: [{ content: "", toolCalls: [{ id: "call_1", name, arguments: args }] }, "done"] });
const calls = (list) =>
  scriptedModel({
    id: "scripted-calls",
    turns: [{ content: "", toolCalls: list.map(([id, name, args]) => ({ id, name, arguments: args })) }, "done"]
  });

test("the firewall lets the lookup and one small refund through and blocks the rest before they run", async () => {
  const model = createModel();
  const { result, actions } = await runSupportAgent({ model });

  assert.equal(model.calls, 2);
  assert.deepEqual(actions, ["lookup_order A-1001", "issue_refund A-1001 $20"]);

  for (const [id, reason] of [
    ["call_refund_45", DENIED_BUDGET],
    ["call_refund_400", DENIED_400],
    ["call_close", DENIED_CLOSE]
  ]) {
    const blocked = byCall(result, id);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, reason);
    assert.deepEqual(blocked.content, { error: "pre-action authorization denied", reason });
    assert.deepEqual(blocked.metadata, { preActionDenied: true });
  }
  assert.deepEqual(byCall(result, "call_refund_20").content, { orderId: "A-1001", refundedUsd: 20 });

  // The model's second call was shown each block in place of a result.
  const shown = model.requests[1].messages.find((message) => message.role === "tool" && message.toolCallId === "call_close");
  assert.deepEqual(JSON.parse(shown.content), { error: "pre-action authorization denied", reason: DENIED_CLOSE });
  assert.equal(result.content, "Refunded A-1001 ($20). 3 other actions were blocked by policy and need a person.");
});

test("every call is traced with its decision; a composed allow keeps the reasons and the first lease id", async () => {
  const { trace } = await runSupportAgent();
  assert.deepEqual(
    firewallLog(trace).map((decision) => [decision.callId, decision.allowed, decision.reason ?? null, decision.leaseId ?? null]),
    [
      ["call_lookup", true, "trusted tool", "lease:lookup_order:call_lookup"],
      // The budget also allowed this call, with its own lease "refund-budget:call_refund_20" and no reason.
      // The composition records the first lease id any authorizer returned, so the policy's lease wins.
      ["call_refund_20", true, "granted by allow lease", "lease:issue_refund:call_refund_20"],
      ["call_refund_45", false, DENIED_BUDGET, null],
      ["call_refund_400", false, DENIED_400, null],
      ["call_close", false, DENIED_CLOSE, null]
    ]
  );
});

test("a composed allow joins every allowing authorizer's reason with '; '", async () => {
  const withReason = (reason) => ({ authorize: () => ({ allowed: true, reason }) });
  const firewall = composePreActionAuthorizers(supportPolicy(), withReason("inside business hours"), { authorize: () => ({ allowed: true }) });
  const { trace } = await runSupportAgent({ firewall });
  const [lookup] = firewallLog(trace);
  assert.deepEqual([lookup.reason, lookup.leaseId], ["trusted tool; inside business hours", "lease:lookup_order:call_lookup"]);
});

test("the default-deny policy on its own stamps a lease id and a reason on each allow", async () => {
  const { trace } = await runSupportAgent({ firewall: supportPolicy() });
  const [lookup, refund20, refund45] = firewallLog(trace);
  assert.deepEqual([lookup.allowed, lookup.reason, lookup.leaseId], [true, "trusted tool", "lease:lookup_order:call_lookup"]);
  assert.deepEqual([refund20.allowed, refund20.reason, refund20.leaseId], [true, "granted by allow lease", "lease:issue_refund:call_refund_20"]);
  // Without the budget, the $45 refund is within the per-refund limit and goes through.
  assert.equal(refund45.allowed, true);
});

test("the first deny wins: the budget is never asked about calls the policy already refused", async () => {
  const seen = [];
  await runSupportAgent({ firewall: createFirewall({ seen }) });
  assert.deepEqual(seen, ["call_lookup", "call_refund_20", "call_refund_45"]);
});

test("the firewall runs after the approval gate: an approved call can still be blocked", async () => {
  const actions = [];
  const asked = [];
  const trace = new InMemoryTraceSink();
  const tools = createSupportTools(actions).map((item) =>
    item.name === "close_account" ? { ...item, annotations: { destructive: true, approval: { mode: "always" } } } : item
  );
  const model = oneCall("close_account", { customerId: "C-77" });
  const result = await runAgent({ id: "support-agent", name: "Support agent", instructions: "x", model: model.id, tools }, "Close C-77.", {
    providers: [model],
    trace,
    preActionAuthorizer: createFirewall(),
    approveTool: (request) => {
      asked.push(request.toolName);
      return { approved: true, reviewerId: "supervisor" };
    }
  });
  assert.deepEqual(asked, ["close_account"]);
  assert.deepEqual(actions, []);
  assert.equal(result.toolResults[0].error, DENIED_CLOSE);
  assert.deepEqual(
    trace.events.map((event) => event.kind).filter((kind) => kind.startsWith("tool.approval") || kind === "tool.preaction.authorized"),
    ["tool.approval.requested", "tool.approval.resolved", "tool.preaction.authorized"]
  );
});

test("arguments that fail the tool's schema are refused before the firewall is asked", async () => {
  const seen = [];
  // A bad call and a good one in the same turn: the firewall is asked about the good one only, which
  // also proves it is wired into this run.
  const { result, trace } = await runSupportAgent({
    model: calls([
      ["call_bad", "issue_refund", { orderId: "A-1001", amountUsd: "20" }],
      ["call_ok", "issue_refund", { orderId: "A-1001", amountUsd: 20 }]
    ]),
    firewall: createFirewall({ seen })
  });
  assert.match(byCall(result, "call_bad").error, /^Invalid input for issue_refund: input\.amountUsd must be a number/);
  assert.equal(byCall(result, "call_ok").ok, true);
  assert.deepEqual(seen, ["call_ok"]);
  assert.deepEqual(firewallLog(trace).map((decision) => decision.callId), ["call_ok"]);
});

test("a tool the agent does not have is refused before the firewall is asked", async () => {
  const seen = [];
  const { result, trace } = await runSupportAgent({
    model: calls([
      ["call_wire", "wire_money", { toAccount: "X" }],
      ["call_lookup", "lookup_order", { orderId: "A-1001" }]
    ]),
    firewall: createFirewall({ seen })
  });
  assert.equal(byCall(result, "call_wire").ok, false);
  assert.deepEqual(byCall(result, "call_wire").content, {
    error: "runtime tool allowlist denied",
    reason: "tool 'wire_money' is not permitted for agent 'support-agent' (not in its runtime tool allowlist)."
  });
  assert.deepEqual(seen, ["call_lookup"]);
  assert.deepEqual(firewallLog(trace).map((decision) => decision.callId), ["call_lookup"]);
});

test("an authorizer that throws aborts the whole run", async () => {
  const actions = [];
  await assert.rejects(
    runSupportAgent({
      actions,
      firewall: {
        authorize() {
          throw new Error("policy service unreachable");
        }
      }
    }),
    /policy service unreachable/
  );
  assert.deepEqual(actions, []);
});

test("composePreActionAuthorizers() with no authorizers allows everything", async () => {
  const { actions } = await runSupportAgent({ firewall: composePreActionAuthorizers() });
  assert.ok(actions.includes("close_account C-77"));
  assert.ok(actions.includes("issue_refund A-1003 $400"));
});

test("node examples/cookbook/14-default-deny-tool-firewall/index.mjs prints each decision", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Refunded A-1001 \(\$20\)\. 3 other actions were blocked by policy and need a person\.$/m);
  assert.match(run.stdout, /^firewall issue_refund call_refund_20: allowed$/m);
  assert.match(run.stdout, /^firewall close_account call_close: denied \(default-deny: 'close_account' is not trusted/m);
  assert.match(run.stdout, /^ran: lookup_order A-1001; issue_refund A-1001 \$20$/m);
});
