import { describe, expect, it } from "vitest";

import type { ManagedAgentSpecInput } from "./types.js";
import { createManagedAgentSpec, summarizeManagedAgentSpec } from "./spec.js";

function specInput(overrides: Partial<ManagedAgentSpecInput> = {}): ManagedAgentSpecInput {
  const id = overrides.id ?? "workspace-bound-agent";
  return {
    id,
    name: overrides.name ?? "Workspace Bound Agent",
    purpose: overrides.purpose ?? "Operate under durable workspace ownership.",
    accountId: overrides.accountId ?? "acct-workspace",
    memoryScope: overrides.memoryScope ?? {
      protocol: "omega-memory-scope-ref/v0",
      id: `scope-${id}`,
      scope: "process",
      agentId: id
    },
    sandboxPolicy: overrides.sandboxPolicy ?? { kind: "local" },
    approvalPolicy: overrides.approvalPolicy ?? { riskyActions: "deny" },
    ...(overrides.orgId !== undefined ? { orgId: overrides.orgId } : {}),
    ...(overrides.workspaceId !== undefined ? { workspaceId: overrides.workspaceId } : {})
  };
}

describe("approvalPolicy.unattended (operator consent to run without per-step approval)", () => {
  it("records the declaration only for require_approval, and defaults to absent", () => {
    expect(
      createManagedAgentSpec(specInput({ approvalPolicy: { riskyActions: "require_approval" } })).approvalPolicy.unattended
    ).toBeUndefined();
    expect(
      createManagedAgentSpec(specInput({ approvalPolicy: { riskyActions: "require_approval", unattended: true } }))
        .approvalPolicy.unattended
    ).toBe(true);
  });

  it("never lets an unattended declaration soften riskyActions: deny", () => {
    const spec = createManagedAgentSpec(specInput({ approvalPolicy: { riskyActions: "deny", unattended: true } }));
    expect(spec.approvalPolicy.riskyActions).toBe("deny");
    expect(spec.approvalPolicy.unattended).toBeUndefined();
  });

  it("puts the declaration in the spec fingerprint so consent is versioned, not silent", () => {
    const off = createManagedAgentSpec(specInput({ approvalPolicy: { riskyActions: "require_approval" } }));
    const on = createManagedAgentSpec(specInput({ approvalPolicy: { riskyActions: "require_approval", unattended: true } }));
    expect(summarizeManagedAgentSpec(on)).toContain("unattended=true");
    expect(summarizeManagedAgentSpec(off)).toContain("unattended=false");
    expect(summarizeManagedAgentSpec(on)).not.toBe(summarizeManagedAgentSpec(off));
  });

  it("rejects a non-boolean declaration rather than coercing it", () => {
    expect(() =>
      createManagedAgentSpec(specInput({
        approvalPolicy: { riskyActions: "require_approval", unattended: "yes" as unknown as boolean }
      }))
    ).toThrow(/unattended must be a boolean/);
  });
});

describe("managed agent organization and workspace ownership", () => {
  it("normalizes server-assigned scope ids and leaves legacy agents scope-agnostic", () => {
    expect(createManagedAgentSpec(specInput({ orgId: "  org-production-01  " })).orgId).toBe("org-production-01");
    expect(createManagedAgentSpec(specInput({ workspaceId: "  ws-production-01  " })).workspaceId).toBe("ws-production-01");
    expect(createManagedAgentSpec(specInput()).orgId).toBeUndefined();
    expect(createManagedAgentSpec(specInput()).workspaceId).toBeUndefined();
  });

  it.each([
    ["a blank identifier", "   "],
    ["a control character", "ws\u0000production"],
    ["an embedded space", "ws production"],
    ["a path-like identifier", "../ws-production"],
    ["an oversized identifier", "w".repeat(257)],
    ["a non-string value", 42]
  ])("rejects invalid organization and workspace %s", (_label, scopeId) => {
    expect(() => createManagedAgentSpec(specInput({ orgId: scopeId as never }))).toThrow(/orgId/);
    expect(() => createManagedAgentSpec(specInput({ workspaceId: scopeId as never }))).toThrow(/workspaceId/);
  });
});
