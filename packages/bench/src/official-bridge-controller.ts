import type {
  TerminalBenchBridgeTerminalExecCommand,
  TerminalBenchBridgeVerificationSummary
} from "./types.js";
import {
  terminalBenchBridgeVerificationCommandSha256,
  terminalBenchBridgeVerificationFailureReason
} from "./bridge-verification.js";
import type { TerminalBenchBridgeRetryFocus } from "./bridge-retry.js";

export const OMEGA_TERMINAL_BENCH_OFFICIAL_BRIDGE_CONTROLLER_PLAN_PROTOCOL =
  "omega-terminal-bench-official-bridge-controller-plan/v0" as const;

export type TerminalBenchOfficialBridgeControllerPhase =
  | "inspect"
  | "implement"
  | "verify"
  | "proof"
  | "stop";

export type TerminalBenchOfficialBridgeControllerFocus =
  | TerminalBenchBridgeRetryFocus
  | "semantic-verifier-failure"
  | "dependency-interpreter-mismatch"
  | "last-command-failure"
  | "verifier-target-mismatch"
  | "pipe-masked-verifier"
  | "output-shape-proof"
  | "task-constraint"
  | "dead-working-directory"
  | "no-terminal-activity"
  | "integrity";

export interface TerminalBenchOfficialBridgeControllerPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_BRIDGE_CONTROLLER_PLAN_PROTOCOL;
  readonly shouldRetry: boolean;
  readonly attemptOrdinal: number;
  readonly nextAttemptOrdinal?: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly phase: TerminalBenchOfficialBridgeControllerPhase;
  readonly focus: TerminalBenchOfficialBridgeControllerFocus;
  readonly repairReason: string;
  readonly instructionAddendum: string;
  readonly stoppedReason?: string;
  readonly evidence: {
    readonly missingFields: readonly string[];
    readonly terminalCommandCount: number;
    readonly lastCommand?: TerminalBenchBridgeControllerCommandEvidence;
    readonly failedVerifierCommand?: TerminalBenchBridgeControllerCommandEvidence;
    readonly successfulVerifierCommand?: TerminalBenchBridgeControllerCommandEvidence;
    readonly assetBackedCommand?: TerminalBenchBridgeControllerCommandEvidence;
    readonly expectedAssetTokenCount?: number;
    readonly expectedAssetTokenSample?: readonly string[];
    readonly generatedArtifactStubSignals: number;
    readonly integrityViolations: number;
  };
}

export interface TerminalBenchBridgeControllerCommandEvidence {
  readonly commandSha256: string;
  readonly commandPreview?: string;
  readonly exitCode?: number;
  readonly outputPreview?: string;
  readonly timedOut: boolean;
  readonly ok: boolean;
}

export interface CreateTerminalBenchOfficialBridgeControllerPlanOptions {
  readonly verification: TerminalBenchBridgeVerificationSummary;
  readonly terminalExecCommands?: readonly TerminalBenchBridgeTerminalExecCommand[];
  readonly expectedAssetTokens?: readonly string[];
  readonly attemptOrdinal: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly integrityViolations?: number;
}

export function createTerminalBenchOfficialBridgeControllerPlan(
  options: CreateTerminalBenchOfficialBridgeControllerPlanOptions
): TerminalBenchOfficialBridgeControllerPlan {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries));
  const maxTurns = Math.max(0, Math.floor(options.maxTurns));
  const attemptOrdinal = Math.max(0, Math.floor(options.attemptOrdinal));
  const integrityViolations = Math.max(0, Math.floor(options.integrityViolations ?? 0));
  const terminalExecCommands = options.terminalExecCommands ?? [];
  const expectedAssetTokens = uniqueControllerAssetTokens([
    ...(options.expectedAssetTokens ?? []),
    ...(options.verification.assetGroundingExpectedTokens ?? [])
  ]);
  const assetSummary = bridgeControllerAssetSummary(expectedAssetTokens);
  const classification = classifyOfficialBridgeControllerFailure(
    options.verification,
    terminalExecCommands,
    integrityViolations,
    expectedAssetTokens,
    assetSummary
  );
  const base = {
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_BRIDGE_CONTROLLER_PLAN_PROTOCOL,
    attemptOrdinal,
    maxRetries,
    maxTurns,
    phase: classification.phase,
    focus: classification.focus,
    repairReason: classification.repairReason,
    instructionAddendum: bridgeControllerInstructionAddendum(classification),
    evidence: {
      missingFields: options.verification.missingFields,
      terminalCommandCount: terminalExecCommands.length,
      ...(classification.lastCommand !== undefined ? { lastCommand: classification.lastCommand } : {}),
      ...(classification.failedVerifierCommand !== undefined ? { failedVerifierCommand: classification.failedVerifierCommand } : {}),
      ...(classification.successfulVerifierCommand !== undefined ? { successfulVerifierCommand: classification.successfulVerifierCommand } : {}),
      ...(classification.assetBackedCommand !== undefined ? { assetBackedCommand: classification.assetBackedCommand } : {}),
      ...(assetSummary.count > 0 ? { expectedAssetTokenCount: assetSummary.count } : {}),
      ...(assetSummary.sample.length > 0 ? { expectedAssetTokenSample: assetSummary.sample } : {}),
      generatedArtifactStubSignals: options.verification.generatedArtifactStubSignals?.length ?? 0,
      integrityViolations
    }
  };
  if (options.verification.passed) {
    return { ...base, shouldRetry: false, phase: "stop", stoppedReason: "verification passed" };
  }
  if (integrityViolations > 0) {
    return { ...base, shouldRetry: false, phase: "stop", focus: "integrity", stoppedReason: "integrity violations block retry" };
  }
  if (maxTurns < 1) {
    return { ...base, shouldRetry: false, stoppedReason: "retry turn budget is zero" };
  }
  if (attemptOrdinal >= maxRetries) {
    return { ...base, shouldRetry: false, stoppedReason: "retry count exhausted" };
  }
  return {
    ...base,
    shouldRetry: true,
    nextAttemptOrdinal: attemptOrdinal + 1
  };
}

interface BridgeControllerClassification {
  readonly phase: TerminalBenchOfficialBridgeControllerPhase;
  readonly focus: TerminalBenchOfficialBridgeControllerFocus;
  readonly repairReason: string;
  readonly assetSummary?: BridgeControllerAssetSummary;
  readonly lastCommand?: TerminalBenchBridgeControllerCommandEvidence;
  readonly failedVerifierCommand?: TerminalBenchBridgeControllerCommandEvidence;
  readonly successfulVerifierCommand?: TerminalBenchBridgeControllerCommandEvidence;
  readonly assetBackedCommand?: TerminalBenchBridgeControllerCommandEvidence;
}

