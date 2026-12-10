// require_approval sends the call to the host's requestApproval (which reads the spec's approvers);
// deny refuses it without asking. createManagedAgentSpec keeps `unattended` only under require_approval.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import {
  createManagedAgentSpec,
  type ManagedApprovalPolicy,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./risky.ts";

const refund = (id: string, expect?: { toolResultIncludes: string[] }) => [
  replyExchange(MODELS.openai, { id: `${id}a`, toolCalls: [{ id: `call_${id}`, name: "refund_order", arguments: { orderId: "A-1042" } }] }),
  replyExchange(MODELS.openai, { id: `${id}b`, text: "Done." }, expect)
];

test("require_approval asks the host; deny refuses without asking", async () => {
  const roots: string[] = [];
  const newContext = async (
    approvalPolicy: ManagedApprovalPolicy,
    requestApproval: ManagedTaskExecutionContext["requestApproval"]
  ) => {
    const ctx = await managedTaskContext("Refund order A-1042.", { approvalPolicy }, { requestApproval });
    roots.push(ctx.workspace.rootDir);
    return ctx;
  };
  try {
    const { result } = await withReplay(
      {
        exchanges: [
          ...refund("1", { toolResultIncludes: ['"refunded":true'] }),
          ...refund("2", { toolResultIncludes: ["policy denies risky actions (approvalPolicy.riskyActions=deny)"] })
        ]
      },
      () => main(newContext)
    );
    assert.equal(result.ask, "refund_order passed");
    assert.equal(result.deny, "refund_order failed");
    assert.deepEqual(result.asked, ["refund_order for user:dana"], "only the require_approval task asked");
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test("unattended is kept only with require_approval; approvers are trimmed and de-duplicated", () => {
  const base = {
    id: "a", name: "A", purpose: "P", accountId: "acct",
    memoryScope: { protocol: "omega-memory-scope-ref/v0" as const, id: "s", scope: "process" as const },
    sandboxPolicy: { kind: "local" as const }
  };
  const asking = createManagedAgentSpec({
    ...base,
    approvalPolicy: { riskyActions: "require_approval", approvers: [" user:dana", "user:dana"], unattended: true }
  });
  assert.deepEqual(asking.approvalPolicy, { riskyActions: "require_approval", approvers: ["user:dana"], unattended: true });
  const denying = createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "deny", unattended: true } });
  assert.deepEqual(denying.approvalPolicy, { riskyActions: "deny", approvers: [] });
  assert.throws(() => createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "ask" as never } }), { code: "invalid_approval_policy" });
});
