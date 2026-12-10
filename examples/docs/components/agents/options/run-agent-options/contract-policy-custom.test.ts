// `contractPolicy` with a custom policy: a field refuses the agent with its exact message, a waiver
// accepts one finding, and the runtime's approval threshold decides whether a gated tool is asked.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseAgentContractPolicy } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./contract-policy-custom.ts";

const workspace = () => mkdtempSync(join(tmpdir(), "omega-docs-contract-"));
const refund = callTools([{ id: "call_01", name: "refund_order", arguments: { orderId: "A-1042" } }], "01");

test("requireApprovalAtOrAbove refuses a medium-risk tool with no approval policy, before any model call", async (t) => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { requests } = await withReplay({ exchanges: [] }, async () => {
    await assert.rejects(main(dir), {
      message:
        "Agent contract policy 'support-release' failed:\n" +
        "policy.approval_missing $.tools: Tool 'refund_order' has medium risk and must require approval at or above medium."
    });
  });
  assert.equal(requests.length, 0, "no request reached the vendor");
});

test("a gated tool passes; the waiver accepts the denied data class and stays on the verdict", async (t) => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: [refund, answer("I could not refund A-1042 without approval.", "02")] }, () =>
    main(dir, true)
  );
  const verdict = result.verdict as { status: string; issues: Record<string, unknown>[]; effectiveIssues: unknown[] };
  assert.equal(verdict.status, "passed");
  assert.deepEqual(verdict.issues, [
    {
      severity: "error",
      code: "policy.data_class_denied",
      path: "$.permissions.dataClasses",
      message: "Denied data classes are present: payment_card.",
      waived: true,
      waiverReason: "Card numbers are masked before the tool sees them.",
      waiverApprovedBy: "security-review"
    }
  ]);
  assert.deepEqual(verdict.effectiveIssues, [], "a waived issue does not count");
  const call = result.result.toolResults[0]!;
  assert.equal(call.ok, false, "approvalRiskThreshold medium asks for approval, and no handler is set");
  assert.equal(call.error, "Tool approval is required, but no approval handler is configured.");
});

test("with the default threshold, an on-risk medium tool passes the policy but runs without being asked", async (t) => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: [refund, answer("Order A-1042 is refunded.", "02")] }, () =>
    main(dir, true, "high")
  );
  const call = result.result.toolResults[0]!;
  assert.equal(call.ok, true, "the runtime asks an on-risk tool only at or above approvalRiskThreshold");
  assert.deepEqual(call.content, { orderId: "A-1042", refunded: true });
});

test("parseAgentContractPolicy refuses unknown fields, bad values and unscoped waivers", () => {
  assert.throws(() => parseAgentContractPolicy({ requireApproval: true }), {
    message: "Unknown contract policy field 'requireApproval'."
  });
  assert.throws(() => parseAgentContractPolicy({ maxRisk: "extreme" }), {
    message: "Contract policy field 'maxRisk' must be one of: none, low, medium, high, critical."
  });
  assert.throws(() => parseAgentContractPolicy({ waivers: [{ reason: "Accepted." }] }), {
    message: "Contract policy waiver at index 0 must include code or path so the waiver cannot silence unrelated findings."
  });
  assert.equal(parseAgentContractPolicy("strict").id, "enterprise", "a name resolves to a built-in policy");
});
