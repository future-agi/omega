// The Challenges of "Build a support desk": each solution runs keyless against recorded OpenAI
// replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { refundsPaid } from "../02-gate-refunds.ts";
import { billingRefund } from "../replies.ts";
import { main as askAManager } from "./01-ask-a-manager.ts";
import { main as addShipping } from "./02-add-shipping.ts";

const quiet = (t: { mock: { method: (o: Console, m: "log", f: () => void) => unknown } }) => t.mock.method(console, "log", () => {});

beforeEach(() => {
  refundsPaid.length = 0;
});

test("challenge 1: a refund the policy refuses goes to a manager, and runs on a yes", async (t) => {
  quiet(t);
  const asked: ToolApprovalRequest[] = [];
  const yes = async (request: ToolApprovalRequest) => (asked.push(request), true);
  const answer = "Your manager approved it: I refunded 120.00 on order A-1043.";
  const exchanges = billingRefund(1, "A-1043", 120, answer).map((exchange, index) =>
    index < 2 ? exchange : replyExchange(MODELS.openai, { id: "c1", text: answer }, { toolResultIncludes: ['"refunded":120'] })
  );
  await withReplay({ exchanges }, () => askAManager(undefined, yes));
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.arguments, { orderId: "A-1043", amount: 120 });
  assert.deepEqual(refundsPaid, ["A-1043 120"]);

  refundsPaid.length = 0;
  const no = async () => false;
  const refused = billingRefund(4, "A-1043", 120, "A manager refused it.").map((exchange, index) =>
    index < 2 ? exchange : replyExchange(MODELS.openai, { id: "c2", text: "A manager refused it." }, { toolResultIncludes: ["A manager refused the refund."] })
  );
  await withReplay({ exchanges: refused }, () => askAManager(undefined, no));
  assert.deepEqual(refundsPaid, []);
});

test("challenge 1: a duplicate charge never reaches the manager", async (t) => {
  quiet(t);
  const { refundPolicyWithManager } = await import("./01-ask-a-manager.ts");
  let asked = 0;
  const policy = refundPolicyWithManager(async () => (asked++, false));
  const decision = await policy({ toolName: "issue_refund", arguments: { orderId: "A-1042", amount: 42 } } as unknown as ToolApprovalRequest, {} as never);
  assert.equal(decision.approved, true);
  assert.equal(asked, 0);
});

test("challenge 2: triage can hand off to shipping, which tracks the order", async (t) => {
  const log = quiet(t) as { mock: { calls: { arguments: unknown[] }[] } };
  const exchanges = [
    replyExchange(MODELS.openai, { id: "s1", toolCalls: [{ id: "h", name: "omega_handoff", arguments: { agent: "shipping", reason: "Delivery question." } }] }, { tools: ["ask_agent", "ask_agent_result", "omega_handoff"] }),
    replyExchange(MODELS.openai, { id: "s2", toolCalls: [{ id: "t", name: "track_order", arguments: { orderId: "A-1043" } }] }, { tools: ["track_order", "ask_agent", "ask_agent_result"] }),
    replyExchange(MODELS.openai, { id: "s3", text: "Order A-1043 was delivered." }, { toolResultIncludes: ['"status":"delivered"'] })
  ];
  const { requests } = await withReplay({ exchanges }, () => addShipping());
  const offered = requests[0]!.body.tools as { name: string; parameters: { properties: { agent: { enum: string[] } } } }[];
  assert.deepEqual(offered.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent.enum, ["billing", "shipping", "security"]);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), ["route: triage -> shipping", "shipping: Order A-1043 was delivered."]);
});
