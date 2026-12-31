import { describe, expect, it } from "vitest";
import {
  OMEGA_TB_REFLECTION_PROTOCOL,
  classifyTBFailure,
  isTBReflectionHint,
  reflectOnFailedAttempt,
  tbReflectionHintToBridgeHint,
  type TBReflectionHint
} from "./terminal-bench-reflection.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeHint(overrides: Partial<TBReflectionHint> = {}): TBReflectionHint {
  return {
    protocol: OMEGA_TB_REFLECTION_PROTOCOL,
    failureClass: "test_failed",
    diagnosis: "Prior test assertion failed.",
    correctedApproach: "Run the narrowest verifier first.",
    escalated: false,
    failedAttemptOrdinal: 0,
    fingerprint: "abc123",
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// classifyTBFailure — unit tests
// ---------------------------------------------------------------------------

describe("classifyTBFailure", () => {
  it("classifies command-not-found from failureReason", () => {
    expect(classifyTBFailure("bash: node: command not found", undefined)).toBe("command_not_found");
  });

  it("classifies command-not-found from codeWorkerOutputSummary", () => {
    expect(classifyTBFailure(undefined, "executable not found in PATH")).toBe("command_not_found");
  });

  it("classifies test_failed from exit code in reason", () => {
    expect(classifyTBFailure("exit code 1: test failed", undefined)).toBe("test_failed");
  });

  it("classifies test_failed from assertion error", () => {
    expect(classifyTBFailure("AssertionError: expected 3 received 5", undefined)).toBe("test_failed");
  });

  it("classifies timeout from 'timed out'", () => {
    expect(classifyTBFailure("attempt timed out after 60000ms", undefined)).toBe("timeout");
  });

  it("classifies timeout from watchdog signal", () => {
    expect(classifyTBFailure(undefined, "killed signal: watchdog exceeded")).toBe("timeout");
  });

  it("classifies dependency_missing from ImportError", () => {
    expect(classifyTBFailure("ImportError: No module named 'numpy'", undefined)).toBe("dependency_missing");
  });

  it("classifies dependency_missing from module not found", () => {
    expect(classifyTBFailure("Cannot find module 'express'", undefined)).toBe("dependency_missing");
  });

  it("classifies permission_denied from EACCES", () => {
    expect(classifyTBFailure("EACCES: permission denied /app/solution.sh", undefined)).toBe("permission_denied");
  });

  it("classifies syntax_or_compile_error from SyntaxError", () => {
    expect(classifyTBFailure("SyntaxError: invalid syntax at line 12", undefined)).toBe("syntax_or_compile_error");
  });

  it("classifies syntax_or_compile_error from compilation failed", () => {
    expect(classifyTBFailure("compilation failed with 3 errors", undefined)).toBe("syntax_or_compile_error");
  });

  it("classifies asset_grounding_gap", () => {
    expect(classifyTBFailure("asset grounding gap: missing token vocab.bpe", undefined)).toBe("asset_grounding_gap");
  });

  it("classifies verification_missing from bridge verification absent", () => {
    expect(classifyTBFailure("bridge verification absent: missing fields", undefined)).toBe("verification_missing");
  });

  it("classifies future_intent from TODO in output", () => {
    expect(classifyTBFailure(undefined, "TODO: implement the solution")).toBe("future_intent");
  });

  it("returns unknown when no signal", () => {
    expect(classifyTBFailure(undefined, undefined)).toBe("unknown");
  });

  it("returns unknown for empty strings", () => {
    expect(classifyTBFailure("", "")).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// reflectOnFailedAttempt — clear-signal tests
// ---------------------------------------------------------------------------

describe("reflectOnFailedAttempt", () => {
  it("produces a hint with correct protocol", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "command not found: python3",
      attemptOrdinal: 0
    });
    expect(hint.protocol).toBe(OMEGA_TB_REFLECTION_PROTOCOL);
  });

  it("names the corrected approach for command_not_found", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "bash: python3: command not found",
      codeWorkerOutputSummary: "executable not found",
      attemptOrdinal: 0
    });
    expect(hint.failureClass).toBe("command_not_found");
    // The corrected approach must name a concrete diagnostic action.
    expect(hint.correctedApproach).toMatch(/which|install|PATH/i);
  });

  it("names the corrected approach for test_failed", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "AssertionError: expected 42 received 0",
      attemptOrdinal: 1
    });
    expect(hint.failureClass).toBe("test_failed");
    expect(hint.correctedApproach).toMatch(/test|verif|assert/i);
  });

  it("names the corrected approach for timeout", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "attempt timed out after 60000ms",
      attemptOrdinal: 0
    });
    expect(hint.failureClass).toBe("timeout");
    // Should recommend avoiding unbounded waits.
    expect(hint.correctedApproach).toMatch(/bounded|wait|unbounded|budget/i);
  });

  it("names the corrected approach for dependency_missing", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "ModuleNotFoundError: No module named 'scipy'",
      attemptOrdinal: 0
    });
    expect(hint.failureClass).toBe("dependency_missing");
    expect(hint.correctedApproach).toMatch(/install|package|pip|interpreter/i);
  });

  it("escalated=false when no prior hint", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "test failed: exit code 1",
      attemptOrdinal: 0
    });
    expect(hint.escalated).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Repeated failure — escalation
  // ---------------------------------------------------------------------------

  it("escalates when same failure class recurs with prior hint", async () => {
    const priorHint = makeHint({
      failureClass: "test_failed",
      escalated: false,
      failedAttemptOrdinal: 0
    });
    const hint = await reflectOnFailedAttempt({
      failureReason: "AssertionError: still failing",
      attemptOrdinal: 1,
      priorHint
    });
    expect(hint.escalated).toBe(true);
    expect(hint.failureClass).toBe("test_failed");
    // Escalated approach is stronger / different from non-escalated.
    expect(hint.correctedApproach).not.toBe(priorHint.correctedApproach);
  });

  it("does NOT escalate when failure class is different from prior hint", async () => {
    const priorHint = makeHint({
      failureClass: "timeout",
      escalated: false,
      failedAttemptOrdinal: 0
    });
    const hint = await reflectOnFailedAttempt({
      // New failure class: test_failed
      failureReason: "AssertionError: expected 42 received 0",
      attemptOrdinal: 1,
      priorHint
    });
    expect(hint.escalated).toBe(false);
    expect(hint.failureClass).toBe("test_failed");
  });

  // ---------------------------------------------------------------------------
  // Empty / contentless failure — safe generic hint, not junk
  // ---------------------------------------------------------------------------

  it("returns a valid generic hint for empty failure signal", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: undefined,
      codeWorkerOutputSummary: undefined,
      attemptOrdinal: 0
    });
    expect(hint.failureClass).toBe("unknown");
    expect(hint.diagnosis.length).toBeGreaterThan(0);
    expect(hint.correctedApproach.length).toBeGreaterThan(0);
    // Must still have a fingerprint.
    expect(hint.fingerprint.length).toBeGreaterThan(0);
  });

  it("returns a valid generic hint for whitespace-only failure", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "   ",
      codeWorkerOutputSummary: "\t\n",
      attemptOrdinal: 0
    });
    expect(hint.failureClass).toBe("unknown");
    expect(hint.correctedApproach.length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Redaction — task-private tokens must NOT appear in the hint
  // ---------------------------------------------------------------------------

  it("does NOT echo a task-private token in the hint", async () => {
    const taskPrivateToken = "OMEGA_TB_PRIVATE_TOKEN:supersecret_grader_key_v1";
    const hint = await reflectOnFailedAttempt({
      failureReason: `verification failed because ${taskPrivateToken}`,
      codeWorkerOutputSummary: `last output contained ${taskPrivateToken}`,
      attemptOrdinal: 0
    });
    // The raw token value must not appear in any field.
    expect(hint.diagnosis).not.toContain("supersecret_grader_key_v1");
    expect(hint.correctedApproach).not.toContain("supersecret_grader_key_v1");
  });

  it("does NOT echo 'solution.sh' in the hint", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "agent read solution.sh and copied the answer",
      attemptOrdinal: 0
    });
    expect(hint.diagnosis).not.toContain("solution.sh");
    expect(hint.correctedApproach).not.toContain("solution.sh");
  });

  it("does NOT echo heredoc solution content in the hint", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "<<EOF # SOLUTION content here EOF",
      attemptOrdinal: 0
    });
    expect(hint.diagnosis).not.toContain("SOLUTION content here");
    expect(hint.correctedApproach).not.toContain("SOLUTION content here");
  });

  it("redacts hidden-test markers supplied by a reflection port", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "test failed: assertion error",
      attemptOrdinal: 0,
      reflectionPort: async () => ({
        diagnosis: "hidden test: private expected output",
        correctedApproach: "Run the verification checks again."
      })
    });
    expect(hint.diagnosis).toContain("[REDACTED]");
    expect(hint.diagnosis).not.toContain("hidden test:");
    expect(hint.diagnosis).not.toContain("private expected output");
  });

  it("uses neutral verification wording instead of grader-directed language", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "asset grounding gap: missing supplied asset",
      attemptOrdinal: 1,
      priorHint: makeHint({ failureClass: "asset_grounding_gap" })
    });
    expect(hint.diagnosis).toContain("verification checks");
    expect(`${hint.diagnosis} ${hint.correctedApproach}`).not.toMatch(/failing the grader|grader will check/iu);
  });

  // ---------------------------------------------------------------------------
  // Determinism
  // ---------------------------------------------------------------------------

  it("is deterministic: same inputs produce identical fingerprint", async () => {
    const input = {
      failureReason: "command not found: node",
      codeWorkerOutputSummary: "bash: node: not found",
      attemptOrdinal: 2
    } as const;
    const a = await reflectOnFailedAttempt(input);
    const b = await reflectOnFailedAttempt(input);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.diagnosis).toBe(b.diagnosis);
    expect(a.correctedApproach).toBe(b.correctedApproach);
  });

  // ---------------------------------------------------------------------------
  // Reflection port seam
  // ---------------------------------------------------------------------------

  it("uses the reflectionPort output when provided (port enrichment)", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "test failed: assertion error",
      attemptOrdinal: 0,
      reflectionPort: async (_fc, _diag, _approach) => ({
        diagnosis: "Port-enriched diagnosis.",
        correctedApproach: "Port-enriched approach: run verifier X."
      })
    });
    expect(hint.diagnosis).toBe("Port-enriched diagnosis.");
    expect(hint.correctedApproach).toBe("Port-enriched approach: run verifier X.");
  });

  it("falls back to deterministic output when port throws", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "test failed: assertion error",
      attemptOrdinal: 0,
      reflectionPort: async () => {
        throw new Error("port unavailable");
      }
    });
    // Must still return a valid hint (no throw propagation).
    expect(hint.protocol).toBe(OMEGA_TB_REFLECTION_PROTOCOL);
    expect(hint.failureClass).toBe("test_failed");
    expect(hint.correctedApproach.length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Bridge-hint serialisation
  // ---------------------------------------------------------------------------

  it("tbReflectionHintToBridgeHint produces a compact string with key fields", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "command not found: node",
      attemptOrdinal: 3
    });
    const bridgeHint = tbReflectionHintToBridgeHint(hint);
    expect(bridgeHint).toContain("reflection_class=command_not_found");
    expect(bridgeHint).toContain("escalated=0");
    expect(bridgeHint).toContain("attempt=3");
    expect(bridgeHint).toContain("corrected_approach=");
    // Must fit in a typical env-var (under 1 KB).
    expect(bridgeHint.length).toBeLessThan(1024);
  });

  it("tbReflectionHintToBridgeHint marks escalated=1 when escalated", async () => {
    const priorHint = makeHint({ failureClass: "command_not_found", escalated: false });
    const hint = await reflectOnFailedAttempt({
      failureReason: "command not found: node",
      attemptOrdinal: 1,
      priorHint
    });
    const bridgeHint = tbReflectionHintToBridgeHint(hint);
    expect(bridgeHint).toContain("escalated=1");
  });

  // ---------------------------------------------------------------------------
  // Type guard
  // ---------------------------------------------------------------------------

  it("isTBReflectionHint returns true for a valid hint", async () => {
    const hint = await reflectOnFailedAttempt({
      failureReason: "test failed",
      attemptOrdinal: 0
    });
    expect(isTBReflectionHint(hint)).toBe(true);
  });

  it("isTBReflectionHint returns false for non-hint objects", () => {
    expect(isTBReflectionHint(null)).toBe(false);
    expect(isTBReflectionHint({})).toBe(false);
    expect(isTBReflectionHint({ protocol: "other" })).toBe(false);
    expect(isTBReflectionHint("string")).toBe(false);
  });
});
