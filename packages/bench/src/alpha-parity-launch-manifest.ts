import {
  type TerminalBenchAlphaParityReceiptArchive,
  validateTerminalBenchAlphaParityReceiptArchive,
} from "./alpha-parity-receipt-archive.js";

export {
  type TerminalBenchAlphaParityReceiptArchive,
  sha256TerminalBenchAlphaParityArchive,
  validateTerminalBenchAlphaParityReceiptArchive,
} from "./alpha-parity-receipt-archive.js";

export const TERMINAL_BENCH_ALPHA_PARITY_LAUNCH_MANIFEST_PROTOCOL =
  "omega-terminal-bench-alpha-launch-manifest/v2" as const;

/** Static composition metadata is comparison-only, never a run receipt. */
interface AlphaParityCompositionReferenceForLaunch {
  readonly protocol: "omega-alpha-runtime-composition-reference/v1";
  readonly profileId: "alpha-parity-v1";
  readonly compositionFingerprint: string;
  readonly executedVerification: {
    readonly isolationUnavailable: "block";
    readonly verifierImplementationId: string;
  };
}

export function assembleTerminalBenchAlphaParityLaunchManifest(input: {
  readonly receiptArchive: TerminalBenchAlphaParityReceiptArchive;
  /** Static composition metadata is comparison-only, never a run receipt. */
  readonly compositionReference: AlphaParityCompositionReferenceForLaunch;
  /** The bridge-only result emitted by the same child process as receiptArchive. */
  readonly codeWorkerRunId: string;
  /** Parent-owned canonical task material selected for this release attempt. */
  readonly releaseTask: {
    readonly taskId: string;
    readonly taskBindingSha256: string;
  };
  readonly officialRun: boolean;
  readonly codeWorkerAttempts: number;
}) {
  const { compositionReference } = input;
  const validated = validateTerminalBenchAlphaParityReceiptArchive(input.receiptArchive, {
    expectedCodeWorkerRunId: input.codeWorkerRunId,
    expectedReleaseTask: input.releaseTask,
  });
  const receiptArchive = validated.archive;
  if (
    input.officialRun !== true ||
    input.codeWorkerAttempts !== 1 ||
    compositionReference.protocol !== "omega-alpha-runtime-composition-reference/v1" ||
    compositionReference.profileId !== receiptArchive.composition.profileId ||
    compositionReference.compositionFingerprint !== receiptArchive.composition.compositionFingerprint ||
    compositionReference.executedVerification.isolationUnavailable !== "block" ||
    compositionReference.executedVerification.verifierImplementationId !==
      receiptArchive.composition.executedVerification.verifierImplementationId
  ) {
    throw new Error("Terminal-Bench alpha launch manifest requires one completed runtime-issued alpha receipt archive matching the static composition reference.");
  }
  return {
    protocol: TERMINAL_BENCH_ALPHA_PARITY_LAUNCH_MANIFEST_PROTOCOL,
    receipt_archive_protocol: receiptArchive.protocol,
    receipt_fingerprint: receiptArchive.receiptFingerprint,
    receipt_archive_sha256: validated.archiveSha256,
    release_target: receiptArchive.release.target,
    release_attempt_id: receiptArchive.release.attemptId,
    release_task_id: receiptArchive.release.taskId,
    release_task_binding_sha256: receiptArchive.release.taskBindingSha256,
    code_worker_run_id: receiptArchive.run.runId,
    task_attempt_id: receiptArchive.run.taskAttemptId,
    composition_fingerprint: receiptArchive.composition.compositionFingerprint,
    profile_id: receiptArchive.composition.profileId,
    executed_verifier_implementation_id: receiptArchive.composition.executedVerification.verifierImplementationId,
    execution_mode: {
      bridge: "standard",
      relay: "single",
      replay: "none"
    },
    runtime: {
      bridge: "standard",
      official_run: true,
      alpha_parity: true,
      code_worker_alpha_parity: true
    },
    code_worker_attempts: 1,
    benchmark_side: {
      decomposition: false,
      adversarial_verification: false,
      proof_search: false,
      verification_retry: false,
      process_retry: false,
      replay: false,
      multi_model_relay: false
    }
  } as const;
}
