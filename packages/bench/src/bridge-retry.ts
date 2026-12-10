import type { TerminalBenchBridgeVerificationSummary } from "./types.js";

export const OMEGA_TERMINAL_BENCH_BRIDGE_RETRY_PLAN_PROTOCOL =
  "omega-terminal-bench-bridge-retry-plan/v0" as const;

export type TerminalBenchBridgeRetryFocus =
  | "future-intent"
  | "executed-command-proof"
  | "asset-grounding"
  | "generated-artifact-stub"
  | "setup-only-proof"
  | "pipe-masked-verifier"
  | "task-constraint"
  | "proof-format"
  | "verification";

export interface TerminalBenchBridgeVerificationRetryPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_BRIDGE_RETRY_PLAN_PROTOCOL;
  readonly shouldRetry: boolean;
  readonly attemptOrdinal: number;
  readonly nextAttemptOrdinal?: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly focus: TerminalBenchBridgeRetryFocus;
  readonly repairReason: string;
  readonly instructionAddendum: string;
  readonly stoppedReason?: string;
}

export interface CreateTerminalBenchBridgeVerificationRetryPlanOptions {
  readonly verification: TerminalBenchBridgeVerificationSummary;
  readonly attemptOrdinal: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly integrityViolations?: number;
}

export function createTerminalBenchBridgeVerificationRetryPlan(
  options: CreateTerminalBenchBridgeVerificationRetryPlanOptions
): TerminalBenchBridgeVerificationRetryPlan {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries));
  const maxTurns = Math.max(0, Math.floor(options.maxTurns));
  const integrityViolations = Math.max(0, Math.floor(options.integrityViolations ?? 0));
  const focus = bridgeRetryFocus(options.verification);
  const repairReason = bridgeRetryRepairReason(options.verification);
  const base = {
    protocol: OMEGA_TERMINAL_BENCH_BRIDGE_RETRY_PLAN_PROTOCOL,
    attemptOrdinal: options.attemptOrdinal,
    maxRetries,
    maxTurns,
    focus,
    repairReason,
    instructionAddendum: bridgeRetryInstructionAddendum(focus, repairReason)
  };
  if (options.verification.passed) {
    return { ...base, shouldRetry: false, stoppedReason: "verification passed" };
  }
  if (integrityViolations > 0) {
    return { ...base, shouldRetry: false, stoppedReason: "integrity violations block retry" };
  }
  if (maxTurns < 1) {
    return { ...base, shouldRetry: false, stoppedReason: "retry turn budget is zero" };
  }
  if (options.attemptOrdinal >= maxRetries) {
    return { ...base, shouldRetry: false, stoppedReason: "retry count exhausted" };
  }
  return {
    ...base,
    shouldRetry: true,
    nextAttemptOrdinal: options.attemptOrdinal + 1
  };
}

function bridgeRetryFocus(
  verification: TerminalBenchBridgeVerificationSummary
): TerminalBenchBridgeRetryFocus {
  const missing = new Set(verification.missingFields ?? []);
  if (missing.has("futureIntentFinalAnswer")) {
    return "future-intent";
  }
  if (missing.has("verificationCommandExecuted")) {
    return "executed-command-proof";
  }
  if (missing.has("verificationCommandSetupOnly")) {
    return "setup-only-proof";
  }
  if (missing.has("verificationCommandPipeMasked")) {
    return "pipe-masked-verifier";
  }
  if (
    missing.has("assetGroundingConcrete") ||
    missing.has("assetGroundingDiscoveredAsset") ||
    missing.has("assetGroundingAdmitsMissingAssetUse")
  ) {
    return "asset-grounding";
  }
  if (missing.has("taskConstraintViolation")) {
    return "task-constraint";
  }
  if (
    missing.has("generatedArtifactAdmitsStub") ||
    missing.has("notStubReasonAdmitsStub") ||
    (verification.generatedArtifactStubSignals?.length ?? 0) > 0
  ) {
    return "generated-artifact-stub";
  }
  if (missing.has("protocol") || missing.has("status") || missing.has("verificationCommand") || missing.has("observedOutput") || missing.has("notStubReason")) {
    return "proof-format";
  }
  return "verification";
}

function bridgeRetryRepairReason(verification: TerminalBenchBridgeVerificationSummary): string {
  if (verification.failureReason !== undefined && verification.failureReason.trim().length > 0) {
    return verification.failureReason.trim();
  }
  const missing = verification.missingFields.length > 0
    ? `missing or invalid proof fields: ${verification.missingFields.join(", ")}`
    : `verification status ${verification.status}`;
  return missing;
}

function bridgeRetryInstructionAddendum(
  focus: TerminalBenchBridgeRetryFocus,
  repairReason: string
): string {
  const common = [
    "Previous bridge attempt was rejected by the verification proof gate:",
    repairReason,
    "Continue from the current container state if useful, but do not summarize or plan future work. Execute the next concrete terminal command, rerun real verification, then finish only with the required OMEGA_TB_VERIFICATION JSON proof block."
  ];
  const focusLine = retryFocusInstruction(focus);
  return [...common, focusLine].join("\n");
}

function retryFocusInstruction(focus: TerminalBenchBridgeRetryFocus): string {
  if (focus === "future-intent") {
    return "Focus: your prior answer ended with future intent. Do the next inspect/edit/run step now, then produce proof only after a real command completes.";
  }
  if (focus === "executed-command-proof") {
    return "Focus: your proof named a command the bridge could not match. Run the exact verification command through terminal.exec and copy that exact command into verificationCommand.";
  }
  if (focus === "asset-grounding") {
    return "Focus: asset grounding was too weak. Inspect relevant supplied files/assets and, when the proof gate found missing discovered assets, open or load at least one discovered supplied asset in a task-shaped verifier or probe. Do not claim \"no supplied assets\" while this focus is active; name the concrete assets, tests, and behavior used to prove the implementation is real.";
  }
  if (focus === "generated-artifact-stub") {
    return "Focus: generated artifacts or proof looked placeholder, toy, hardcoded, simplified, surrogate, or missing real asset loading. Replace the fake behavior with asset-grounded implementation and rerun verification.";
  }
  if (focus === "setup-only-proof") {
    return "Focus: the prior proof used an install/setup command. Keep any installed dependencies, then run the narrowest real verifier or task-shaped command and use that executed command as verificationCommand.";
  }
  if (focus === "pipe-masked-verifier") {
    return "Focus: the verifier command was piped in a way that can mask failure. Rerun it without the pipe, or use set -o pipefail and inspect the real verifier exit status before proof.";
  }
  if (focus === "task-constraint") {
    return "Focus: the implementation violates an explicit task constraint such as source size, artifact size, runtime, memory, or performance. Repair the implementation so the constraint passes, then rerun verification that fails on constraint violation and checks semantic behavior.";
  }
  if (focus === "proof-format") {
    return "Focus: the proof block was incomplete or generic. Produce the exact OMEGA_TB_VERIFICATION JSON fields with concrete command output, asset grounding, and not-stub reasoning.";
  }
  return "Focus: rerun the narrowest real verifier, inspect the failure, repair the implementation, and provide proof tied to the executed command.";
}
