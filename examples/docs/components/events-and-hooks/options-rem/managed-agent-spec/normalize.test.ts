// createManagedAgentSpec trims and de-duplicates, keeps what was declared, stamps the protocol and
// version, and refuses a bad field with a coded ManagedAgentError; defaultBuildAgentSpec uses the
// instructions, or the purpose when there are none, and the spec's id and name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createManagedAgentSpec } from "@omega/core/harness-os-managed-agents";
import { main } from "./normalize.ts";

test("the spec is normalised", async () => {
  const { spec } = await main();
  assert.equal(spec.protocol, "omega-managed-agent/v0");
  assert.equal(spec.version, 3);
  assert.equal(spec.instructions, "Answer in one sentence.");
  assert.deepEqual(spec.allowedTools, ["lookup_order"]);
  assert.deepEqual(spec.allowedSkills, ["refund-policy"]);
  assert.deepEqual([spec.tenancy, spec.orgId, spec.workspaceId, spec.ownerId], ["per-caller", "org-1", "ws-1", "user:dana"]);
  assert.equal(spec.schedule, "0 9 * * 1-5");
  assert.deepEqual(spec.channels, [{ id: "orders-email", kind: "email", address: "orders@example.com" }]);
  assert.deepEqual(spec.metadata, { team: "commerce" });
  assert.deepEqual(spec.sandboxPolicy, { kind: "local", envPassthrough: [] });
  assert.deepEqual(spec.approvalPolicy, { riskyActions: "require_approval", approvers: [] });
});

test("defaultBuildAgentSpec uses instructions, else purpose", async () => {
  const { agent, fromPurpose } = await main();
  assert.deepEqual(agent, {
    id: "support-agent",
    name: "Support agent",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: ["lookup_order"],
    toolConcurrency: 4
  });
  assert.equal(fromPurpose.instructions, "Answer order questions.");
});

test("a bad field is refused with a code", async () => {
  const { refused } = await main();
  assert.deepEqual(refused, {
    name: "invalid_spec",
    workspaceId: "invalid_spec",
    schedule: "invalid_schedule",
    channels: "invalid_spec",
    memoryScope: "invalid_memory_scope"
  });
});

test("absent tenancy stays absent; a blank instructions string is dropped; the version must be positive", () => {
  const base = {
    id: "a", name: "A", purpose: "P", accountId: "acct",
    memoryScope: { protocol: "omega-memory-scope-ref/v0" as const, id: "s", scope: "process" as const },
    sandboxPolicy: { kind: "local" as const },
    approvalPolicy: { riskyActions: "deny" as const }
  };
  const spec = createManagedAgentSpec({ ...base, instructions: "   " });
  assert.equal("tenancy" in spec, false);
  assert.equal("instructions" in spec, false);
  assert.equal(spec.version, 1);
  assert.throws(() => createManagedAgentSpec(base, 0), { code: "invalid_spec" });
  assert.throws(() => createManagedAgentSpec({ ...base, protocol: "other" as never }), { code: "invalid_spec" });
  assert.throws(() => createManagedAgentSpec({ ...base, instructions: "x".repeat(32 * 1024 + 1) }), { code: "invalid_spec" });
});
