// ManagedAgentSpecInput: the seven required fields and their error codes, what the factory fills in
// or normalises, and the optional fields that stay absent when omitted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createManagedAgentSpec, type ManagedAgentError } from "@omega/core/harness-os-managed-agents";
import { main } from "./input.ts";

test("required fields refuse with their own codes; lists default to []; unattended is dropped under deny", (t) => {
  t.mock.method(console, "log", () => {});
  const { spec, lines } = main();
  assert.deepEqual(lines, [
    'protocol omega-managed-agent/v0, version 1, id "support-agent"',
    "allowedTools []",
    "allowedSkills []",
    "channels [], tenancy (absent)",
    'sandboxPolicy {"kind":"container","envPassthrough":["LANG"]}',
    'approvalPolicy {"riskyActions":"deny","approvers":["ops"]}',
    "without id: invalid_spec",
    "without name: invalid_spec",
    "without purpose: invalid_spec",
    "without accountId: invalid_spec",
    "without memoryScope: invalid_memory_scope",
    "without sandboxPolicy: invalid_sandbox_policy",
    "without approvalPolicy: invalid_approval_policy",
    "protocol v1: invalid_spec",
    "budget maxWallMs 0: invalid_budget"
  ]);
  assert.deepEqual(spec.budget, { perTask: { maxCostUsd: 0.5, maxWallMs: 60_000 } });
  for (const absent of ["ownerId", "orgId", "workspaceId", "instructions", "schedule", "metadata", "tenancy"]) {
    assert.equal(absent in spec, false, `${absent} stays absent when omitted`);
  }
});

test("unattended survives only with require_approval; the second argument is the version", () => {
  const base = {
    id: "a",
    name: "A",
    purpose: "p",
    accountId: "acc",
    memoryScope: { protocol: "omega-memory-scope-ref/v0" as const, id: "s", scope: "process" as const },
    sandboxPolicy: { kind: "local" as const }
  };
  const consent = createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "require_approval", unattended: true } }, 4);
  assert.equal(consent.approvalPolicy.unattended, true);
  assert.equal(consent.version, 4);
  assert.throws(
    () => createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "require_approval" } }, 0),
    (error: ManagedAgentError) => error.code === "invalid_spec"
  );
  const withSchedule = createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "deny" }, schedule: " @daily ", ownerId: " " });
  assert.equal(withSchedule.schedule, "@daily");
  assert.equal("ownerId" in withSchedule, false, "a blank ownerId is dropped, not refused");
  assert.throws(
    () => createManagedAgentSpec({ ...base, approvalPolicy: { riskyActions: "deny" }, orgId: " " }),
    (error: ManagedAgentError) => error.code === "invalid_spec",
    "a blank orgId is refused"
  );
});
