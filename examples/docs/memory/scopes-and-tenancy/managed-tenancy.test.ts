// Pins every case of the law the page prints, and the full refusal an undeclared spec gives an
// anonymous submission.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveManagedTaskOwner } from "@omega/core";
import { main } from "./managed-tenancy.ts";

test("the managed tenancy law resolves or refuses each submission", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "single-account, no caller named: acct-operator (origin agent)",
    "single-account, other caller: refused: Single-account managed agent cannot serve another tenant",
    "per-caller, no caller named: refused: Per-caller managed agent requires the submission to name its caller account",
    "per-caller, caller named: acct-b (origin caller)",
    "two callers named: refused: Managed task names two different caller accounts",
    "undeclared, caller named: acct-b (origin caller)",
    "undeclared, no caller named: refused: Managed agent does not declare its tenancy, and this submission names no caller account",
    "undeclared, fallback on: acct-operator (origin agent-undeclared)"
  ]);
});

test("a refusal is a ManagedAgentError with code invalid_task_input", () => {
  assert.throws(() => resolveManagedTaskOwner({ specAccountId: "acct-operator", specTenancy: "per-caller" }), {
    name: "ManagedAgentError",
    code: "invalid_task_input"
  });
});

test("createManagedAgentSpec leaves an undeclared tenancy undeclared, and refuses an unknown one", async () => {
  const { createManagedAgentSpec } = await import("@omega/core");
  const base = {
    id: "desk",
    name: "Desk",
    purpose: "Answer tickets.",
    accountId: "acct-operator",
    allowedTools: [],
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "desk-scope", scope: "process", agentId: "desk" },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny", approvers: [] }
  };
  const spec = createManagedAgentSpec(base as never);
  assert.equal(spec.tenancy, undefined);
  assert.throws(() => createManagedAgentSpec({ ...base, tenancy: "shared" } as never), { code: "invalid_spec", message: "Unknown agent tenancy: shared." });
});
