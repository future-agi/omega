/**
 * D1 (Tier 0) REGRESSION TESTS — the managed task tenancy law.
 *
 * Reproduced before fixing, on a shared default agent registered with
 * `accountId: "workspace-control-account"`:
 *
 *   ARM 1, no caller tenant named (scheduled / society-worker / code-worktree / direct API):
 *     write scope = "tenant-25-workspace-control-account-scope-workspace-default-memory"
 *     tenant B recalled tenant A's secret verbatim  -> LEAK
 *   ARM 2, caller tenant named:
 *     write scope = "tenant-6-acct-C-workspace-4-ws-c-..."   -> isolated
 *
 * The pre-fix resolution was `workspaceAccountId metadata ?? spec.accountId`, and `spec.accountId` is the
 * AGENT'S OWNING ACCOUNT, not the caller's tenant — so every untenanted submission resolved to one shared
 * bucket. These tests pin the law that replaced it.
 */

import { describe, expect, it } from "vitest";
import { ManagedAgentError } from "./errors.js";
import { createManagedAgentSpec } from "./spec.js";
import {
  DEFAULT_MANAGED_AGENT_TENANCY,
  INFERRED_MANAGED_TASK_OWNER_ORIGINS,
  namedCallerTenant,
  resolveManagedTaskOwner
} from "./task-tenancy.js";

describe("D1: a per-caller agent never falls back to its control account", () => {
  it("REFUSES a submission that names no caller tenant", () => {
    expect(() =>
      resolveManagedTaskOwner({
        specAccountId: "workspace-control-account",
        specTenancy: "per-caller",
        agentId: "shared-default-agent"
      })
    ).toThrow(ManagedAgentError);
    try {
      resolveManagedTaskOwner({ specAccountId: "workspace-control-account", specTenancy: "per-caller" });
      throw new Error("unreachable");
    } catch (error) {
      expect((error as ManagedAgentError).code).toBe("invalid_task_input");
      expect((error as Error).message).toMatch(/refusing to fall back to the agent's control account/);
    }
  });

  it("uses the CALLER's account, not the agent's, when one is named", () => {
    expect(
      resolveManagedTaskOwner({
        specAccountId: "workspace-control-account",
        specTenancy: "per-caller",
        submittedOwnerAccountId: "acct-A"
      })
    ).toEqual({ ownerAccountId: "acct-A", origin: "caller" });
  });

  it("accepts the legacy trusted metadata stamp as a caller tenant", () => {
    expect(
      resolveManagedTaskOwner({
        specAccountId: "workspace-control-account",
        specTenancy: "per-caller",
        metadata: { workspaceAccountId: "acct-B" }
      })
    ).toEqual({ ownerAccountId: "acct-B", origin: "caller" });
  });

  it("gives two different callers two different buckets", () => {
    const a = resolveManagedTaskOwner({
      specAccountId: "workspace-control-account",
      specTenancy: "per-caller",
      submittedOwnerAccountId: "acct-A"
    });
    const b = resolveManagedTaskOwner({
      specAccountId: "workspace-control-account",
      specTenancy: "per-caller",
      submittedOwnerAccountId: "acct-B"
    });
    expect(a.ownerAccountId).not.toBe(b.ownerAccountId);
  });
});

describe("D1: a single-account agent is pinned to exactly one tenant", () => {
  it("BLOCKER A: spec creation NEVER invents a tenancy declaration", () => {
    // The first repair kept `createManagedAgentSpec` stamping `single-account` on a spec that said
    // nothing, and moved the guess into the law's default. That is the SAME silent promise one layer up:
    // `single-account` asserts "this agent's accountId IS its tenant", and the submit law honours it by
    // pooling every anonymous caller there. Driven with the stamp in place, on the product's own shared
    // default agent:
    //   E1_undeclared_write_owner=workspace-control-account origin=agent
    //   E1_undeclared_reader_saw_other_tenant_secret=true      <-- the original leak, verbatim
    // So the stamp is gone. An author who says nothing gets a spec that says nothing.
    const silent = createManagedAgentSpec({
      id: "silent-agent",
      name: "Silent",
      purpose: "Author never considered tenancy.",
      accountId: "acct-owner",
      allowedTools: [],
      memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "silent-scope", scope: "process", agentId: "silent-agent" },
      sandboxPolicy: { kind: "local" },
      approvalPolicy: { riskyActions: "deny", approvers: [] }
    });
    expect(silent.tenancy).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(silent, "tenancy")).toBe(false);

    // An author who DOES say gets exactly what they said, and the constant still names the safe wording.
    expect(DEFAULT_MANAGED_AGENT_TENANCY).toBe("single-account");
    const declared = createManagedAgentSpec({
      id: "declared-agent",
      name: "Declared",
      purpose: "Author asserted one tenant.",
      accountId: "acct-owner",
      tenancy: DEFAULT_MANAGED_AGENT_TENANCY,
      allowedTools: [],
      memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "declared-scope", scope: "process", agentId: "declared-agent" },
      sandboxPolicy: { kind: "local" },
      approvalPolicy: { riskyActions: "deny", approvers: [] }
    });
    expect(declared.tenancy).toBe("single-account");

    // And an EXPLICIT single-account declaration is what buys the agent's own bucket for an anonymous
    // submission. This assertion previously read `resolveManagedTaskOwner({ specAccountId: "acct-owner" })`
    // with no `specTenancy` at all; see the BLOCKER A block below for why guessing there was the leak.
    expect(resolveManagedTaskOwner({ specAccountId: "acct-owner", specTenancy: "single-account" })).toEqual({
      ownerAccountId: "acct-owner",
      origin: "agent"
    });
  });

  it("REFUSES a submission naming another tenant, via the first-class field", () => {
    expect(() =>
      resolveManagedTaskOwner({
        specAccountId: "acct-owner",
        specTenancy: "single-account",
        submittedOwnerAccountId: "acct-intruder"
      })
    ).toThrow(/cannot serve another tenant/);
  });

  it("REFUSES a submission naming another tenant, via the legacy metadata stamp", () => {
    expect(() =>
      resolveManagedTaskOwner({
        specAccountId: "acct-owner",
        specTenancy: "single-account",
        metadata: { workspaceAccountId: "acct-intruder" }
      })
    ).toThrow(/cannot serve another tenant/);
  });

  it("accepts a submission naming its OWN account, and records it as caller-asserted", () => {
    expect(
      resolveManagedTaskOwner({
        specAccountId: "acct-owner",
        specTenancy: "single-account",
        submittedOwnerAccountId: " acct-owner "
      })
    ).toEqual({ ownerAccountId: "acct-owner", origin: "caller" });
  });
});

