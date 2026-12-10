// The agent barrel — the shared "one composed agent" surface (the TUI/managed adoption seam imports this).
export * from "./contract.js";
export {
  CRITIC_TOOLS,
  captureCriticSnapshot,
  critic,
  criticChanges,
  criticProfile,
  criticSandbox,
  swarmCriticFromReview,
  withCriticReview
} from "./critic-review.js";
export type {
  CriticAgentOptions,
  CriticChangeSet,
  CriticChanges,
  CriticOptions,
  CriticReviewOptions,
  CriticReviewReceipt,
  CriticSnapshot,
  CriticSnapshotCaps,
  CriticSnapshotFile,
  CriticTask,
  CriticVerdict
} from "./critic-review.js";
export * from "./write-guard.js";
export * from "./profiles.js";
export * from "./verify-gate.js";
export * from "./provider.js";
export * from "./toolkit.js";
export * from "./organs.js";
export * from "./governance.js";
export * from "./trace.js";
export * from "./society.js";
export * from "./verified-society.js";
export * from "./parity.js";
export * from "./execution-parity.js";
export * from "./surface-organ-posture.js";
export * from "./surface-parity-attestation.js";
export * from "./surface-parity-gate.js";
export * from "./bench-surface-attestation.js";
export * from "./bench-surface-binding.js";
export * from "./bench-attempt-composition.js";
export * from "./surface-binding.js";
export * from "./surface-binding-validation.js";
export * from "./assemble-surface.js";
export * from "./surface-unification-gate.js";
export * from "./runtime-composition.js";
export * from "./create-harness-agent.js";
export * from "./run-attempts.js";
export * from "./remote-a2a-tool.js";
export * from "./remote-a2a-member.js";
export {
  OMEGA_ALPHA_PARITY_EXECUTION_ATTESTATION_PROTOCOL,
  OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY,
  OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL,
  OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
  OMEGA_ALPHA_PARITY_RECEIPT_PROTOCOL,
  OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL,
  OMEGA_ALPHA_PARITY_RELEASE_TASK_BINDING_ENV,
  OMEGA_ALPHA_PARITY_RELEASE_TASK_ID_ENV,
  AlphaParityReceiptValidationError,
  alphaParityExecutionAttestationToJson,
  alphaParityOfficialGraderHandoffToJson,
  alphaParityReceiptToJson,
  assertAlphaParityExecutionAttestation,
  assertAlphaParityReleaseAttemptExecutionAttestation,
  assertAlphaParityOfficialGraderHandoff,
  assertAlphaParityReleaseAttemptOfficialGraderHandoff,
  assertAlphaParityReceipt,
  assertAlphaParityReleaseAttemptReceipt,
  claimAlphaParityReleaseAttempt,
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseAgent,
  createAlphaParityReleaseRecorder,
  createAlphaParityOfficialGraderHandoffRecorder,
  isAlphaParityExecutionAttestation,
  isAlphaParityOfficialGraderHandoff,
  isAlphaParityReceipt
} from "./alpha-parity-receipt.js";
export type {
  AlphaParityExecutionAttestation,
  AlphaParityExecutionRequirementEvidence,
  AlphaParityExecutionWithheldReason,
  AlphaParityOfficialGraderHandoff,
  AlphaParityOfficialGraderHandoffIssuanceFailureCode,
  AlphaParityOfficialGraderHandoffRecorder,
  AlphaParityOfficialHarborRuntimeReference,
  AlphaParityReleaseCompletion,
  AlphaParityReceipt,
  AlphaParityReceiptIssuanceFailureCode,
  AlphaParityReceiptValidationCode,
  AlphaParityReleaseAttempt,
  AlphaParityReleaseAttemptReference,
  AlphaParityVerificationRequirementEvidence,
  AlphaParityReleaseAgentHandle,
  AlphaParityReleaseRecorder,
  AlphaParityReleaseTarget,
  CreateAlphaParityReleaseAgentOptions
} from "./alpha-parity-receipt.js";
// The one Verification summary line for RunOutput.verificationVerdict, shared with surfaces outside this package.
export { verificationVerdictLine } from "../verification-verdict-line.js";
