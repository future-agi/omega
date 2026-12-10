import { describe, expect, it } from "vitest";
import {
  CHAT_COMPLETION_AUDIT_ENV,
  chatBenchmarkAssembly,
  resolveChatCompletionAudit,
} from "./completion-audit-posture.js";

describe("chat completion audit posture", () => {
  it("names a benchmark assembly by the same predicate the tool surface uses", () => {
    expect(chatBenchmarkAssembly({})).toBeUndefined();
    expect(chatBenchmarkAssembly({ unboundedTurns: false, hardIsolationProven: false })).toBeUndefined();
    expect(chatBenchmarkAssembly({ unboundedTurns: true })).toBe("terminal-bench-release");
    expect(chatBenchmarkAssembly({ unboundedTurns: true, hardIsolationProven: true })).toBe("terminal-bench-release");
    expect(chatBenchmarkAssembly({ hardIsolationProven: true })).toBe("benchmark-hard-isolation");
    expect(chatBenchmarkAssembly({ executedVerifierSandboxFactory: () => undefined })).toBe("benchmark-hard-isolation");
  });

  it("is proportional for an interactive assembly unless the operator asks for the full audit", () => {
    const armed = { benchmark: undefined, skepticArmed: true } as const;
    expect(resolveChatCompletionAudit({ env: {}, ...armed })).toBe("proportional");
    expect(resolveChatCompletionAudit({ env: { [CHAT_COMPLETION_AUDIT_ENV]: " Always " }, ...armed })).toBe("full");
    expect(resolveChatCompletionAudit({ env: { [CHAT_COMPLETION_AUDIT_ENV]: "proportional" }, ...armed }))
      .toBe("proportional");
  });

  it("keeps a benchmark assembly on the full audit whatever the environment says", () => {
    for (const benchmark of ["terminal-bench-release", "benchmark-hard-isolation"] as const) {
      expect(resolveChatCompletionAudit({ env: {}, benchmark, skepticArmed: true })).toBe("full");
      expect(resolveChatCompletionAudit({ env: { [CHAT_COMPLETION_AUDIT_ENV]: "proportional" }, benchmark, skepticArmed: true }))
        .toBe("full");
    }
  });

  it("is full wherever no skeptic is armed: red→green has nothing to buy its speed with", () => {
    // `--lean`, `--organs=lean` or a lean organ-posture env build no skeptic at all.
    expect(resolveChatCompletionAudit({ env: {}, benchmark: undefined, skepticArmed: false })).toBe("full");
    expect(resolveChatCompletionAudit({ env: { [CHAT_COMPLETION_AUDIT_ENV]: "proportional" }, benchmark: undefined, skepticArmed: false }))
      .toBe("full");
  });

  it("is full when the surface asks for it (a DM runner nobody watches)", () => {
    expect(resolveChatCompletionAudit({ env: {}, benchmark: undefined, skepticArmed: true, requested: "full" })).toBe("full");
    expect(resolveChatCompletionAudit({ env: {}, benchmark: undefined, skepticArmed: true, requested: "proportional" }))
      .toBe("proportional");
  });
});