describe("D1: no ambiguous or absent tenant is ever resolved to a bucket", () => {
  it("REFUSES two disagreeing caller identities rather than picking one", () => {
    expect(() =>
      namedCallerTenant({
        specAccountId: "acct-owner",
        submittedOwnerAccountId: "acct-A",
        metadata: { workspaceAccountId: "acct-B" }
      })
    ).toThrow(/two different caller accounts/);
  });

  it("accepts two AGREEING caller identities", () => {
    expect(
      namedCallerTenant({
        specAccountId: "acct-A",
        submittedOwnerAccountId: "acct-A",
        metadata: { workspaceAccountId: "acct-A" }
      })
    ).toBe("acct-A");
  });

  it("REFUSES an agent with no usable account identity", () => {
    expect(() => resolveManagedTaskOwner({ specAccountId: "   ", specTenancy: "single-account" })).toThrow(/no account identity/);
  });

  it("ignores a blank or non-string metadata stamp instead of trusting it", () => {
    expect(namedCallerTenant({ specAccountId: "acct-owner", metadata: { workspaceAccountId: "  " } })).toBeUndefined();
    expect(namedCallerTenant({ specAccountId: "acct-owner", metadata: { workspaceAccountId: 7 } })).toBeUndefined();
  });
});

/**
 * BLOCKER A (Tier 0) — reproduced at HEAD before this fix, on a shared agent that never declared tenancy:
 *
 *   E1_undeclared_write_owner=workspace-control-account origin=agent
 *   E1_undeclared_read_owner =workspace-control-account origin=agent
 *   E1_undeclared_write_scope=tenant-25-workspace-control-account-scope-shared-default-agent-scope
 *   E1_undeclared_reader_recalled="TENANT-A-SECRET-acme-margin-is-42-percent"
 *   E1_undeclared_reader_saw_other_tenant_secret=true
 *
 * and, in the same drive, no safe mode either — naming the caller was refused for BOTH accounts:
 *
 *   E1_undeclared_named_callers=["acct-A: Single-account managed agent cannot serve another tenant…",
 *                                "acct-B: Single-account managed agent cannot serve another tenant…"]
 */