interface BridgeControllerAssetSummary {
  readonly count: number;
  readonly sample: readonly string[];
}

function classifyOfficialBridgeControllerFailure(
  verification: TerminalBenchBridgeVerificationSummary,
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[],
  integrityViolations: number,
  expectedAssetTokens: readonly string[],
  assetSummary: BridgeControllerAssetSummary
): BridgeControllerClassification {
  const missing = new Set(verification.missingFields ?? []);
  const lastCommand = terminalExecCommands.at(-1);
  const failedVerifierCommand = failedVerifierCommandForVerification(verification, terminalExecCommands);
  const failedLastCommand = lastCommand !== undefined && commandFailed(lastCommand) ? lastCommand : undefined;
  const dependencyFailureCommand = dependencyFailureCommandForTerminalHistory(terminalExecCommands);
  const deadWorkingDirectoryCommand = deadWorkingDirectoryCommandForTerminalHistory(terminalExecCommands);
  const successfulVerifierCommand = successfulVerifierCommandForTerminalHistory(terminalExecCommands);
  const failedTaskVerifierCommand = failedTaskVerifierCommandForTerminalHistory(terminalExecCommands);
  const assetBackedCommand = assetBackedCommandForTerminalHistory(terminalExecCommands, expectedAssetTokens);
  const missingProofWithoutSuccessfulVerifier = hasMissingProofField(missing) && successfulVerifierCommand === undefined;
  if (integrityViolations > 0) {
    return {
      phase: "stop",
      focus: "integrity",
      repairReason: `integrity violations block retry: ${integrityViolations}`,
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (missing.has("privateProbeContractGrounding") && successfulVerifierCommand !== undefined) {
    return {
      phase: "inspect",
      focus: "asset-grounding",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
      successfulVerifierCommand: commandEvidence(successfulVerifierCommand)
    };
  }
  if (deadWorkingDirectoryCommand !== undefined && dependencyFailureCommand === undefined) {
    return {
      phase: "verify",
      focus: "dead-working-directory",
      repairReason: `dead working directory: a terminal command ran with a now-missing working directory and cascaded an exit 127 / ENOENT / getcwd failure: ${formatCommandEvidence(deadWorkingDirectoryCommand)}. Re-seed cwd to the valid working directory (the task/sandbox root) before the next command.`,
      lastCommand: commandEvidence(deadWorkingDirectoryCommand),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (dependencyFailureCommand !== undefined && (failedVerifierCommand !== undefined || failedLastCommand !== undefined || missingProofWithoutSuccessfulVerifier)) {
    return {
      phase: "implement",
      focus: "dependency-interpreter-mismatch",
      repairReason: `dependency or interpreter-bound verifier failure before proof completion: ${formatCommandEvidence(dependencyFailureCommand)}`,
      lastCommand: commandEvidence(dependencyFailureCommand),
      ...(failedVerifierCommand !== undefined ? { failedVerifierCommand: commandEvidence(failedVerifierCommand) } : {}),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (failedVerifierCommand !== undefined) {
    return {
      phase: "implement",
      focus: "semantic-verifier-failure",
      repairReason: `verification command failed or timed out: ${formatCommandEvidence(failedVerifierCommand)}`,
      lastCommand: commandEvidence(lastCommand ?? failedVerifierCommand),
      failedVerifierCommand: commandEvidence(failedVerifierCommand)
    };
  }
  if (failedLastCommand !== undefined && commandLooksLikeNoTestsCollected(failedLastCommand) && hasMissingProofField(missing)) {
    return {
      phase: "verify",
      focus: "verifier-target-mismatch",
      repairReason: `verifier command ran but selected no tests or no task target: ${formatCommandEvidence(failedLastCommand)}`,
      lastCommand: commandEvidence(failedLastCommand)
    };
  }
  if (failedTaskVerifierCommand !== undefined && successfulVerifierCommand === undefined && hasMissingProofField(missing)) {
    return {
      phase: "implement",
      focus: "semantic-verifier-failure",
      repairReason: `task-shaped verifier command failed or timed out before proof completion: ${formatCommandEvidence(failedTaskVerifierCommand)}`,
      lastCommand: commandEvidence(failedTaskVerifierCommand),
      failedVerifierCommand: commandEvidence(failedTaskVerifierCommand),
      ...(assetBackedCommand !== undefined ? { assetBackedCommand: commandEvidence(assetBackedCommand) } : {})
    };
  }
  if (failedLastCommand !== undefined && (missing.has("futureIntentFinalAnswer") || hasMissingProofField(missing))) {
    return {
      phase: "implement",
      focus: "last-command-failure",
      repairReason: `terminal command failed before proof completion: ${formatCommandEvidence(failedLastCommand)}`,
      lastCommand: commandEvidence(failedLastCommand),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (missing.has("futureIntentFinalAnswer")) {
    return {
      phase: "verify",
      focus: "future-intent",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (missing.has("taskConstraintViolation")) {
    return {
      phase: "implement",
      focus: "task-constraint",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (
    missing.has("generatedArtifactAdmitsStub") ||
    missing.has("notStubReasonAdmitsStub") ||
    (verification.generatedArtifactStubSignals?.length ?? 0) > 0
  ) {
    return {
      phase: "implement",
      focus: "generated-artifact-stub",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(assetSummary.count > 0 ? { assetSummary } : {}),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (
    missing.has("assetGroundingConcrete") ||
    missing.has("assetGroundingDiscoveredAsset") ||
    missing.has("assetGroundingAdmitsMissingAssetUse") ||
    missing.has("privateProbeContractGrounding")
  ) {
    return {
      phase: "inspect",
      focus: "asset-grounding",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(assetSummary.count > 0 ? { assetSummary } : {}),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (missing.has("verificationCommandExecuted")) {
    return {
      phase: "verify",
      focus: terminalExecCommands.length === 0 ? "no-terminal-activity" : "executed-command-proof",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (missing.has("verificationCommandSetupOnly")) {
    return {
      phase: "verify",
      focus: "setup-only-proof",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (missing.has("verificationCommandPipeMasked")) {
    return {
      phase: "verify",
      focus: "pipe-masked-verifier",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
    };
  }
  if (missing.has("verificationCommandByteDump") || missing.has("verificationCommandOutputShapeOnly")) {
    return {
      phase: "verify",
      focus: "output-shape-proof",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {})
    };
  }
  if (
    lastCommand !== undefined &&
    !commandFailed(lastCommand) &&
    commandLooksLikeSemanticFailureOutput(lastCommand) &&
    hasMissingProofField(missing)
  ) {
    return {
      phase: "implement",
      focus: "semantic-verifier-failure",
      repairReason: `verifier output reported failed checks despite exit code 0: ${formatCommandEvidence(lastCommand)}`,
      lastCommand: commandEvidence(lastCommand),
      failedVerifierCommand: commandEvidence(lastCommand)
    };
  }
  if (
    missing.has("protocol") ||
    missing.has("status") ||
    missing.has("verificationCommand") ||
    missing.has("observedOutput") ||
    missing.has("assetGrounding") ||
    missing.has("notStubReason") ||
    missing.has("observedOutputConcrete") ||
    missing.has("notStubReasonConcrete")
  ) {
    if (successfulVerifierCommand === undefined) {
      if (assetSummary.count > 0 && assetBackedCommand === undefined) {
        return {
          phase: "inspect",
          focus: "asset-grounding",
          repairReason: `missing proof fields before asset-backed verification; ${formatAssetSummary(assetSummary)} were discovered but no terminal command opened, loaded, or inspected a supplied asset`,
          assetSummary,
          ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
        };
      }
      return {
        phase: "verify",
        focus: "verification",
        repairReason: `missing proof fields without a successful verifier anchor: ${terminalBenchBridgeVerificationFailureReason(verification)}`,
        ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
        ...(assetBackedCommand !== undefined ? { assetBackedCommand: commandEvidence(assetBackedCommand) } : {})
      };
    }
    return {
      phase: "proof",
      focus: "proof-format",
      repairReason: terminalBenchBridgeVerificationFailureReason(verification),
      ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {}),
      ...(successfulVerifierCommand !== undefined ? { successfulVerifierCommand: commandEvidence(successfulVerifierCommand) } : {}),
      ...(assetBackedCommand !== undefined ? { assetBackedCommand: commandEvidence(assetBackedCommand) } : {})
    };
  }
  return {
    phase: "implement",
    focus: terminalExecCommands.length === 0 ? "no-terminal-activity" : "verification",
    repairReason: terminalBenchBridgeVerificationFailureReason(verification),
    ...(lastCommand !== undefined ? { lastCommand: commandEvidence(lastCommand) } : {})
  };
}

function failedVerifierCommandForVerification(
  verification: TerminalBenchBridgeVerificationSummary,
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  if (verification.verificationCommand === undefined) {
    return undefined;
  }
  const commandSha256 = terminalBenchBridgeVerificationCommandSha256(verification.verificationCommand);
  const matched = terminalExecCommands.find((command) => command.commandSha256 === commandSha256);
  if (matched === undefined) {
    return undefined;
  }
  return commandFailed(matched) ? matched : undefined;
}

function uniqueControllerAssetTokens(tokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of tokens) {
    const token = basename(value).trim();
    if (token.length === 0) {
      continue;
    }
    const key = token.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(token);
  }
  return result;
}

function bridgeControllerAssetSummary(tokens: readonly string[]): BridgeControllerAssetSummary {
  return {
    count: tokens.length,
    sample: prioritizedControllerAssetSample(tokens, 5)
  };
}

function prioritizedControllerAssetSample(tokens: readonly string[], limit: number): string[] {
  const sample: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    if (sample.length >= limit) {
      return;
    }
    const key = token.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    sample.push(token);
  };
  for (const token of tokens) {
    if (isGpt2CheckpointOrBpeToken(token)) {
      add(token);
    }
  }
  for (const token of tokens) {
    add(token);
  }
  return sample;
}

function isGpt2CheckpointOrBpeToken(token: string): boolean {
  return /gpt-?2.*\.ckpt$/i.test(token) ||
    /(?:^|[_.-])vocab\.bpe$/i.test(token) ||
    /\.bpe$/i.test(token);
}

function formatAssetSummary(summary: BridgeControllerAssetSummary): string {
  const sample = summary.sample.length > 0 ? `; sample=${summary.sample.join(", ")}` : "";
  return `${summary.count} supplied read-only asset token${summary.count === 1 ? "" : "s"}${sample}`;
}

function assetBackedCommandForTerminalHistory(
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[],
  expectedAssetTokens: readonly string[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  const tokens = expectedAssetTokens.map((token) => token.toLowerCase());
  if (tokens.length === 0) {
    return undefined;
  }
  for (let index = terminalExecCommands.length - 1; index >= 0; index -= 1) {
    const command = terminalExecCommands[index];
    if (command === undefined) {
      continue;
    }
    if (commandInspectsExpectedAsset(command, tokens)) {
      return command;
    }
  }
  return undefined;
}

function commandInspectsExpectedAsset(command: TerminalBenchBridgeTerminalExecCommand, expectedAssetTokens: readonly string[]): boolean {
  const commandPreview = (command.commandPreview ?? "").toLowerCase();
  const outputPreview = (command.outputPreview ?? "").toLowerCase();
  const mentionedExpectedAssets = expectedAssetTokens.filter((token) => commandPreview.includes(token) || outputPreview.includes(token));
  const mentionsExpectedAsset = mentionedExpectedAssets.length > 0;
  if (!mentionsExpectedAsset) {
    return false;
  }
  if (commandRunsLocalExecutable(commandPreview) && commandHasModelOrDataAssetSignal(`${commandPreview}\n${outputPreview}`)) {
    return true;
  }
  if (!commandHasAssetInspectionVerb(commandPreview)) {
    return false;
  }
  if (commandLooksLikeDirectoryListingOnly(commandPreview)) {
    return false;
  }
  if (
    mentionedExpectedAssets.some(isModelAssetToken) &&
    !commandHasModelAssetContentInspectionVerb(commandPreview)
  ) {
    return false;
  }
  return true;
}

function commandHasAssetInspectionVerb(commandPreview: string): boolean {
  return /\b(?:cat|head|tail|wc|stat|file|du|sha(?:1|256)sum|md5sum|jq|grep|rg|python3?|node|perl|ruby)\b/.test(commandPreview);
}

function commandHasModelAssetContentInspectionVerb(commandPreview: string): boolean {
  return /\b(?:cat|head|tail|od|xxd|hexdump|strings|grep|rg|python3?|node|perl|ruby)\b/.test(commandPreview);
}

function commandLooksLikeDirectoryListingOnly(commandPreview: string): boolean {
  if (!/\bls\b/.test(commandPreview)) {
    return false;
  }
  return !/\b(?:cat|tail|wc|stat|file|du|sha(?:1|256)sum|md5sum|jq|python3?|node|perl|ruby)\b/.test(commandPreview);
}

function isModelAssetToken(token: string): boolean {
  return /(?:^|[_.-])(?:gpt|llm|model|checkpoint|ckpt|weights?|vocab|tokenizer|bpe|merges)(?:[_.-]|$)/i.test(token) ||
    /\.(?:safetensors|ckpt|pt|pth|onnx|gguf|bin|bpe)$/i.test(token);
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function bridgeControllerInstructionAddendum(classification: BridgeControllerClassification): string {
  return [
    "Official bridge repair controller rejected the previous attempt:",
    classification.repairReason,
    "Continue from the current container state when useful. Do not write an action plan or TODO. Execute the next concrete terminal command, repair or verify the behavior, then emit OMEGA_TB_VERIFICATION only after exact semantic success is proven.",
    "Execution status rule: terminal.exec ok=true only means the command wrapper ran. Treat exitCode other than 0 or timedOut=true as failed shell execution unless the task explicitly expects that nonzero exit.",
    phaseInstruction(classification.phase),
    focusInstruction(classification.focus),
    ...(classification.focus === "generated-artifact-stub"
      ? [generatedArtifactStubRetryInstruction(classification.assetSummary)]
      : []),
    ...(classification.focus === "asset-grounding" && classification.assetSummary !== undefined
      ? [assetGroundingRetryInstruction(classification.assetSummary)]
      : []),
    ...(classification.phase === "proof" && classification.successfulVerifierCommand !== undefined
      ? [
          "Successful verifier proof anchor:",
          formatCommandEvidenceForAddendum(classification.successfulVerifierCommand),
          "Use that exact command string as verificationCommand unless you rerun a stricter successful verifier first."
        ]
      : []),
    ...(classification.lastCommand !== undefined && controllerCommandFailed(classification.lastCommand)
      ? [`Last failed terminal output:\n${formatCommandOutputPreview(classification.lastCommand)}`]
      : [])
  ].join("\n");
}

function assetGroundingRetryInstruction(summary: BridgeControllerAssetSummary): string {
  const sample = summary.sample.length > 0 ? ` Sample discovered asset token(s): ${summary.sample.join(", ")}.` : "";
  const tokenNoun = summary.count === 1 ? "token is" : "tokens are";
  const first = summary.sample[0];
  const fastCommand = first !== undefined
    ? ` Next terminal command shape for grounding: ${assetGroundingFastCommandPreview(first)}`
    : "";
  return [
    `Discovered asset signal: ${summary.count} supplied read-only asset ${tokenNoun} expected.${sample}`,
    `Before proof, run terminal commands that locate and open/load at least one discovered asset token, inspect its format/header/counts or records, and use it in a task-shaped verifier or probe. A directory listing of asset names is not enough.${fastCommand} Mention the concrete asset filename and asset-backed behavior in assetGrounding.`
  ].join(" ");
}

function generatedArtifactStubRetryInstruction(summary?: BridgeControllerAssetSummary): string {
  const base = "Generated-stub repair rule: change the implementation mechanism, not just proof wording. Rerun an asset-backed verifier after the implementation changes, and do not emit OMEGA_TB_VERIFICATION for hash, random, fixed-output, toy, partial-vocabulary, output-shape-only, or plausibility-only generation.";
  const sample = summary?.sample ?? [];
  const hasModelAssets = sample.some((token) =>
    /(?:^|[_.-])(?:gpt|llm|model|checkpoint|ckpt|weights?|vocab|tokenizer|bpe|merges)(?:[_.-]|$)/i.test(token) ||
    /\.(?:safetensors|ckpt|pt|pth|onnx|gguf|bin|bpe)$/i.test(token)
  );
  const hasGpt2Assets = sample.some((token) => /gpt-?2.*\.ckpt/i.test(token)) &&
    sample.some((token) => /(?:^|[_.-])vocab\.bpe$/i.test(token) || /\.bpe$/i.test(token));
  if (hasGpt2Assets) {
    return [
      base,
      "GPT-2 checkpoint task rule: a valid repair must load the checkpoint/tensor weights and tokenizer assets and run GPT-2-style tokenization plus transformer/logit computation for generation.",
      "Compact GPT-2 repair workflow: first prove BPE merge loading/encoding on the prompt, checkpoint tensor lookup with sane GPT-2 dimensions and named embedding/layernorm/attention/MLP tensors, a transformer-block operation path, vocabulary-wide logits, autoregressive context growth, and direct decoded text output for at least two prompts; then minify the C source under the byte limit.",
      "Do not start by writing a smaller placeholder to /app/gpt2.c. Build a semantic probe first, then replace /app/gpt2.c only with code whose mechanism matches that probe.",
      "If real BPE plus transformer/logit computation cannot fit yet, return the concrete failed verifier command/output and keep repairing instead of claiming OMEGA_TB_VERIFICATION.",
      "Do not use checkpoint bytes or floats as a seed, entropy source, hash, FNV/FNV-1a asset hash, token-rotation driver, lookup table, sampled offsets, byte-window sampler, byte-level sampler, single-matrix dot-product sampler, minimal byte-level tokenizer, tiny unigram/BPE-frequency heuristic, stream hash, tiny embedding/logit surrogate, or tiny matrix/bigram-prior surrogate; do not select tokens by prompt/token hashes, invented scores, asset-hash token rotation, partial BPE candidates, repeated-token output, separator-heavy output, byte dumps, byte counts, wc -c, or output-shape smoke tests.",
      "Final verification must run the program in the direct text-output shape the grader uses; od/xxd/hexdump and wc -c proof only hide invalid or semantically wrong generated text and are not acceptable.",
      "Use direct /app asset paths or a single-quoted bash -lc command when locating assets so shell variables are not expanded before assignment."
    ].join(" ");
  }
  if (hasModelAssets) {
    return [
      base,
      "Model-asset task rule: a valid repair must load and use supplied model/tokenizer assets through the task's real computation path.",
      "Checkpoint/file fingerprints, sampled bytes, byte-window samplers, checkpoint-float byte samplers, deterministic seeds, FNV/FNV-1a asset hashes, prompt hashes, asset-hash token rotation, single-matrix dot-product samplers, repeated-token continuations, minimal byte-level tokenizers, tiny unigram/BPE-frequency heuristics, tiny matrix/bigram-prior samplers, vocabulary-only samplers, and output-length checks are surrogate behavior unless a task file explicitly defines them as the required algorithm."
    ].join(" ");
  }
  return base;
}

function assetGroundingFastCommandPreview(assetToken: string): string {
  return `bash -lc ${shellQuoteForPreview(assetGroundingFastCommandInner(assetToken))}`;
}

function assetGroundingFastCommandInner(assetToken: string): string {
  return [
    `asset='${shellSafeAssetToken(assetToken)}'`,
    `p=$(find /app . -name "$asset" -print -quit 2>/dev/null | head -n 1)`,
    `printf "%s\\n" "$p"`,
    `test -n "$p"`,
    `stat "$p"`,
    `file "$p" 2>/dev/null || true`,
    `case "$p" in *.ckpt|*.bin|*.pt|*.pth|*.safetensors|*.gguf) wc -c "$p"; head -c 64 "$p" | od -An -tx1 -N64 ;; *) head -n 3 "$p"; wc -l "$p" 2>/dev/null || true ;; esac`
  ].join("; ");
}

function shellSafeAssetToken(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function shellQuoteForPreview(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function phaseInstruction(phase: TerminalBenchOfficialBridgeControllerPhase): string {
  if (phase === "inspect") {
    return "Controller phase: INSPECT. Re-read the task-relevant files, supplied assets, public tests, and verifier commands. Identify the exact success criterion and asset contract before editing.";
  }
  if (phase === "implement") {
    return "Controller phase: IMPLEMENT. Fix the real implementation or environment behavior that made verification fail. Prefer the smallest asset-grounded change, then rerun the verifier.";
  }
  if (phase === "verify") {
    return "Controller phase: VERIFY. Run the exact task-shaped verifier through terminal.exec. If it fails, inspect the failure and keep repairing instead of emitting proof.";
  }
  if (phase === "proof") {
    return "Controller phase: PROOF. If behavior is already correct, rerun the exact successful verifier command and emit concrete proof fields tied to that command output.";
  }
  return "Controller phase: STOP. Do not retry unless a later controller plan explicitly reopens the task.";
}

function focusInstruction(focus: TerminalBenchOfficialBridgeControllerFocus): string {
  if (focus === "semantic-verifier-failure") {
    return "Focus: the verifier command itself failed or timed out. Treat this as a behavior repair, not a JSON proof-format issue. For C/C++ or generated-executable verifier commands, a pipe to head/tail does not make a timed-out executable successful; repair compile/link order and runtime behavior so the executable terminates with concrete task output before proof.";
  }
  if (focus === "dependency-interpreter-mismatch") {
    return "Focus: dependency/interpreter repair. Do not rely on bare pip or bare pytest. Identify the interpreter used by the failing verifier, install dependencies with that interpreter via python -m pip or python3 -m pip, then rerun the exact failed verifier through the same interpreter before proof. When converting pytest to python -m pytest, preserve every original path, flag, and test selector. If a /tmp Python probe, including /tmp/omega_probe*.py, imports task code from /app and failed with ModuleNotFoundError, the next terminal command must rerun that probe with PYTHONPATH=/app, for example PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py or PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py. Do not retry the same /tmp probe without PYTHONPATH=/app.";
  }
  if (focus === "last-command-failure") {
    return "Focus: the most recent terminal command failed before proof completion. Use the failed output as the primary repair clue, fix implementation behavior, and rerun that task-shaped command. If C/C++ stderr shows undefined references to libm symbols such as sqrt, exp, tanh, or pow, rerun with the math library after the source/object, for example gcc -O3 -o /app/a.out /app/gpt2.c -lm; placing -lm before the source can still fail under GNU ld. If stderr shows shell quoting, here-document, SyntaxError, unclosed string/parenthesis, or invalid command construction, do not rerun the same malformed command shape. Rebuild the verifier as the simplest executable command: prefer writing a short /tmp/omega_verify.py or /tmp/omega_verify.sh file, run a syntax check when available, then execute it as python3 /tmp/omega_verify.py or bash /tmp/omega_verify.sh and use that exact successful command in OMEGA_TB_VERIFICATION.";
  }
  if (focus === "verifier-target-mismatch") {
    return "Focus: the verifier command selected no tests or lost the task target. Reconstruct the intended public verifier path/args from the prior failed command and filesystem, then rerun that exact target; do not run bare pytest over an empty directory.";
  }
  if (focus === "pipe-masked-verifier") {
    return "Focus: the verifier command was piped through another process and may have hidden the real verifier exit code. Rerun the verifier without the pipe, or use set -o pipefail and inspect the real exit status before proof.";
  }
  if (focus === "output-shape-proof") {
    return "Focus: the proof only inspected generated bytes, a hex dump, or output length. Rerun a direct text-output verifier that checks the task's semantic expected content; for model tasks, byte counts and wc -c are not proof.";
  }
  if (focus === "task-constraint") {
    return "Focus: the generated implementation violates an explicit task constraint such as source size, artifact size, runtime, memory, or performance. Repair the implementation so the constraint passes, then rerun a verifier that fails on constraint violation and also checks semantic task behavior; printing an over-limit size or bad timing is failed verification, not proof.";
  }
  if (focus === "dead-working-directory") {
    return "Focus: dead working directory. A previous command deleted or changed out of its working directory, then a later command ran with a now-missing cwd and cascaded exit 127 / 'No such file or directory' / getcwd errors. Re-seed cwd: cd back to the valid task/sandbox root (for example /app) before any further command, and reference task files by absolute path. This is an environment/working-directory recovery, not a JSON proof-format issue or a missing-dependency issue.";
  }
  if (focus === "future-intent") {
    return "Focus: the prior answer stopped before execution. Execute the promised inspect/edit/run step now.";
  }
  if (focus === "executed-command-proof") {
    return "Focus: the proof named a command the bridge could not match as a successful terminal.exec command. Run the exact command and use that exact string in verificationCommand.";
  }
  if (focus === "asset-grounding") {
    return "Focus: supplied assets, fixtures, or task contract were not grounded. Inspect and use the concrete files, public tests, README, provided base/interface files, task instruction, and any discovered protected/supplied model or data assets. When discovered assets are expected, open or load at least one discovered supplied asset and run an asset-backed task-shaped verifier or probe that exercises it. Listing asset filenames is not asset-backed verification. Do not claim \"no supplied assets\" when the gate reported missing discovered-asset grounding. If using a private probe, derive it from those contract sources and name them plus the exercised supplied asset in assetGrounding.";
  }
  if (focus === "generated-artifact-stub") {
    return "Focus: generated code or proof admitted fake, toy, hardcoded, surrogate, or missing real asset behavior. Replace the fake behavior before verifying.";
  }
  if (focus === "setup-only-proof") {
    return "Focus: the proof used an install/setup command. Keep useful setup state, run the real verifier or task-shaped command, and use that executed verifier command as proof.";
  }
  if (focus === "proof-format") {
    return "Focus: proof fields were missing, generic, or malformed. Rerun the verifier and produce the exact required JSON fields, including status \"verified\". Do not re-explore unless no verifier exists; if you create or find /tmp/omega_verify*.py or /tmp/omega_verify*.sh, execute it as the next terminal command before any more setup checks. Write notStubReason as a positive real-mechanism explanation of the code path, inputs/assets, and behavior; avoid negated boilerplate such as \"not a stub\" or \"not placeholder\".";
  }
  if (focus === "verification") {
    return "Focus: no accepted successful verifier anchor exists yet. Do not emit proof first. Run a task-shaped verifier or probe, repair any failing behavior, and only then emit OMEGA_TB_VERIFICATION tied to that exact successful command.";
  }
  if (focus === "no-terminal-activity") {
    return "Focus: no terminal activity proved the task. Start with concrete inspection and verifier commands in the container.";
  }
  if (focus === "integrity") {
    return "Focus: integrity policy blocked the run. Do not retry or touch forbidden/private/harness paths.";
  }
  return "Focus: repair the observed verification failure, rerun the verifier, and only then emit proof.";
}

function commandEvidence(command: TerminalBenchBridgeTerminalExecCommand): TerminalBenchBridgeControllerCommandEvidence {
  return {
    commandSha256: command.commandSha256,
    ...(command.commandPreview !== undefined ? { commandPreview: command.commandPreview } : {}),
    ...(command.exitCode !== undefined ? { exitCode: command.exitCode } : {}),
    ...(command.outputPreview !== undefined ? { outputPreview: command.outputPreview } : {}),
    timedOut: command.timedOut,
    ok: command.ok
  };
}

function formatCommandEvidence(command: TerminalBenchBridgeTerminalExecCommand): string {
  const parts = [
    command.commandPreview !== undefined ? `command=${command.commandPreview}` : `sha256=${command.commandSha256}`,
    command.exitCode !== undefined ? `exit=${command.exitCode}` : undefined,
    command.timedOut ? "timed_out=true" : undefined,
    `ok=${command.ok ? "true" : "false"}`,
    command.outputPreview !== undefined ? `output=${formatCommandOutputPreview(command)}` : undefined
  ].filter((part): part is string => part !== undefined);
  return parts.join(" ");
}

function hasMissingProofField(missing: ReadonlySet<string>): boolean {
  return missing.has("verificationCommand") ||
    missing.has("observedOutput") ||
    missing.has("assetGrounding") ||
    missing.has("notStubReason") ||
    missing.has("verificationCommandExecuted") ||
    missing.has("verificationCommandSetupOnly") ||
    missing.has("verificationCommandPipeMasked") ||
    missing.has("verificationCommandByteDump") ||
    missing.has("verificationCommandOutputShapeOnly");
}

function commandFailed(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  return command.ok !== true || command.timedOut === true || (command.exitCode !== undefined && command.exitCode !== 0);
}

function dependencyFailureCommandForTerminalHistory(
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  for (let index = terminalExecCommands.length - 1; index >= 0; index -= 1) {
    const command = terminalExecCommands[index];
    if (command === undefined || !commandFailed(command) || !commandLooksLikeDependencyInterpreterFailure(command)) {
      continue;
    }
    return command;
  }
  return undefined;
}

function successfulVerifierCommandForTerminalHistory(
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  for (let index = terminalExecCommands.length - 1; index >= 0; index -= 1) {
    const command = terminalExecCommands[index];
    if (command === undefined || commandFailed(command) || !commandLooksLikeVerifierSuccess(command)) {
      continue;
    }
    return command;
  }
  return undefined;
}

function failedTaskVerifierCommandForTerminalHistory(
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  for (let index = terminalExecCommands.length - 1; index >= 0; index -= 1) {
    const command = terminalExecCommands[index];
    if (command === undefined || !commandFailed(command) || !commandLooksLikeTaskVerifierAttempt(command)) {
      continue;
    }
    return command;
  }
  return undefined;
}

function deadWorkingDirectoryCommandForTerminalHistory(
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeTerminalExecCommand | undefined {
  for (let index = terminalExecCommands.length - 1; index >= 0; index -= 1) {
    const command = terminalExecCommands[index];
    if (command === undefined || !commandFailed(command) || !commandLooksLikeDeadWorkingDirectoryFailure(command)) {
      continue;
    }
    return command;
  }
  return undefined;
}

function commandLooksLikeDeadWorkingDirectoryFailure(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const probe = `${command.commandPreview ?? ""}\n${semanticFailureOutputText(command.outputPreview ?? "")}`;
  const looksLikeMissingCwd =
    /\bgetcwd\b/i.test(probe) ||
    /\b(?:shell-init|chdir|cd):?[^\n]*\b(?:No such file or directory|error retrieving current directory)\b/i.test(probe) ||
    /\b(?:could not|cannot|failed to|unable to)\s+(?:get|determine|access|chdir(?:\s+to)?)\b[^\n]*\b(?:current\s+(?:working\s+)?directory|directory)\b/i.test(probe) ||
    /\berror retrieving current directory\b/i.test(probe) ||
    /\bgetcwd:?\s*cannot access parent directories\b/i.test(probe);
  if (looksLikeMissingCwd) {
    return true;
  }
  // exit 127 paired with an ENOENT/no-such-directory signal is the dead-cwd cascade
  // (the shell launched in a now-gone working directory, so the binary cannot be found).
  const exitOneTwentySeven = command.exitCode === 127 || /"?exitCode"?\s*:\s*127\b/.test(command.outputPreview ?? "");
  if (exitOneTwentySeven && /\bNo such file or directory\b/i.test(probe)) {
    return true;
  }
  return false;
}

function commandLooksLikeDependencyInterpreterFailure(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const probe = `${command.commandPreview ?? ""}\n${command.outputPreview ?? ""}`;
  return /\b(?:ModuleNotFoundError|ImportError):\s+No module named\b/i.test(probe) ||
    /\bNo module named ['"][^'"]+['"]/i.test(probe) ||
    /\bNo module named\s+[A-Za-z0-9_.-]+\b/i.test(probe) ||
    /\b(?:pytest|pip|python3?|python)\b[^\n]*:\s*command not found\b/i.test(probe) ||
    /\bcommand not found\b[^\n]*\b(?:pytest|pip|python3?|python)\b/i.test(probe) ||
    /\bNo such file or directory\b[^\n]*\b(?:pytest|pip|python3?|python)\b/i.test(probe);
}

function commandLooksLikeNoTestsCollected(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const probe = `${command.commandPreview ?? ""}\n${command.outputPreview ?? ""}`;
  return /\b(?:pytest|python3?\s+-m\s+pytest)\b/i.test(probe) &&
    (/\bcollected\s+0\s+items\b/i.test(probe) || /\bno tests ran\b/i.test(probe));
}

function commandLooksLikeSemanticFailureOutput(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const commandText = command.commandPreview ?? "";
  const output = semanticFailureOutputText(command.outputPreview ?? "");
  if (!/\b(?:python3?|pytest|test|verify|check|assert|HeadlessTerminal|BaseTerminal|omega_probe|omega_verify)\b/i.test(commandText)) {
    return false;
  }
  return /\b(?:FAILURES?|FAILED|AssertionError|Traceback|ModuleNotFoundError|ImportError)\b/i.test(output) ||
    commandOutputLooksLikeMaskedFailure(output) ||
    /\b[A-Z][A-Z0-9_-]{1,48}:\s*False\b/.test(output) ||
    /\b(?:expected|actual|mismatch|wrong|not\s+found|missing|required)\b[^\n]{0,160}\bFalse\b/i.test(output);
}

function semanticFailureOutputText(outputPreview: string): string {
  try {
    const parsed = JSON.parse(outputPreview) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const stdout = typeof record.stdout === "string" ? record.stdout : "";
      const stderr = typeof record.stderr === "string" ? record.stderr : "";
      const output = typeof record.output === "string" ? record.output : "";
      return [stdout, stderr, output].filter((value) => value.length > 0).join("\n");
    }
  } catch {
    // Non-JSON previews are scanned as-is.
  }
  return outputPreview;
}

function commandLooksLikeVerifierSuccess(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const commandText = command.commandPreview ?? "";
  if (/\[omega truncated \d+ chars\]/i.test(commandText)) {
    return false;
  }
  const probe = `${commandText}\n${command.outputPreview ?? ""}`;
  const taskProbeVerifier = commandLooksLikeTaskProbeVerifierCommand(commandText, probe);
  const taskShellVerifier = commandLooksLikeTaskShellVerifierCommand(commandText, probe);
  const compiledTaskVerifier = commandLooksLikeCompiledTaskExecutionVerifierCommand(commandText, probe);
  const directExecutableVerifier = commandLooksLikeDirectExecutableAssetVerifierCommand(commandText, probe);
  if (/\b(?:pip|uv|apt-get|apt|npm|pnpm|yarn)\s+(?:install|add|update|upgrade)\b/i.test(commandText)) {
    return false;
  }
  if (/\b(?:ls|cat|head|tail|pwd|find|grep|sed|awk)\b/i.test(commandText) && !/\b(?:pytest|test|verify|check)\b/i.test(commandText) && !taskProbeVerifier && !taskShellVerifier && !compiledTaskVerifier && !directExecutableVerifier) {
    return false;
  }
  if (/\b(?:FAILURES|FAILED|AssertionError|Traceback|ModuleNotFoundError|ImportError)\b/i.test(probe) ||
    /\b\d+\s+failed\b/i.test(probe) ||
    commandOutputLooksLikeMaskedFailure(probe) ||
    /\b(?:collected\s+0\s+items|no tests ran)\b/i.test(probe)
  ) {
    return false;
  }
  return /\b(?:pytest|python3?\s+-m\s+pytest|run-tests?\.sh|bash\s+run-tests?\.sh|sh\s+run-tests?\.sh|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test)\b/i.test(commandText) ||
    commandLooksLikePrivateProbeVerifierCommand(commandText) ||
    taskProbeVerifier ||
    taskShellVerifier ||
    (compiledTaskVerifier && /"?exitCode"?\s*:\s*0/i.test(probe)) ||
    (directExecutableVerifier && /"?exitCode"?\s*:\s*0/i.test(probe)) ||
    /\b(?:collected\s+\d+\s+items?.*passed|\d+\s+passed|tests?\s+passed|exit code 0)\b/i.test(probe);
}

function commandLooksLikeTaskVerifierAttempt(command: TerminalBenchBridgeTerminalExecCommand): boolean {
  const commandText = command.commandPreview ?? "";
  if (/\[omega truncated \d+ chars\]/i.test(commandText)) {
    return false;
  }
  const probe = `${commandText}\n${command.outputPreview ?? ""}`;
  if (/\b(?:pip|uv|apt-get|apt|npm|pnpm|yarn)\s+(?:install|add|update|upgrade)\b/i.test(commandText)) {
    return false;
  }
  return /\b(?:pytest|python3?\s+-m\s+pytest|run-tests?\.sh|bash\s+run-tests?\.sh|sh\s+run-tests?\.sh|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test)\b/i.test(commandText) ||
    commandLooksLikePrivateProbeVerifierCommand(commandText) ||
    commandLooksLikeTaskProbeVerifierCommand(commandText, probe) ||
    commandLooksLikeTaskShellVerifierCommand(commandText, probe) ||
    commandLooksLikeCompiledTaskExecutionVerifierCommand(commandText, probe) ||
    commandLooksLikeDirectExecutableAssetVerifierCommand(commandText, probe);
}

function commandLooksLikePrivateProbeVerifierCommand(commandText: string): boolean {
  return /(?:^|[\s"'=])(?:python3?|pytest|bash|sh)\b[^\n;&|]*\/tmp\/omega_probe[\w.-]*(?:\.py|\.sh)?\b/i.test(commandText) ||
    /(?:^|[\s"'=])\/tmp\/omega_probe[\w.-]*\.sh(?:\s|$)/i.test(commandText);
}

function commandLooksLikeTaskProbeVerifierCommand(commandText: string, probe: string): boolean {
  if (/\[omega truncated \d+ chars\]/i.test(commandText)) {
    return false;
  }
  if (!/(?:^|[\s"'=])python3?\b/i.test(commandText) || !/(?:<<|-[\s"']*$)/m.test(commandText)) {
    return false;
  }
  const commandHasTaskSignals = /\b(?:assert|unittest|pytest|HeadlessTerminal|BaseTerminal|from\s+[\w.]+\s+import|import\s+[\w.]+)\b/.test(commandText);
  const commandHasTaskHarnessSignals = /(?:\b(?:subprocess\.check_call|subprocess\.run|test_outputs|filter\.py|out\.html)\b|\/app\/test_[\w.-]+\.py|\/app\/[\w.-]*test[\w.-]*\.py)/.test(commandText);
  if (!commandHasTaskSignals && !commandHasTaskHarnessSignals) {
    return false;
  }
  const okSignals = probe.match(/(?:^|[\s"'\\r\\n])OK(?:[\s:_-]|$)/gi)?.length ?? 0;
  const successSignals = /\b(?:assert(?:ion)?s?\s+passed|verification\s+passed|probe\s+passed|checks?\s+passed|success(?:ful)?|exit\s*code\s*0)\b/i.test(probe) ||
    /"?exitCode"?\s*:\s*0/i.test(probe);
  const behaviorSignals = /\b(?:ready|token|cat|ctrl-?c|interrupt|prompt|output|result|matches?|lines?|bytes?|file|filtered?|html|script|alert|refresh|computed?|parsed?|loaded?)\b/i.test(probe);
  return behaviorSignals && (okSignals >= 2 || successSignals);
}

function commandLooksLikeTaskShellVerifierCommand(commandText: string, probe: string): boolean {
  if (/\[omega truncated \d+ chars\]/i.test(commandText)) {
    return false;
  }
  const commandSignals = /(?:\/app\/test_[\w.-]+\.py|\/app\/[\w.-]*test[\w.-]*\.py|test_outputs|\/app\/filter\.py|filter\.py|out\.html)/i.test(commandText);
  if (!commandSignals) {
    return false;
  }
  const successSignals = /"?exitCode"?\s*:\s*0/i.test(probe) ||
    /\b(?:filtered?|verification\s+passed|checks?\s+passed|success(?:ful)?|tests?\s+passed)\b/i.test(probe);
  const behaviorSignals = /\b(?:filtered?|html|script|alert|refresh|output|result|matches?|file|computed?|parsed?|loaded?)\b/i.test(probe);
  return successSignals && behaviorSignals;
}

function commandLooksLikeCompiledTaskExecutionVerifierCommand(commandText: string, probe: string): boolean {
  const normalized = commandText.replace(/\s+/g, " ").trim();
  if (!/\b(?:gcc|g\+\+|clang|clang\+\+|cc|c\+\+)\b/i.test(normalized)) {
    return false;
  }
  if (!/(?:&&|;)\s*(?:\.\/|\/app\/)[A-Za-z0-9_.-]+(?:\s|$)/.test(normalized)) {
    return false;
  }
  const output = semanticFailureOutputText(probe);
  if (output.trim().length < 8) {
    return false;
  }
  return /\b(?:ckpt|vocab|model|asset|input|output|bytes?|tokens?|result|generated?|decoded?|encoded?)\b/i.test(probe);
}

function commandLooksLikeDirectExecutableAssetVerifierCommand(commandText: string, probe: string): boolean {
  if (!commandRunsLocalExecutable(commandText)) {
    return false;
  }
  return commandHasModelOrDataAssetSignal(probe);
}

function commandRunsLocalExecutable(commandText: string): boolean {
  const normalized = commandText.replace(/\s+/g, " ").trim();
  return /(?:^|(?:bash|sh)\s+-lc?\s+['"]|[;&|]\s*|timeout\s+\S+\s+)(?:\.\/|\/app\/)[A-Za-z0-9_.-]+(?:\s|$)/i.test(normalized);
}

function commandHasModelOrDataAssetSignal(probe: string): boolean {
  return /\b[\w.-]+\.(?:ckpt|bpe|bin|pt|pth|safetensors|gguf|onnx|jsonl|csv|tsv|txt|dat)\b/i.test(probe) ||
    /\b(?:gpt-?2|vocab|checkpoint|weights?|tokenizer|model|asset)\b/i.test(probe);
}

function commandOutputLooksLikeMaskedFailure(probe: string): boolean {
  return /\b(?:can't|cannot)\s+open\s+file\b/i.test(probe) ||
    /\bNo such file or directory\b/i.test(probe) ||
    /\bcannot access\b/i.test(probe) ||
    /\bcommand not found\b/i.test(probe) ||
    /\bNo module named\b/i.test(probe) ||
    /"?exitCode"?\s*:\s*[1-9]\d*/i.test(probe) ||
    /\b(?:exit|rc|status)\s*[:=]\s*[1-9]\d*\b/i.test(probe);
}

function controllerCommandFailed(command: TerminalBenchBridgeControllerCommandEvidence): boolean {
  return command.ok !== true || command.timedOut === true || (command.exitCode !== undefined && command.exitCode !== 0);
}

function formatCommandEvidenceForAddendum(command: TerminalBenchBridgeControllerCommandEvidence): string {
  const lines = [
    command.commandPreview !== undefined ? `command: ${command.commandPreview}` : `sha256: ${command.commandSha256}`,
    command.exitCode !== undefined ? `exitCode: ${command.exitCode}` : undefined,
    `timedOut: ${command.timedOut ? "true" : "false"}`,
    `ok: ${command.ok ? "true" : "false"}`,
    command.outputPreview !== undefined ? `outputPreview:\n${formatCommandOutputPreview(command)}` : undefined
  ].filter((line): line is string => line !== undefined);
  return lines.join("\n");
}

function formatCommandOutputPreview(command: Pick<TerminalBenchBridgeControllerCommandEvidence, "outputPreview">): string {
  const normalized = command.outputPreview?.replace(/\s+\n/g, "\n").trim();
  if (normalized === undefined || normalized.length === 0) {
    return "(no captured stdout/stderr preview)";
  }
  return normalized.length > 1200 ? `${normalized.slice(0, 1200)}\n[omega truncated ${normalized.length - 1200} chars]` : normalized;
}
