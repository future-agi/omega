import { describe, expect, it } from "vitest";

import { ManagedAgentError, type ManagedAgentErrorCode } from "./errors.js";
import { createManagedAgentSpec, validateCron } from "./spec.js";
import { MANAGED_AGENT_INSTRUCTIONS_MAX_BYTES, type ManagedAgentSpecInput } from "./types.js";

function input(over: Partial<ManagedAgentSpecInput> = {}): ManagedAgentSpecInput {
  return {
    id: "a1",
    name: "Agent",
    purpose: "do things",
    accountId: "acct",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "s", scope: "process", agentId: "a1" },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" },
    ...over
  };
}

function code(fn: () => unknown): ManagedAgentErrorCode {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ManagedAgentError);
    return (error as ManagedAgentError).code;
  }
  throw new Error("expected a ManagedAgentError");
}

describe("createManagedAgentSpec validation", () => {
  it("normalizes: trims, dedupes tools and skills, drops blank entries", () => {
    const spec = createManagedAgentSpec(
      input({
        id: "  a1  ",
        allowedTools: [" read ", "read", "", "write"],
        allowedSkills: ["s", " s "],
        ownerId: "  owner ",
        approvalPolicy: { riskyActions: "require_approval", approvers: ["x", " x ", ""] }
      })
    );
    expect(spec.id).toBe("a1");
    expect(spec.allowedTools).toEqual(["read", "write"]);
    expect(spec.allowedSkills).toEqual(["s"]);
    expect(spec.ownerId).toBe("owner");
    expect(spec.approvalPolicy.approvers).toEqual(["x"]);
    expect(spec.tenancy).toBeUndefined();
  });

  it.each([
    ["protocol", { protocol: "other/v9" as never }, "invalid_spec"],
    ["blank id", { id: "   " }, "invalid_spec"],
    ["blank purpose", { purpose: "" }, "invalid_spec"],
    ["blank account", { accountId: " " }, "invalid_spec"],
    ["tenancy", { tenancy: "shared" as never }, "invalid_spec"],
    ["instructions type", { instructions: 5 as never }, "invalid_spec"],
    ["memory scope id", { memoryScope: { protocol: "omega-memory-scope-ref/v0", id: " ", scope: "p" } as never }, "invalid_memory_scope"],
    ["memory scope scope", { memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "i", scope: "" } as never }, "invalid_memory_scope"],
    ["sandbox kind", { sandboxPolicy: { kind: "vm" } as never }, "invalid_sandbox_policy"],
    ["sandbox timeout", { sandboxPolicy: { kind: "local", defaultTimeoutMs: -1 } }, "invalid_sandbox_policy"],
    ["sandbox output", { sandboxPolicy: { kind: "local", maxOutputBytes: Number.POSITIVE_INFINITY } }, "invalid_sandbox_policy"],
    ["approval risky", { approvalPolicy: { riskyActions: "allow" } as never }, "invalid_approval_policy"],
    ["approval missing", { approvalPolicy: null as never }, "invalid_approval_policy"],
    ["budget type", { budget: null as never }, "invalid_budget"],
    ["budget negative", { budget: { perTask: { maxCostUsd: -0.01 } } }, "invalid_budget"],
    ["budget wall zero", { budget: { monthly: { maxWallMs: 0 } } }, "invalid_budget"],
    ["budget wall huge", { budget: { monthly: { maxWallMs: 2 ** 31 } } }, "invalid_budget"],
    ["budget wall fraction", { budget: { perTask: { maxWallMs: 1.5 } } }, "invalid_budget"],
    ["schedule", { schedule: "not cron" }, "invalid_schedule"],
    ["duplicate channel", { channels: [{ id: "c", kind: "email" }, { id: "c", kind: "slack" }] }, "invalid_spec"],
    ["channel kind", { channels: [{ id: "c", kind: " " }] }, "invalid_spec"]
  ] as const)("refuses %s with %s", (_name, over, expected) => {
    expect(code(() => createManagedAgentSpec(input(over as Partial<ManagedAgentSpecInput>)))).toBe(expected);
  });

  it("refuses a non-positive version", () => {
    expect(code(() => createManagedAgentSpec(input(), 0))).toBe("invalid_spec");
    expect(code(() => createManagedAgentSpec(input(), 1.5))).toBe("invalid_spec");
    expect(createManagedAgentSpec(input(), 7).version).toBe(7);
  });

  it("instructions: blank means unset, trimmed otherwise, over the byte cap fails closed (multi-byte counted as bytes)", () => {
    expect(createManagedAgentSpec(input({ instructions: "   " })).instructions).toBeUndefined();
    expect(createManagedAgentSpec(input({ instructions: "  hi " })).instructions).toBe("hi");
    const atCap = "a".repeat(MANAGED_AGENT_INSTRUCTIONS_MAX_BYTES);
    expect(createManagedAgentSpec(input({ instructions: atCap })).instructions).toBe(atCap);
    expect(code(() => createManagedAgentSpec(input({ instructions: `${atCap}b` })))).toBe("invalid_spec");
    // 3-byte characters: character count is under the cap but the byte count is over
    const wide = "€".repeat(Math.ceil(MANAGED_AGENT_INSTRUCTIONS_MAX_BYTES / 3) + 1);
    expect(wide.length).toBeLessThan(MANAGED_AGENT_INSTRUCTIONS_MAX_BYTES);
    expect(code(() => createManagedAgentSpec(input({ instructions: wide })))).toBe("invalid_spec");
  });

  it("scope ids: canonical charset only, no control characters, blank refused", () => {
    expect(createManagedAgentSpec(input({ orgId: " org_1.a:b-c " })).orgId).toBe("org_1.a:b-c");
    for (const bad of ["", "  ", "-lead", "has space", "tab\tx", "ünï", "a/b"]) {
      expect(code(() => createManagedAgentSpec(input({ workspaceId: bad })))).toBe("invalid_spec");
    }
    expect(code(() => createManagedAgentSpec(input({ orgId: 5 as never })))).toBe("invalid_spec");
    expect(code(() => createManagedAgentSpec(input({ orgId: "o".repeat(5000) })))).toBe("invalid_spec");
  });

  it("browser origins: exact credential-free http(s) origins, canonicalized, deduped and sorted", () => {
    const spec = createManagedAgentSpec(
      input({
        sandboxPolicy: {
          kind: "container",
          browserAllowedOrigins: ["https://b.example", "HTTPS://B.example/", "http://a.example:8080"]
        }
      })
    );
    expect(spec.sandboxPolicy.browserAllowedOrigins).toEqual(["http://a.example:8080", "https://b.example"]);
    const bad = [
      "https://u:p@x.example",
      "https://x.example/path",
      "https://x.example?q=1",
      "https://x.example#f",
      "https://x.example/.",
      "https://x.example?",
      "ftp://x.example",
      "not a url",
      " https://x.example",
      ""
    ];
    for (const origin of bad) {
      expect(code(() => createManagedAgentSpec(input({ sandboxPolicy: { kind: "local", browserAllowedOrigins: [origin] } })))).toBe(
        "invalid_sandbox_policy"
      );
    }
    expect(code(() => createManagedAgentSpec(input({ sandboxPolicy: { kind: "local", browserAllowedOrigins: "https://x" as never } })))).toBe(
      "invalid_sandbox_policy"
    );
  });

  it("carries every budget dimension through validation (nothing is silently stripped)", () => {
    const budget = { maxCostUsd: 1, maxTokens: 100, maxWallMs: 5000, maxSandboxCpuMs: 10, maxSandboxStorageBytes: 20 };
    const spec = createManagedAgentSpec(input({ budget: { perTask: budget, monthly: { maxWallMs: 9 } } }));
    expect(spec.budget).toEqual({ perTask: budget, monthly: { maxWallMs: 9 } });
  });
});

describe("validateCron", () => {
  it.each(["* * * * *", "*/5 0-23 1,15 1-12 0-7", "0 0 1 1 0", "@hourly", "@annually", "  */15  *  *  *  *  ", "0-59/10 * * * *"])(
    "accepts %j",
    (expr) => {
      expect(validateCron(expr)).toBe(expr.trim());
    }
  );

  it.each([
    "", "   ", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 0 *", "* * * 13 *",
    "* * * * 8", "5-2 * * * *", "*/0 * * * *", "*/x * * * *", "1,,2 * * * *", "-1 * * * *", "@never", "a b c d e"
  ])("refuses %j", (expr) => {
    expect(code(() => validateCron(expr))).toBe("invalid_schedule");
  });
});
