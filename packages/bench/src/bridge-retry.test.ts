import { describe, expect, it } from "vitest";
import {
  OMEGA_TERMINAL_BENCH_BRIDGE_RETRY_PLAN_PROTOCOL,
  createTerminalBenchBridgeVerificationRetryPlan
} from "./index.js";
import type { TerminalBenchBridgeVerificationSummary } from "./index.js";

describe("Terminal-Bench bridge verification retry plan", () => {
  it("creates a bounded retry for future-intent final answers", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommand", "futureIntentFinalAnswer"],
        failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
      }),
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12
    });

    expect(plan).toMatchObject({
      protocol: OMEGA_TERMINAL_BENCH_BRIDGE_RETRY_PLAN_PROTOCOL,
      shouldRetry: true,
      attemptOrdinal: 0,
      nextAttemptOrdinal: 1,
      maxRetries: 2,
      maxTurns: 12,
      focus: "future-intent",
      repairReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
    });
    expect(plan.instructionAddendum).toContain("Do the next inspect/edit/run step now");
    expect(plan.instructionAddendum).toContain("OMEGA_TB_VERIFICATION");
  });

  it("focuses generated-artifact retry on replacing fake asset behavior", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["generatedArtifactAdmitsStub"],
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ]
      }),
      attemptOrdinal: 1,
      maxRetries: 3,
      maxTurns: 10
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      focus: "generated-artifact-stub"
    });
    expect(plan.instructionAddendum).toContain("Replace the fake behavior with asset-grounded implementation");
  });

  it("prioritizes hard task constraints over generated-artifact stub signals", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["generatedArtifactAdmitsStub", "taskConstraintViolation"],
        generatedArtifactStubSignals: [
          {
            path: "/app/gpt2.c",
            contentSha256: "a".repeat(64),
            reason: "generated artifact appears to use fixed-zero or fake model values"
          }
        ]
      }),
      attemptOrdinal: 1,
      maxRetries: 3,
      maxTurns: 10
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 2,
      focus: "task-constraint"
    });
    expect(plan.instructionAddendum).toContain("explicit task constraint");
  });

  it("focuses discovered-asset grounding retry on loading supplied assets", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["assetGroundingDiscoveredAsset"],
        failureReason: "missing or invalid proof fields: assetGroundingDiscoveredAsset"
      }),
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      focus: "asset-grounding",
      repairReason: "missing or invalid proof fields: assetGroundingDiscoveredAsset"
    });
    expect(plan.instructionAddendum).toContain("open or load at least one discovered supplied asset");
    expect(plan.instructionAddendum).toContain("task-shaped verifier or probe");
    expect(plan.instructionAddendum).toContain("Do not claim \"no supplied assets\"");
  });

  it("focuses setup-only proof retry on running a real verifier", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandSetupOnly"],
        failureReason: "missing or invalid proof fields: verificationCommandSetupOnly"
      }),
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      focus: "setup-only-proof",
      repairReason: "missing or invalid proof fields: verificationCommandSetupOnly"
    });
    expect(plan.instructionAddendum).toContain("prior proof used an install/setup command");
    expect(plan.instructionAddendum).toContain("run the narrowest real verifier or task-shaped command");
  });

  it("focuses pipe-masked verifier proof retry on real exit status", () => {
    const plan = createTerminalBenchBridgeVerificationRetryPlan({
      verification: verificationFixture({
        missingFields: ["verificationCommandPipeMasked"],
        failureReason: "missing or invalid proof fields: verificationCommandPipeMasked"
      }),
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 8
    });

    expect(plan).toMatchObject({
      shouldRetry: true,
      nextAttemptOrdinal: 1,
      focus: "pipe-masked-verifier",
      repairReason: "missing or invalid proof fields: verificationCommandPipeMasked"
    });
    expect(plan.instructionAddendum).toContain("piped in a way that can mask failure");
    expect(plan.instructionAddendum).toContain("set -o pipefail");
  });

  it("stops retrying when integrity fails or retry budget is exhausted", () => {
    const verification = verificationFixture({
      missingFields: ["verificationCommandExecuted"]
    });

    expect(createTerminalBenchBridgeVerificationRetryPlan({
      verification,
      attemptOrdinal: 0,
      maxRetries: 2,
      maxTurns: 12,
      integrityViolations: 1
    })).toMatchObject({
      shouldRetry: false,
      focus: "executed-command-proof",
      stoppedReason: "integrity violations block retry"
    });

    expect(createTerminalBenchBridgeVerificationRetryPlan({
      verification,
      attemptOrdinal: 2,
      maxRetries: 2,
      maxTurns: 12
    })).toMatchObject({
      shouldRetry: false,
      stoppedReason: "retry count exhausted"
    });
  });
});

function verificationFixture(input: {
  readonly missingFields: readonly string[];
  readonly failureReason?: string;
  readonly generatedArtifactStubSignals?: TerminalBenchBridgeVerificationSummary["generatedArtifactStubSignals"];
}): TerminalBenchBridgeVerificationSummary {
  return {
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "missing",
    passed: false,
    missingFields: input.missingFields,
    ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
    ...(input.generatedArtifactStubSignals !== undefined ? { generatedArtifactStubSignals: input.generatedArtifactStubSignals } : {})
  };
}
