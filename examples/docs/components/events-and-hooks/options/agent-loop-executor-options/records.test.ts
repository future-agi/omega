// syscall: every declared capability is checked against grantsFor and recorded, allow and deny;
// without grantsFor the agent holds what its tools declare; recordUnprivileged records the rest.
// nestedFindings receives each member's answer; a durable sink that fails fails the task.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel, InMemoryOmegaAuditLogStore, tool } from "@omega/core";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { RECORDED, main } from "./records-no-key.ts";
import "./records.ts";

test("refund is denied and recorded, lookup allowed and recorded, the member's answer kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.equal(result.findings[0]!.sessionId, "task-1:nested:shipping-1");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "audit: allow read for lookup_order",
    "audit: deny write for refund_order",
    "step lookup_order: passed",
    "step refund_order: failed",
    "step ask_shipping: passed",
    'finding: support-agent:nested:shipping completed, "A storm closed the depot."'
  ]);
});

const permission = (id: string, grant: "read" | "write") => ({
  id, label: id, surface: "document" as const, grants: [grant], scope: "account" as const,
  reason: "orders", risk: "low" as const, duration: "per-call" as const
});
const tools = () => [
  tool({ name: "lookup_order", description: "l", inputSchema: {}, annotations: { approval: { mode: "never" }, permissions: [permission("r", "read")] }, execute: () => ({}) }),
  tool({ name: "refund_order", description: "r", inputSchema: {}, annotations: { approval: { mode: "never" }, permissions: [permission("w", "write")] }, execute: () => ({}) }),
  tool({ name: "ask_shipping", description: "a", inputSchema: {}, annotations: { readOnly: true, approval: { mode: "never" } }, execute: () => ({ answer: "A storm closed the depot." }) })
];

async function audited(syscall: Partial<NonNullable<AgentLoopExecutorOptions["syscall"]>>) {
  const ctx = await managedTaskContext("Refund order A-1042, it is late.");
  const auditLog = new InMemoryOmegaAuditLogStore();
  try {
    const executor = () => createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => tools(),
      syscall: { auditLog, policy: { roles: [], defaultDecision: "deny" }, ...syscall }
    });
    const exchanges = [RECORDED[0]!, replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "call_3", name: "ask_shipping", arguments: {} }] }), RECORDED[3]!];
    const { result } = await withReplay({ exchanges }, () => executor().executeTask(ctx));
    const entries = (await auditLog.list()).map((entry) => `${entry.authorization.decision} ${entry.authorization.action} ${entry.authorization.resourceId}`);
    return { result, entries: entries.sort() };
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

test("without grantsFor the agent holds every capability its tools declare", async () => {
  const { entries } = await audited({});
  assert.deepEqual(entries, ["allow read lookup_order", "allow write refund_order"]);
});

test("recordUnprivileged records the call that declares nothing", async () => {
  const { entries } = await audited({ recordUnprivileged: true });
  assert.deepEqual(entries, ["allow invoke ask_shipping", "allow read lookup_order", "allow write refund_order"]);
});

test("a durable finding sink that fails fails the task", async (t) => {
  t.mock.method(console, "log", () => {});
  const ctx = await managedTaskContext("Refund order A-1042, it is late.");
  try {
    const executor = () => createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: (_provider, _spec, _context, nested) => [
        tool({
          name: "ask_shipping", description: "a", inputSchema: {}, annotations: { readOnly: true, approval: { mode: "never" } },
          execute: async () => ({ answer: String((await nested.run({ agentId: "shipping", name: "Shipping", instructions: "", input: "Why?", toolNames: [], sessionId: "shipping-1" })).content) })
        })
      ],
      nestedFindings: () => ({ durable: true, record: () => { throw new Error("disk full"); } })
    });
    const exchanges = [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "ask_shipping", arguments: {} }] }),
      replyExchange(MODELS.openai, { id: "02", text: "A storm closed the depot." }, { tools: [] }),
      replyExchange(MODELS.openai, { id: "03", text: "I could not reach shipping." })
    ];
    const { result } = await withReplay({ exchanges }, () => executor().executeTask(ctx));
    assert.equal(result.kind, "failed");
    assert.equal(result.result.failureCode, "nested_finding_persistence_failed");
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
});