describe("BLOCKER A: an UNDECLARED spec is not silently promoted to single-account", () => {
  const undeclared = { specAccountId: "workspace-control-account", agentId: "shared-default-agent" };

  it("REFUSES the anonymous submission that used to pool every caller into the control account", () => {
    expect(() => resolveManagedTaskOwner(undeclared)).toThrow(/does not declare its tenancy/);
    expect(() => resolveManagedTaskOwner(undeclared)).toThrow(/name the caller account on submit/);
  });

  it("names the agent in the refusal so an operator can find the spec to fix", () => {
    try {
      resolveManagedTaskOwner(undeclared);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ManagedAgentError);
      const managed = error as ManagedAgentError;
      expect(managed.code).toBe("invalid_task_input");
      expect(managed.details).toMatchObject({
        agentId: "shared-default-agent",
        agentAccountId: "workspace-control-account"
      });
    }
  });

  it("gives the undeclared agent the SAFE MODE it never had: a named caller is accepted, not refused", () => {
    // Under the old law both of these threw "cannot serve another tenant", which is what left the pooled
    // bucket as the only reachable behaviour.
    const a = resolveManagedTaskOwner({ ...undeclared, submittedOwnerAccountId: "acct-A" });
    const b = resolveManagedTaskOwner({ ...undeclared, submittedOwnerAccountId: "acct-B" });
    expect(a).toEqual({ ownerAccountId: "acct-A", origin: "caller" });
    expect(b).toEqual({ ownerAccountId: "acct-B", origin: "caller" });
    expect(a.ownerAccountId).not.toBe(b.ownerAccountId);
  });

  it("still honours the trusted legacy metadata stamp on an undeclared spec", () => {
    expect(resolveManagedTaskOwner({ ...undeclared, metadata: { workspaceAccountId: "acct-A" } })).toEqual({
      ownerAccountId: "acct-A",
      origin: "caller"
    });
  });

  it("still refuses two disagreeing identities on an undeclared spec", () => {
    expect(() =>
      resolveManagedTaskOwner({
        ...undeclared,
        submittedOwnerAccountId: "acct-A",
        metadata: { workspaceAccountId: "acct-B" }
      })
    ).toThrow(/two different caller accounts/);
  });

  it("lets a host that KNOWS it runs one principal opt back in, and marks the bucket as guessed", () => {
    expect(resolveManagedTaskOwner({ ...undeclared, undeclaredTenancyFallback: true })).toEqual({
      ownerAccountId: "workspace-control-account",
      origin: "agent-undeclared"
    });
    // The opt-in is per call and explicit; `false` and absent both stay fail-closed.
    expect(() => resolveManagedTaskOwner({ ...undeclared, undeclaredTenancyFallback: false })).toThrow(
      /does not declare its tenancy/
    );
  });

  it("keeps the guessed origin distinguishable from a declared one, so audit can enumerate it", () => {
    expect(INFERRED_MANAGED_TASK_OWNER_ORIGINS).toContain("agent");
    expect(INFERRED_MANAGED_TASK_OWNER_ORIGINS).toContain("agent-undeclared");
    expect(INFERRED_MANAGED_TASK_OWNER_ORIGINS).not.toContain("caller");
  });
});
