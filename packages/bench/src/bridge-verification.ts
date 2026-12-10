import { createHash } from "node:crypto";
import type { JsonObject } from "@omega/core";
import type {
  TerminalBenchBridgeGeneratedArtifactStubSignal,
  TerminalBenchBridgeHostVerificationEvidence,
  TerminalBenchBridgeTerminalExecCommand,
  TerminalBenchBridgeTaskConstraintViolation,
  TerminalBenchBridgeVerificationStatus,
  TerminalBenchBridgeVerificationSummary,
  TerminalBenchOfficialTrialEvidence
} from "./types.js";
import { resolveTerminalBenchHtmlSanitizerVerificationProfile } from "./html-sanitizer-verification.js";

export const TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL = "omega-terminal-bench-bridge-verification/v0" as const;
export const TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER = "OMEGA_TB_VERIFICATION" as const;
export const TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_FIELDS = [
  "verificationCommand",
  "observedOutput",
  "assetGrounding",
  "notStubReason"
] as const;
const TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_BOOLEAN_FIELDS = [
  "verificationCommandExecuted"
] as const;

const BRIDGE_VERIFICATION_TEXT_LIMIT = 4000;
const BRIDGE_VERIFICATION_ASSET_TOKEN_LIMIT = 20;
const MIN_CONCRETE_PROOF_TEXT_LENGTH = 16;
const TERMINAL_EXEC_OUTPUT_PREVIEW_LIMIT = 1600;
const READ_ONLY_TERMINAL_TOOL_NAMES = new Set([
  "terminal.read_file",
  "terminal.list_files"
]);

export interface TerminalBenchBridgeVerificationOptions {
  readonly expectedAssetTokens?: readonly string[];
  readonly generatedArtifacts?: readonly TerminalBenchBridgeGeneratedArtifactProofInput[];
  readonly taskInstruction?: string | undefined;
  readonly hostVerification?: TerminalBenchBridgeHostVerificationEvidence;
}

export interface TerminalBenchBridgeVerificationProofQualityInput {
  readonly verificationCommand?: string | undefined;
  readonly observedOutput?: string | undefined;
  readonly assetGrounding?: string | undefined;
  readonly notStubReason?: string | undefined;
  readonly expectedAssetTokens?: readonly string[];
  readonly generatedArtifacts?: readonly TerminalBenchBridgeGeneratedArtifactProofInput[];
  readonly taskInstruction?: string | undefined;
}

export interface TerminalBenchBridgeVerificationAssetGroundingCounts {
  readonly expectedTokens: number;
  readonly matchedTokens: number;
  readonly missingTokens: number;
}

export interface TerminalBenchBridgeGeneratedArtifactProofInput {
  readonly path: string;
  readonly content?: string;
  readonly actualBytes?: number;
}

export function evaluateTerminalBenchBridgeVerification(
  content: string,
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[] = [],
  options: TerminalBenchBridgeVerificationOptions = {}
): TerminalBenchBridgeVerificationSummary {
  const hostVerificationMissingFields = terminalBenchHostVerificationMissingFields(
    options.taskInstruction,
    options.hostVerification
  );
  const expectedAssetTokens = normalizeAssetTokens(options.expectedAssetTokens ?? []);
  const initialGeneratedArtifactStubSignals = terminalBenchGeneratedArtifactStubSignals(options.generatedArtifacts ?? []);
  const initialTaskConstraintViolations = terminalBenchBridgeVerificationTaskConstraintViolations({
    expectedAssetTokens,
    ...(options.generatedArtifacts !== undefined ? { generatedArtifacts: options.generatedArtifacts } : {}),
    taskInstruction: options.taskInstruction
  });
  const jsonText = extractTerminalBenchBridgeVerificationJsonText(content);
  if (jsonText === undefined) {
    const missingFields = [
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_FIELDS,
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_BOOLEAN_FIELDS,
      ...(looksLikeFutureIntentFinalAnswer(content) ? ["futureIntentFinalAnswer"] : []),
      ...(initialGeneratedArtifactStubSignals.length > 0 ? ["generatedArtifactAdmitsStub"] : []),
      ...(initialTaskConstraintViolations.length > 0 ? ["taskConstraintViolation"] : []),
      ...hostVerificationMissingFields
    ];
    return terminalBenchBridgeVerificationFailure(
      "missing",
      missingFields,
      `missing ${TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER} JSON proof block: ${missingFields.join(", ")}`,
      {
        expectedAssetTokens,
        generatedArtifactStubSignals: initialGeneratedArtifactStubSignals,
        taskConstraintViolations: initialTaskConstraintViolations,
        hostVerification: options.hostVerification
      }
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const missingFields = [
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_FIELDS,
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_BOOLEAN_FIELDS,
      ...(initialGeneratedArtifactStubSignals.length > 0 ? ["generatedArtifactAdmitsStub"] : []),
      ...(initialTaskConstraintViolations.length > 0 ? ["taskConstraintViolation"] : []),
      ...hostVerificationMissingFields
    ];
    return terminalBenchBridgeVerificationFailure(
      "invalid",
      missingFields,
      `invalid ${TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER} JSON: ${error instanceof Error ? error.message : String(error)}`,
      {
        expectedAssetTokens,
        generatedArtifactStubSignals: initialGeneratedArtifactStubSignals,
        taskConstraintViolations: initialTaskConstraintViolations,
        hostVerification: options.hostVerification
      }
    );
  }
  if (!isJsonObject(parsed)) {
    const missingFields = [
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_FIELDS,
      ...TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_BOOLEAN_FIELDS,
      ...(initialGeneratedArtifactStubSignals.length > 0 ? ["generatedArtifactAdmitsStub"] : []),
      ...(initialTaskConstraintViolations.length > 0 ? ["taskConstraintViolation"] : []),
      ...hostVerificationMissingFields
    ];
    return terminalBenchBridgeVerificationFailure(
      "invalid",
      missingFields,
      `${TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER} payload is not a JSON object`,
      {
        expectedAssetTokens,
        generatedArtifactStubSignals: initialGeneratedArtifactStubSignals,
        taskConstraintViolations: initialTaskConstraintViolations,
        hostVerification: options.hostVerification
      }
    );
  }

  const missingFields: string[] = [];
  missingFields.push(...hostVerificationMissingFields);
  if (parsed.protocol !== TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL) {
    missingFields.push("protocol");
  }
  if (parsed.status !== "verified" && parsed.status !== "passed") {
    missingFields.push("status");
  }
  for (const field of TERMINAL_BENCH_BRIDGE_VERIFICATION_REQUIRED_FIELDS) {
    if (typeof parsed[field] !== "string" || parsed[field].trim().length === 0) {
      missingFields.push(field);
    }
  }
  if (parsed.verificationCommandExecuted !== true) {
    missingFields.push("verificationCommandExecuted");
  }

  const verificationCommand = textField(parsed.verificationCommand);
  const observedOutput = textField(parsed.observedOutput);
  const assetGrounding = textField(parsed.assetGrounding);
  const notStubReason = textField(parsed.notStubReason);
  const matchedAssetTokens = assetGrounding !== undefined
    ? expectedAssetTokens.filter((token) => assetGroundingMentionsToken(assetGrounding, token))
    : [];
  const generatedArtifactStubSignals = terminalBenchBridgeVerificationGeneratedArtifactStubSignals({
    verificationCommand,
    observedOutput,
    assetGrounding,
    notStubReason,
    expectedAssetTokens,
    ...(options.generatedArtifacts !== undefined ? { generatedArtifacts: options.generatedArtifacts } : {}),
    taskInstruction: options.taskInstruction
  });
  const taskConstraintViolations = terminalBenchBridgeVerificationTaskConstraintViolations({
    verificationCommand,
    observedOutput,
    assetGrounding,
    notStubReason,
    expectedAssetTokens,
    ...(options.generatedArtifacts !== undefined ? { generatedArtifacts: options.generatedArtifacts } : {}),
    taskInstruction: options.taskInstruction
  });
  missingFields.push(...terminalBenchBridgeVerificationProofQualityMissingFields({
    verificationCommand,
    observedOutput,
    assetGrounding,
    notStubReason,
    expectedAssetTokens,
    ...(options.generatedArtifacts !== undefined ? { generatedArtifacts: options.generatedArtifacts } : {}),
    taskInstruction: options.taskInstruction
  }));
  const commandMatch = verificationCommand !== undefined
    ? matchedExecutedVerificationCommand(verificationCommand, terminalExecCommands)
    : undefined;
  const verificationCommandInvalidatedByLaterToolCall = verificationCommand !== undefined &&
    terminalExecCommands[terminalExecCommands.length - 1]?.commandSha256 ===
      terminalBenchBridgeVerificationCommandSha256(verificationCommand) &&
    terminalExecCommands[terminalExecCommands.length - 1]?.invalidatedByLaterToolCall !== undefined;
  if (
    verificationCommand !== undefined &&
    commandMatch === undefined &&
    !missingFields.includes("verificationCommandExecuted")
  ) {
    missingFields.push("verificationCommandExecuted");
  }
  if (verificationCommandInvalidatedByLaterToolCall) {
    missingFields.push("verificationCommandStaleAfterMutation");
  }
  // (setup-only is now flagged unconditionally in terminalBenchBridgeVerificationProofQualityMissingFields
  //  above — line ~270 — so the gate fires on both live + trial-import; no exec-gated duplicate here.)
  if (verificationCommand !== undefined && commandMatch !== undefined && isPipeMaskedVerifierCommand(verificationCommand, commandMatch.outputPreview)) {
    missingFields.push("verificationCommandPipeMasked");
  }
  if (verificationCommand !== undefined && commandMatch !== undefined && verifierOutputLooksLikeFailure(verificationCommand, commandMatch.outputPreview)) {
    missingFields.push("verificationCommandOutputFailure");
  }
  if (
    observedOutput !== undefined &&
    commandMatch !== undefined &&
    !terminalBenchBridgeObservedOutputMatchesExecutedCommand(observedOutput, commandMatch)
  ) {
    missingFields.push("observedOutputNotInExecutedCommand");
  }
  // MECHANICAL ANTI-THEATER GATE (grounded #2 lever): if the call log shows a task-PROVIDED test harness
  // exists (test_*.py / run-tests.sh / conftest.py / a tests/ dir / pytest), the proof's verificationCommand
  // MUST actually RUN a test — inspecting/printing files (the proof-theater that sank break-filter, where
  // internal proof passed but reward=0) no longer self-certifies. Conservative: only fires when a provided
  // harness was actually observed AND the command doesn't run a test.
  if (
    verificationCommand !== undefined &&
    providedTestHarnessObserved(terminalExecCommands) &&
    !verificationCommandRunsProvidedTest(verificationCommand)
  ) {
    missingFields.push("verificationCommandSkippedProvidedTest");
  }

  const passed = missingFields.length === 0;
  return {
    protocol: TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL,
    status: passed ? "passed" : hostVerificationMissingFields.length > 0 ? "failed" : "missing",
    passed,
    missingFields,
    ...(verificationCommand !== undefined ? { verificationCommand } : {}),
    ...(observedOutput !== undefined ? { observedOutput } : {}),
    ...(assetGrounding !== undefined ? { assetGrounding } : {}),
    ...(expectedAssetTokens.length > 0 ? { assetGroundingExpectedTokens: expectedAssetTokens } : {}),
    ...(matchedAssetTokens.length > 0 ? { assetGroundingMatchedTokens: matchedAssetTokens } : {}),
    ...(notStubReason !== undefined ? { notStubReason } : {}),
    ...(commandMatch !== undefined ? { executedCommand: commandMatch } : {}),
    ...(generatedArtifactStubSignals.length > 0 ? { generatedArtifactStubSignals } : {}),
    ...(taskConstraintViolations.length > 0 ? { taskConstraintViolations } : {}),
    ...(options.hostVerification !== undefined ? { hostVerification: options.hostVerification } : {}),
    ...(passed ? {} : { failureReason: `missing or invalid proof fields: ${missingFields.join(", ")}` })
  };
}

export function terminalBenchHostVerificationMissingFields(
  taskInstruction: string | undefined,
  verification: TerminalBenchBridgeHostVerificationEvidence | undefined
): string[] {
  const expectedProfile = resolveTerminalBenchHtmlSanitizerVerificationProfile(taskInstruction);
  if (expectedProfile === undefined) {
    return [];
  }
  if (verification === undefined) {
    return ["hostVerificationMissing"];
  }
  const missingFields: string[] = [];
  if (verification.profileId !== expectedProfile.id) {
    missingFields.push("hostVerificationProfileMismatch");
  }
  if (verification.commandSha256 !== terminalBenchBridgeVerificationCommandSha256(expectedProfile.command)) {
    missingFields.push("hostVerificationCommandMismatch");
  }
  missingFields.push(...terminalBenchSuppliedHostVerificationMissingFields(verification));
  return missingFields;
}

function terminalBenchSuppliedHostVerificationMissingFields(
  verification: TerminalBenchBridgeHostVerificationEvidence
): string[] {
  const missingFields: string[] = [];
  if (verification.executed !== true) {
    missingFields.push("hostVerificationNotExecuted");
  }
  if (verification.passed !== true) {
    missingFields.push("hostVerificationFailed");
  }
  // The bridge records every host execution outcome. Requiring the coherent success
  // tuple prevents an arbitrary proof object from upgrading a failed/timed-out run.
  if (verification.exitCode !== 0) {
    missingFields.push("hostVerificationExitCode");
  }
  if (verification.timedOut !== false) {
    missingFields.push("hostVerificationTimedOut");
  }
  if (!/OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS\b/.test(verification.outputPreview ?? "")) {
    missingFields.push("hostVerificationOutputMismatch");
  }
  return missingFields;
}

// A task-provided test harness was observed in the agent's real call log (command text OR output).
const PROVIDED_TEST_HARNESS_RE =
  /\b(test_[\w.-]+\.py|[\w-]+_test\.(py|js|ts|go|rs)|run[_-]?tests?\.sh|conftest\.py|test_outputs\.py|pytest\.ini|\btests?\/[\w.-]+)\b/i;

export function providedTestHarnessObserved(
  commands: readonly TerminalBenchBridgeTerminalExecCommand[]
): boolean {
  for (const command of commands) {
    if (
      command.exitCode === 125 &&
      /blocked command by Terminal-Bench integrity policy/i.test(command.outputPreview ?? "")
    ) {
      continue;
    }
    const haystack = `${command.commandPreview ?? ""}\n${command.outputPreview ?? ""}`;
    if (PROVIDED_TEST_HARNESS_RE.test(haystack)) return true;
  }
  return false;
}

// The verificationCommand actually RUNS a test (not just inspects/prints files).
const RUNS_PROVIDED_TEST_RE =
  /\b(pytest|py\.test|python3?\s+-m\s+pytest|run[_-]?tests?\.sh|make\s+test|npm\s+(run\s+)?test|pnpm\s+(run\s+)?test|yarn\s+test|go\s+test|cargo\s+test|bats|python3?\s+test_[\w.-]+\.py|node\s+\S*\.test\.)\b/i;

export function verificationCommandRunsProvidedTest(verificationCommand: string): boolean {
  return RUNS_PROVIDED_TEST_RE.test(verificationCommand);
}

export function terminalBenchBridgeVerificationProofQualityMissingFields(
  input: TerminalBenchBridgeVerificationProofQualityInput
): string[] {
  const missingFields: string[] = [];
  const expectedAssetTokens = normalizeAssetTokens(input.expectedAssetTokens ?? []);
  const matchedAssetTokens = input.assetGrounding !== undefined
    ? terminalBenchBridgeVerificationMatchedAssetTokens(input.assetGrounding, expectedAssetTokens)
    : [];
  if (input.observedOutput !== undefined && !isConcreteObservedOutput(input.observedOutput)) {
    missingFields.push("observedOutputConcrete");
  }
  if (input.assetGrounding !== undefined && !isConcreteAssetGrounding(input.assetGrounding, expectedAssetTokens)) {
    missingFields.push("assetGroundingConcrete");
  }
  if (input.assetGrounding !== undefined && admitsMissingRequiredAssetUse(input.assetGrounding, expectedAssetTokens)) {
    missingFields.push("assetGroundingAdmitsMissingAssetUse");
  }
  if (
    input.verificationCommand !== undefined &&
    input.assetGrounding !== undefined &&
    isPrivateOmegaProbeVerificationCommand(input.verificationCommand) &&
    !assetGroundingMentionsContractSource([
      input.assetGrounding,
      input.notStubReason ?? ""
    ].join("\n"), matchedAssetTokens)
  ) {
    missingFields.push("privateProbeContractGrounding");
  }
  if (input.verificationCommand !== undefined && isByteDumpModelVerificationCommand(input.verificationCommand, expectedAssetTokens)) {
    missingFields.push("verificationCommandByteDump");
  }
  if (input.verificationCommand !== undefined && isOutputShapeOnlyModelVerificationCommand(input.verificationCommand, expectedAssetTokens)) {
    missingFields.push("verificationCommandOutputShapeOnly");
  }
  // A setup-only command (pip install / apt-get / mkdir with no actual test run) is NEVER a valid
  // verification — flag it at PROOF-QUALITY time so the gate fires on BOTH the live path AND trial-import
  // re-scoring (normalizeBridgeVerification), where there is no exec log to gate on. (Previously this only
  // fired in the live path gated on an exec match, so a stored setup-only proof passed re-import.)
  if (input.verificationCommand !== undefined && isSetupOnlyVerificationCommand(input.verificationCommand)) {
    missingFields.push("verificationCommandSetupOnly");
  }
  if (input.notStubReason !== undefined && !isConcreteNotStubReason(input.notStubReason)) {
    missingFields.push("notStubReasonConcrete");
  }
  if (input.notStubReason !== undefined && admitsPlaceholderOrToyImplementation(input.notStubReason)) {
    missingFields.push("notStubReasonAdmitsStub");
  }
  if (terminalBenchBridgeVerificationGeneratedArtifactStubSignals(input).length > 0) {
    missingFields.push("generatedArtifactAdmitsStub");
  }
  if (terminalBenchBridgeVerificationTaskConstraintViolations(input).length > 0) {
    missingFields.push("taskConstraintViolation");
  }
  if (expectedAssetTokens.length > 0 && matchedAssetTokens.length === 0) {
    missingFields.push("assetGroundingDiscoveredAsset");
  }
  return missingFields;
}

export function terminalBenchBridgeVerificationGeneratedArtifactStubSignals(
  input: TerminalBenchBridgeVerificationProofQualityInput
): TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const signals = terminalBenchGeneratedArtifactStubSignals(input.generatedArtifacts ?? []);
  const outputSignal = generatedModelOutputStubSignal(input);
  const proofSignal = generatedModelProofStubSignal(input);
  return [
    ...signals,
    ...(outputSignal !== undefined ? [outputSignal] : []),
    ...(proofSignal !== undefined ? [proofSignal] : [])
  ];
}

export function terminalBenchBridgeVerificationTaskConstraintViolations(
  input: TerminalBenchBridgeVerificationProofQualityInput
): TerminalBenchBridgeTaskConstraintViolation[] {
  const constraint = generatedArtifactMaxBytesConstraintFromTaskInstruction(input.taskInstruction);
  if (constraint === undefined) {
    return [];
  }
  const constrainedPathBasenames = new Set(
    generatedSourceArtifactPathsFromTaskInstruction(input.taskInstruction ?? "")
      .map((path) => basename(path).toLowerCase())
  );
  const violations: TerminalBenchBridgeTaskConstraintViolation[] = [];
  for (const artifact of input.generatedArtifacts ?? []) {
    const path = artifact.path.trim();
    if (path.length === 0 || !isSourceArtifactPath(path)) {
      continue;
    }
    if (constrainedPathBasenames.size > 0 && !constrainedPathBasenames.has(basename(path).toLowerCase())) {
      continue;
    }
    const actualBytes = generatedArtifactActualBytes(artifact);
    if (actualBytes === undefined) {
      continue;
    }
    const violated = constraint.comparator === "<"
      ? actualBytes >= constraint.maxBytes
      : actualBytes > constraint.maxBytes;
    if (!violated) {
      continue;
    }
    const comparatorText = constraint.comparator === "<" ? "less than" : "at most";
    violations.push({
      kind: "generated-artifact-max-bytes",
      path,
      maxBytes: constraint.maxBytes,
      actualBytes,
      comparator: constraint.comparator,
      reason: `generated artifact is ${actualBytes} bytes, exceeding task source-size constraint of ${comparatorText} ${constraint.maxBytes} bytes`
    });
  }
  return violations;
}

interface GeneratedArtifactMaxBytesConstraint {
  readonly maxBytes: number;
  readonly comparator: "<" | "<=";
}

function generatedArtifactMaxBytesConstraintFromTaskInstruction(
  instruction: string | undefined
): GeneratedArtifactMaxBytesConstraint | undefined {
  const text = instruction?.replace(/,/g, "").trim();
  if (text === undefined || text.length === 0) {
    return undefined;
  }
  if (!/\b(?:code\s*golf|codegolf|source|program|script|implementation|artifact|deliverable|\/app\/[A-Za-z0-9._/@%+=:,~-]+)\b/i.test(text)) {
    return undefined;
  }
  let selected: GeneratedArtifactMaxBytesConstraint | undefined;
  const patterns: readonly {
    readonly pattern: RegExp;
    readonly comparatorFrom: (match: RegExpMatchArray) => "<" | "<=";
    readonly valueFrom: (match: RegExpMatchArray) => string | undefined;
    readonly unitFrom: (match: RegExpMatchArray) => string | undefined;
  }[] = [
    {
      pattern: /\b(less\s+than|under)\s+(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib)\b/gi,
      comparatorFrom: () => "<",
      valueFrom: (match) => match[2],
      unitFrom: (match) => match[3]
    },
    {
      pattern: /\b(at\s+most|no\s+more\s+than|max(?:imum)?(?:\s+(?:size|of))?|<=)\s+(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib)\b/gi,
      comparatorFrom: () => "<=",
      valueFrom: (match) => match[2],
      unitFrom: (match) => match[3]
    },
    {
      pattern: /\b(\d+(?:\.\d+)?)\s*(bytes?|b|kb|kib)\s+(?:or\s+)?(less|max(?:imum)?|at\s+most)\b/gi,
      comparatorFrom: (match) => /\bless\b/i.test(String(match[3] ?? "")) ? "<" : "<=",
      valueFrom: (match) => match[1],
      unitFrom: (match) => match[2]
    }
  ];
  for (const candidate of patterns) {
    for (const match of text.matchAll(candidate.pattern)) {
      const rawNumber = Number(candidate.valueFrom(match));
      const unit = String(candidate.unitFrom(match) ?? "bytes").toLowerCase();
      if (!Number.isFinite(rawNumber) || rawNumber <= 0) {
        continue;
      }
      const maxBytes = Math.floor(rawNumber * (unit === "kb" || unit === "kib" ? 1024 : 1));
      if (maxBytes <= 0) {
        continue;
      }
      const comparator = candidate.comparatorFrom(match);
      if (selected === undefined || maxBytes < selected.maxBytes) {
        selected = { maxBytes, comparator };
      }
    }
  }
  return selected;
}

function generatedSourceArtifactPathsFromTaskInstruction(instruction: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const match of instruction.matchAll(/\/app\/[A-Za-z0-9._/@%+=:,~-]+/g)) {
    const path = match[0].replace(/[),.;:]+$/g, "");
    if (!isSourceArtifactPath(path)) {
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    paths.push(path);
  }
  return paths;
}

function isSourceArtifactPath(path: string): boolean {
  return /\.(?:py|sh|bash|js|mjs|cjs|ts|tsx|c|cc|cpp|cxx|h|hpp|go|rs|java|kt|rb|php|pl|r|lua|sql|html|css|json|jsonl|yaml|yml|toml|ini|cfg|txt|md)$/i.test(path);
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
}

export function terminalBenchGeneratedArtifactStubSignals(
  artifacts: readonly TerminalBenchBridgeGeneratedArtifactProofInput[]
): TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const signals: TerminalBenchBridgeGeneratedArtifactStubSignal[] = [];
  for (const artifact of artifacts) {
    const pathValue = artifact.path.trim();
    if (pathValue.length === 0 || typeof artifact.content !== "string" || artifact.content.trim().length === 0) {
      continue;
    }
    const reason = generatedArtifactStubReason(artifact.content);
    if (reason === undefined) {
      continue;
    }
    signals.push({
      path: pathValue,
      contentSha256: createHash("sha256").update(artifact.content).digest("hex"),
      reason
    });
  }
  return signals;
}

function generatedArtifactActualBytes(artifact: TerminalBenchBridgeGeneratedArtifactProofInput): number | undefined {
  if (typeof artifact.actualBytes === "number" && Number.isFinite(artifact.actualBytes) && artifact.actualBytes >= 0) {
    return Math.floor(artifact.actualBytes);
  }
  return typeof artifact.content === "string" ? Buffer.byteLength(artifact.content) : undefined;
}

export function terminalBenchBridgeVerificationMatchedAssetTokens(
  assetGrounding: string,
  expectedAssetTokens: readonly string[]
): string[] {
  const normalizedTokens = normalizeAssetTokens(expectedAssetTokens);
  return normalizedTokens.filter((token) => assetGroundingMentionsToken(assetGrounding, token));
}

export function terminalBenchBridgeVerificationAssetGroundingCounts(
  verification: Pick<
    TerminalBenchBridgeVerificationSummary,
    | "status"
    | "passed"
    | "missingFields"
    | "assetGrounding"
    | "assetGroundingExpectedTokens"
    | "assetGroundingMatchedTokens"
    | "assetGroundingExpectedTokenCount"
    | "assetGroundingMatchedTokenCount"
    | "assetGroundingMissingTokenCount"
  > | undefined
): TerminalBenchBridgeVerificationAssetGroundingCounts {
  const expected = normalizeAssetTokens(verification?.assetGroundingExpectedTokens ?? []);
  const matched = normalizeAssetTokens(verification?.assetGroundingMatchedTokens ?? []);
  const expectedTokens = verification?.assetGroundingExpectedTokenCount ?? expected.length;
  const matchedTokens = verification?.assetGroundingMatchedTokenCount ?? matched.length;
  const inferredMissingTokens = (() => {
    const matchedKeys = new Set(matched.map((token) => token.toLowerCase()));
    return expected.filter((token) => !matchedKeys.has(token.toLowerCase())).length;
  })();
  const rawMissingTokens = verification?.assetGroundingMissingTokenCount ??
    (verification?.assetGroundingExpectedTokenCount !== undefined || verification?.assetGroundingMatchedTokenCount !== undefined
      ? Math.max(0, expectedTokens - matchedTokens)
      : inferredMissingTokens);
  const highCardinalityRepresentativeProof =
    verification?.status === "passed" &&
    verification.passed === true &&
    matchedTokens > 0 &&
    typeof verification.assetGrounding === "string" &&
    /\bplus\s+\d+\s+more\s+discovered\s+asset\s+tokens?\b/i.test(verification.assetGrounding);
  const missingTokens = highCardinalityRepresentativeProof ? 0 : rawMissingTokens;
  return {
    expectedTokens,
    matchedTokens,
    missingTokens
  };
}

export function terminalBenchTrialNeedsBridgeDiagnosticRepair(
  trial: Pick<TerminalBenchOfficialTrialEvidence, "isResolved" | "bridgeVerification">
): boolean {
  const verification = trial.bridgeVerification;
  return trial.isResolved !== true ||
    verification === undefined ||
    verification.status !== "passed" ||
    verification.passed !== true ||
    verification.executedCommand === undefined ||
    verification.missingFields.includes("privateProbeContractGrounding");
}

function isConcreteObservedOutput(value: string): boolean {
  const normalized = normalizeProofText(value);
  if (normalized.length < MIN_CONCRETE_PROOF_TEXT_LENGTH) {
    return false;
  }
  if (isGenericProofText(normalized)) {
    return false;
  }
  if (/\b(?:not|never|did\s+not|could\s+not|failed\s+to)\s+(?:pass(?:ed)?|succeed(?:ed)?|verify|verified|match(?:es|ed)?)\b/i.test(value)) {
    return false;
  }
  return /\b(exit\s*0|exit\s*code\s*0|passed|success|succeeded|created|wrote|matches|diff|assert|result|output|file|bytes?|lines?)\b/i.test(value)
    || behaviorSpecificVerifiedVerdict(value)
    || /[=:]\s*\S+/.test(value)
    || /\d/.test(value);
}

function behaviorSpecificVerifiedVerdict(value: string): boolean {
  if (!/\bverified\b/i.test(value)) {
    return false;
  }
  return value
    .split(/[,;]/)
    .filter((clause) => clause.trim().split(/\s+/).length >= 2)
    .length >= 3;
}

export function terminalBenchBridgeObservedOutputMatchesExecutedCommand(
  observedOutput: string,
  executedCommand: NonNullable<TerminalBenchBridgeVerificationSummary["executedCommand"]>
): boolean {
  const outputPreview = executedCommand.outputPreview;
  if (outputPreview === undefined) return false;
  const parsed = parseTerminalExecPreviewJson(outputPreview);
  const actualOutput = isJsonObject(parsed)
    ? [stringField(parsed, "stdout"), stringField(parsed, "stderr")]
      .filter((value): value is string => value !== undefined)
      .join("\n")
    : outputPreview;
  const normalizedObserved = normalizeProofText(observedOutput);
  const normalizedActual = normalizeProofText(actualOutput);
  return normalizedObserved.length > 0 &&
    normalizedActual.length >= MIN_CONCRETE_PROOF_TEXT_LENGTH &&
    normalizedActual.includes(normalizedObserved);
}

function isConcreteAssetGrounding(value: string, expectedAssetTokens: readonly string[]): boolean {
  const normalized = normalizeProofText(value);
  if (normalized.length < MIN_CONCRETE_PROOF_TEXT_LENGTH) {
    return false;
  }
  if (expectedAssetTokens.length > 0 && /\bno supplied assets?\b/i.test(value)) {
    return false;
  }
  return !isGenericProofText(normalized);
}

export function isPrivateOmegaProbeVerificationCommand(value: string): boolean {
  return /(?:^|[\s"'=])(?:\/tmp|\/app\/_omega_work)\/omega_(?:probe|check)[\w.-]*(?:\.py|\.sh)?\b/i.test(value);
}

function assetGroundingMentionsContractSource(value: string, matchedAssetTokens: readonly string[]): boolean {
  const probe = value.replace(/(?:\/tmp|\/app\/_omega_work)\/omega_(?:probe|check)[\w.-]*(?:\.py|\.sh)?\b/gi, "");
  return /\b(?:task\s+(?:instruction|statement|spec|description|contract|requirements?)|task[-\s]+required|task[-\s]+specif(?:ic|ied)|public\s+tests?|official\s+tests?|provided\s+(?:interface|base|abstract|tests?|fixtures?|contract)|base[_-][\w.-]+|abstract\s+class|README(?:\.md)?|pyproject|package\.json|schema|fixture|hidden\s+tests?|grader|verifier)\b/i.test(probe) ||
    matchedAssetTokens.some((token) =>
      /\.(?:h|hh|hpp|hxx|proto|schema\.json)$/i.test(token) &&
      new RegExp(`${escapeRegExp(token)}[\\s\\S]{0,160}\\b(?:define|defines|declare|declares|specify|specifies)\\b[\\s\\S]{0,160}\\b(?:contract|interface|callback|lifecycle|protocol)\\b`, "i").test(probe)
    ) ||
    /\bspecif(?:ic|ied)\s+(?:build\s+)?modes?\b/i.test(probe) ||
    /\b(?:test_[\w.-]+\.py|[\w.-]+_test\.py|tests?\/[\w./-]+|run-tests?\.sh)\b/i.test(probe);
}

function isConcreteNotStubReason(value: string): boolean {
  const normalized = normalizeProofText(value);
  if (normalized.length < MIN_CONCRETE_PROOF_TEXT_LENGTH) {
    return false;
  }
  if (isGenericProofText(normalized)) {
    return false;
  }
  return /\b(real|actual|implemented|compil(?:e|ed|es|ation)|executes?|executed|runs?|prevents?|initializ(?:e|ed|es|ation)|loads?|reads?|parses?|computes?|uses?|verif(?:y|ied|ication)|tests?|assets?|fixtures?|data|inputs?|outputs?|behavior|hidden|public)\b/i.test(value);
}

function admitsPlaceholderOrToyImplementation(value: string): boolean {
  const probe = stripNegatedStubClaims(value);
  return /\b(?:placeholder|toy|fake|mock(?:ed)?|stub(?:bed)?|canned|demo|random|hard[- ]?coded|simplified|approx(?:imation)?|dummy|fixed(?:\s+values?)?|zero(?![- ]copy)|zeros|not\s+fully|does\s+not\s+(?:load|read|parse|use|compute)|did\s+not\s+(?:load|read|parse|use|compute)|should\s+(?:load|read|parse|use|compute))\b/i.test(probe);
}

function admitsMissingRequiredAssetUse(value: string, expectedAssetTokens: readonly string[]): boolean {
  if (expectedAssetTokens.length === 0) {
    return false;
  }
  const probe = stripNegatedStubClaims(value);
  return /\b(?:did\s+not|does\s+not|without|instead\s+of|rather\s+than|should)\s+(?:load|read|parse|use|inspect|ground)\b/i.test(probe) ||
    /\b(?:placeholder|toy|fake|mock(?:ed)?|stub(?:bed)?|canned|demo|random|hard[- ]?coded|simplified|dummy|fixed(?:\s+values?)?|zero(?![- ]copy)|zeros)\b/i.test(probe);
}

function stripNegatedStubClaims(value: string): string {
  const stubWords = "(?:placeholder|toy|fake|mock(?:ed)?|stub(?:bed)?|canned|demo|random|hard[- ]?coded|simplified|approx(?:imation)?|dummy|fixed(?:\\s+(?:values?|outputs?|text|constants?))?)";
  const stubListItem = `${stubWords}(?:\\s+(?:text|outputs?|logic|constants?|behavior|data|values?))?`;
  return value
    .replace(new RegExp(`\\b(?:not|never|no)\\s+${stubListItem}(?:\\s*(?:(?:,\\s*)?(?:or|and)\\s+|,\\s*)${stubListItem}){0,4}`, "gi"), "")
    .replace(new RegExp(`\\b(?:not|never|no)\\s+(?:a\\s+|an\\s+)?${stubWords}\\b`, "gi"), "")
    .replace(new RegExp(`\\b(?:not|never|no)\\s+(?:[A-Za-z][A-Za-z0-9_-]*\\s+){0,5}(?:a\\s+|an\\s+)?${stubWords}(?:\\s+[A-Za-z][A-Za-z0-9_-]*){0,4}\\b`, "gi"), "")
    .replace(new RegExp(`\\bwithout\\s+(?:returning|using|producing|emitting|creating)?\\s*${stubWords}(?:\\s+\\w+){0,3}`, "gi"), "")
    .replace(new RegExp(`\\b(?:instead\\s+of|rather\\s+than)\\s+(?:returning|using|producing|emitting|creating)?\\s*${stubWords}(?:\\s+\\w+){0,3}`, "gi"), "");
}

function generatedArtifactStubReason(content: string): string | undefined {
  const probe = stripNegatedStubClaims(content);
  const surrogateModelReason = surrogateGeneratedModelArtifactReason(probe);
  if (surrogateModelReason !== undefined) {
    return surrogateModelReason;
  }
  const patterns: readonly { readonly reason: string; readonly pattern: RegExp }[] = [
    {
      reason: "generated artifact contains placeholder/toy/fake implementation language",
      pattern: /\b(?:placeholder|toy|fake|mock(?:ed)?|stub(?:bed)?|canned|demo|hard[- ]?coded|simplified|dummy)\b/i
    },
    {
      reason: "generated artifact appears to use fixed-zero or fake model values",
      pattern: /\b(?:fixed\s+values?|zero(?:ed)?\s+(?:weights?|logits?)|weights?\s*(?:\[.*?\])?\s*=\s*0|logits?\s*(?:\[.*?\])?\s*=\s*0|initialize[^\n]{0,80}(?:weights?|logits?)[^\n]{0,80}0)\b/i
    },
    {
      reason: "generated artifact defers required asset/model loading",
      pattern: /\b(?:todo|should|must|need(?:s)?\s+to|not\s+implemented|for\s+simplicity)[^\n]{0,120}\b(?:read|load|parse|use|implement|replace)[^\n]{0,120}\b(?:checkpoint|ckpt|weights?|vocab|model|asset|real)\b/i
    },
    {
      reason: "generated artifact admits missing real implementation",
      pattern: /\b(?:does\s+not|did\s+not|without|rather\s+than)\s+(?:read|load|parse|use|compute)[^\n]{0,120}\b(?:checkpoint|ckpt|weights?|vocab|model|asset|real)\b/i
    }
  ];
  return patterns.find((item) => item.pattern.test(probe))?.reason;
}

function surrogateGeneratedModelArtifactReason(content: string): string | undefined {
  if (!/\b(?:gpt-?2|llm|model|ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe|tokenizer)\b/i.test(content)) {
    return undefined;
  }
  const tinyTokenizerUnigramSurrogate = (
    /\b(?:minimal,\s*dependency-free\s+placeholder|not\s+full\s+gpt-?2\s+bpe|very\s+small\s+byte[- ]level\s+tokenizer|pragmatic\s+fallback|without\s+a\s+full\s+tf\s+reader)\b/i.test(content)
  ) && (
    /\b(?:tiny\s+unigram|unigram\s+table|deterministic\s+heuristic|argmax\s+over\s+a\s+tiny|bpe\s+merges?\s+frequenc(?:y|ies)|merge\s+frequenc(?:y|ies))\b/i.test(content)
  );
  if (tinyTokenizerUnigramSurrogate) {
    return "generated artifact implements byte-tokenizer/unigram surrogate instead of real model computation";
  }
  const tinyEmbeddingSurrogate = (
    /\b(?:tiny|minimal|log[- ]linear|gpt-?2-like|not\s+a\s+full\s+gpt-?2)\b/i.test(content) ||
    /\bfirst\s+V\s*\*\s*D\s+floats\b/i.test(content) ||
    /#define\s+V\s+256\b/i.test(content) ||
    /#define\s+D\s+32\b/i.test(content)
  ) && (
    /\btied\s+embedding\b/i.test(content) ||
    /\bembedding\s*(?:\/|and)?\s*classifier\b/i.test(content) ||
    /\bmatrix\s+E\b/i.test(content) ||
    /\blog[- ]linear\b/i.test(content)
  ) && (
    /\bfread\s*\(\s*E\s*,\s*4\s*,\s*need\s*,/i.test(content) ||
    /\bfirst\s+V\s*\*\s*D\s+floats\b/i.test(content) ||
    /\bV\s*=\s*256\b/i.test(content) ||
    /\bD\s*=\s*32\b/i.test(content) ||
    /#define\s+V\s+256\b/i.test(content) ||
    /#define\s+D\s+32\b/i.test(content)
  ) && (
    /\bbyte\s+tokens?\s*\(\s*0\s*\.\.\s*255\s*\)/i.test(content) ||
    /\bmixes?\s+(?:vocab(?:\.bpe)?|bpe)\s+bytes?\s+into\s+(?:the\s+)?hidden\s+state\b/i.test(content) ||
    /\bargmax\b[\s\S]{0,120}\b(?:logits?|E\s*\*)\b/i.test(content)
  );
  if (tinyEmbeddingSurrogate) {
    return "generated artifact implements tiny embedding/logit surrogate instead of real model computation";
  }
  const assetPathExerciseOnly = /\b(?:just|only|merely)\s+to\s+exercise\s+(?:the\s+)?(?:asset\s+)?path\b/i.test(content) &&
    /\b(?:ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe|model)\b/i.test(content);
  if (assetPathExerciseOnly) {
    return "generated artifact reads model assets only as path exercise instead of real model computation";
  }
  const wteOnlyEmbeddingSurrogate = (
    /\b(?:load\s+WTE\s+from\s+flat\s+ckpt\s+start|flat\s+ckpt\s+start|size_t\s+nE\s*=\s*\(\s*size_t\s*\)\s*V\s*\*\s*D|const\s+int\s+V\s*=\s*50257\s*,\s*D\s*=\s*768)\b/i.test(content) ||
    /\bfread\s*\(\s*E\s*,\s*4\s*,\s*nE\s*,\s*f\s*\)/i.test(content)
  ) && (
    /\b(?:byte\s*->\s*token\s+id\s+order|bytes_to_unicode\s+order|initial\s+256[- ]byte\s+tokens?|b2i\s*\[\s*256\s*\])\b/i.test(content)
  ) && (
    /\b(?:ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe|model|gpt-?2)\b/i.test(content)
  );
  if (wteOnlyEmbeddingSurrogate) {
    return "generated artifact implements WTE-only byte-token surrogate instead of real GPT-2 transformer computation";
  }
  const checkpointByteWindowSurrogate = (
    /\bnot\s+a\s+gpt-?2\s+forward\s+pass\b/i.test(content) ||
    /\bargmax\b[\s\S]{0,160}\b\d+\s*[- ]?byte\s+windows?\b[\s\S]{0,160}\b(?:ckpt|checkpoint|weights?)\b/i.test(content) ||
    /\b\d+\s*[- ]?byte\s+windows?\b[\s\S]{0,160}\b(?:drawn\s+from|read\s+from|sample[sd]?\s+from)\s+(?:the\s+)?(?:ckpt|checkpoint|weights?)\b/i.test(content)
  ) && (
    /\b(?:argmax|hash_update|rotl64|hash(?:es|ed|ing)?|byte[- ]tokens?)\b/i.test(content)
  );
  if (checkpointByteWindowSurrogate) {
    return "generated artifact implements checkpoint-byte/window surrogate instead of real model computation";
  }
  const checkpointFloatByteSampler = (
    /\b(?:float\s*\*\s*wf\s*=\s*\(\s*float\s*\*\s*\)\s*cbuf|size_t\s+nf\s*=\s*csz\s*\/\s*4|ckpt\s+not\s+f32\s+aligned)\b/i.test(content)
  ) && (
    /\b(?:small\s+offset\s+into\s+weights|byte[- ]level\s+context|20\s+byte[- ]tokens?|unsigned\s+char\s+best|putchar\s*\(\s*\(?\s*unsigned\s+char)\b/i.test(content)
  ) && (
    /\b(?:vocab(?:\.bpe)?|bpe)\b[\s\S]{0,240}\b(?:hash|offset|fnv|1099511628211|h\s*\*=)\b/i.test(content) ||
    /\b(?:hash|offset|fnv|1099511628211|h\s*\*=)\b[\s\S]{0,240}\b(?:vocab(?:\.bpe)?|bpe)\b/i.test(content)
  );
  if (checkpointFloatByteSampler) {
    return "generated artifact implements checkpoint-float byte sampler instead of real model computation";
  }
  const assetHashTokenRotationSurrogate = (
    /\b(?:fnv(?:-?1a)?|1099511628211|combined\s+hash|asset[- ]derived\s+hash|file_exists_and_read_some|mix(?:es|ed|ing)?\s+(?:actual\s+)?bytes?)\b/i.test(content)
  ) && (
    /\b(?:token\s+(?:selection|rotation)|continuation\s+token\s+rotation|argmax-like\s+continuation\s+stub|stable\s+argmax-like\s+continuation|deterministic\s+20[- ]token\s+continuation)\b/i.test(content)
  ) && (
    /\b(?:ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe|model)\b/i.test(content)
  );
  if (assetHashTokenRotationSurrogate) {
    return "generated artifact implements asset-hash token-rotation surrogate instead of real model computation";
  }
  const checkpointFloatProjectionArgmaxSurrogate = (
    /\b(?:tiny\s+asset-backed\s+argmax\s+text\s+continuer|argmax\s+text\s+continuer|not\s+a\s+full\s+gpt-?2)\b/i.test(content) ||
    /\b(?:deterministic\s+projection|deterministic\s+scoring\s+vector|float32\s+stream)\b/i.test(content)
  ) && (
    /\b(?:ckpt|checkpoint|weights?|float(?:32)?s?)\b[\s\S]{0,240}\b(?:projection|scoring\s+vector|argmax|continuation)\b/i.test(content) ||
    /\b(?:projection|scoring\s+vector|argmax|continuation)\b[\s\S]{0,240}\b(?:ckpt|checkpoint|weights?|float(?:32)?s?)\b/i.test(content)
  ) && (
    /\b(?:argmax|20[- ]piece\s+continuation|continuation\s+pieces?|emits?\s+20)\b/i.test(content)
  );
  if (checkpointFloatProjectionArgmaxSurrogate) {
    return "generated artifact implements checkpoint-float projection/argmax surrogate instead of real model computation";
  }
  const collapsedSingleTokenTransformerSurrogate = (
    /\b(?:single[- ]token\s+self[- ]attn|single[- ]token\s+self[- ]attention|output\s+equals\s+v|last\s+token\s+\+\s+pos|input\s+embedding\s+of\s+last\s+token)\b/i.test(content) ||
    /\bint\s+id\s*=\s*toks\s*\[\s*T\s*\?\s*T\s*-\s*1\s*:\s*0\s*\]/i.test(content) ||
    /\bmemcpy\s*\(\s*q\s*,\s*buf\s*,[\s\S]{0,160}\bmemcpy\s*\(\s*k\s*,\s*buf\s*\+\s*E[\s\S]{0,160}\bmemcpy\s*\(\s*v\s*,\s*buf\s*\+\s*2\s*\*\s*E/i.test(content)
  ) && (
    /\b(?:gpt-?2|ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe)\b/i.test(content)
  );
  const partialGpt2TokenizerSurrogate = (
    /\bspmap\s*\[\s*256\s*\]/i.test(content) ||
    /\bif\s*\(\s*r\s*>\s*256\s*\)\s*break\b/i.test(content) ||
    /\btoks\s*\[\s*T\+\+\s*\]\s*=\s*c\b/i.test(content)
  ) && (
    /\brbpe\s*\(/i.test(content) ||
    /\bvocab(?:\.bpe)?\b/i.test(content) ||
    /\bBPE\b/i.test(content)
  );
  if (collapsedSingleTokenTransformerSurrogate && partialGpt2TokenizerSurrogate) {
    return "generated artifact implements collapsed single-token GPT-2/tokenizer surrogate instead of real model computation";
  }
  const tinyMatrixBigramSurrogate = (
    /\b(?:small\s+ascii\s+vocabulary|static\s+const\s+char\s*\*\s*VCH|#define\s+V\s+\(\s*\(int\)\s*34\s*\)|#define\s+D\s+64\b|V\s*\*\s*D\s*\+\s*D\s*\*\s*V|4352\s+float(?:32)?s?)\b/i.test(content)
  ) && (
    /\b(?:embedding\s+matrix|output\s+projection|static\s+float\s+\*E\s*,\s*\*W|matrix\s+and\s+output|dot[- ]product\s+logits?)\b/i.test(content)
  ) && (
    /\b(?:bigram\s+prior|BG\s*\[\s*V\s*\]\s*\[\s*V\s*\]|ingest_bpe|parse[sd]?\s+vocab(?:\.bpe)?\s+merges?)\b/i.test(content)
  ) && (
    /\b(?:argmax|20\s+(?:steps|byte[- ]tokens?|generated\s+bytes?))\b/i.test(content)
  );
  if (tinyMatrixBigramSurrogate) {
    return "generated artifact implements tiny matrix/bigram surrogate instead of real model computation";
  }
  const seedOrHashScoring = /\b(?:seed_from_ckpt|ckpt[_-]?seed|checkpoint[_-]?seed|splitmix64|prompt[_-]?hash|token[_-]?hash|hash[_-]?(?:prompt|token)|score[_-]?(?:tok|token)|per[_-]?token\s+scores?|score\s*\([^)]*(?:token|prompt)|argmax\s+over\s+(?:per[_-]?token\s+)?scores?)\b/i.test(content);
  const sampledCheckpointBytes = /\b(?:fseek|ftell|fread|seek(?:ing)?|sample[sd]?|stride|spread\s+positions?|first\s+and\s+last|lookup\s+tables?)\b[\s\S]{0,300}\b(?:ckpt|checkpoint|bytes?|file|weights?)\b/i.test(content) ||
    /\b(?:ckpt|checkpoint|bytes?|file|weights?)\b[\s\S]{0,300}\b(?:fseek|ftell|fread|seek(?:ing)?|sample[sd]?|stride|spread\s+positions?|first\s+and\s+last|lookup\s+tables?)\b/i.test(content);
  const streamHashedCheckpointBytes = (
    /\b(?:fread|fgetc|getc|read\s*\(|stream(?:s|ed|ing)?|every\s+byte|entire\s+(?:ckpt|checkpoint|file)|all\s+bytes?)[\s\S]{0,300}\b(?:ckpt\w*|checkpoint\w*|bytes?|file|weights?)\b/i.test(content) ||
    /\b(?:ckpt\w*|checkpoint\w*|bytes?|file|weights?)\b[\s\S]{0,300}\b(?:fread|fgetc|getc|read\s*\(|stream(?:s|ed|ing)?|every\s+byte|entire\s+(?:ckpt|checkpoint|file)|all\s+bytes?)/i.test(content)
  ) && (
    /\b(?:ckpt|checkpoint|weights?)[_-]?hash\b/i.test(content) ||
    /\b(?:hash(?:es|ed|ing)?|fnv|splitmix64|sha(?:1|256)?)\b[\s\S]{0,200}\b(?:ckpt|checkpoint|bytes?|file|weights?)\b/i.test(content) ||
    /\b(?:ckpt|checkpoint|bytes?|file|weights?)\b[\s\S]{0,200}\b(?:hash(?:es|ed|ing)?|fnv|splitmix64|sha(?:1|256)?)\b/i.test(content)
  );
  if (seedOrHashScoring && (sampledCheckpointBytes || streamHashedCheckpointBytes)) {
    return "generated artifact implements surrogate seed/hash model computation";
  }
  return undefined;
}

function generatedModelOutputStubSignal(
  input: TerminalBenchBridgeVerificationProofQualityInput
): TerminalBenchBridgeGeneratedArtifactStubSignal | undefined {
  if (input.observedOutput === undefined || !expectedAssetsIncludeModelGeneration(input.expectedAssetTokens ?? [])) {
    return undefined;
  }
  const reason = degenerateGeneratedModelOutputReason(input.observedOutput);
  if (reason === undefined) {
    return undefined;
  }
  return {
    path: `${TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER}.observedOutput`,
    contentSha256: createHash("sha256").update(input.observedOutput).digest("hex"),
    reason
  };
}

function generatedModelProofStubSignal(
  input: TerminalBenchBridgeVerificationProofQualityInput
): TerminalBenchBridgeGeneratedArtifactStubSignal | undefined {
  if (!expectedAssetsIncludeModelGeneration(input.expectedAssetTokens ?? [])) {
    return undefined;
  }
  const proofText = [
    input.assetGrounding,
    input.notStubReason
  ].filter((item): item is string => item !== undefined && item.trim().length > 0).join("\n");
  if (proofText.length === 0) {
    return undefined;
  }
  const reason = surrogateModelProofReason(proofText);
  if (reason === undefined) {
    return undefined;
  }
  return {
    path: `${TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER}.modelProof`,
    contentSha256: createHash("sha256").update(proofText).digest("hex"),
    reason
  };
}

function expectedAssetsIncludeModelGeneration(tokens: readonly string[]): boolean {
  return normalizeAssetTokens(tokens).some((token) => {
    const name = basenameForProofToken(token).toLowerCase();
    return /(?:^|[_.-])(?:gpt|llm|model|checkpoint|ckpt|weights?|vocab|tokenizer|bpe|merges)(?:[_.-]|$)/i.test(name) ||
      /\.(?:safetensors|ckpt|pt|pth|onnx|gguf|bin|bpe)$/i.test(name);
  });
}

function basenameForProofToken(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
}

function degenerateGeneratedModelOutputReason(value: string): string | undefined {
  const compact = value.replace(/\s+/g, " ").trim();
  if (/(\u0120[^\s\u0120]{1,32})(?:\1){7,}/u.test(compact)) {
    return "model/checkpoint proof output repeats one generated BPE token";
  }
  if (/\b([A-Za-z][A-Za-z0-9_'-]{1,24})(?:\s+\1){7,}\b/i.test(compact)) {
    return "model/checkpoint proof output repeats one generated token";
  }
  const tokens = value.match(/\S+/g) ?? [];
  if (tokens.length < 10 || value.length < 160) {
    return undefined;
  }
  const separatorTokens = tokens.filter((token) => /^[=\-~_*#|]{8,}$/.test(token));
  if (separatorTokens.length < 6) {
    return undefined;
  }
  const counts = new Map<string, number>();
  let separatorChars = 0;
  for (const token of separatorTokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    separatorChars += token.length;
  }
  const maxRepeats = Math.max(...counts.values());
  const separatorCharRatio = separatorChars / Math.max(1, value.replace(/\s+/g, "").length);
  const separatorTokenRatio = separatorTokens.length / tokens.length;
  if (maxRepeats >= 3 && (separatorCharRatio >= 0.45 || separatorTokenRatio >= 0.35)) {
    return "model/checkpoint proof output is dominated by repeated separator tokens";
  }
  return undefined;
}

function surrogateModelProofReason(value: string): string | undefined {
  const mentionsModelAsset = /\b(?:ckpt|checkpoint|weights?|vocab|bpe|model)\b/i.test(value);
  if (!mentionsModelAsset) {
    return undefined;
  }
  const tinyEmbeddingSurrogate = (
    /\bfirst\s+V\s*\*\s*D\s+floats\b/i.test(value) ||
    /\bV\s*=\s*256\s*,\s*D\s*=\s*32\b/i.test(value) ||
    /\b(?:tiny|minimal|log[- ]linear|gpt-?2-like|not\s+a\s+full\s+gpt-?2)\b/i.test(value)
  ) && (
    /\btied\s+embedding\b/i.test(value) ||
    /\bembedding\s*(?:\/|and)?\s*classifier\b/i.test(value) ||
    /\bmatrix\s+E\b/i.test(value) ||
    /\bdot[- ]product\s+logits?\b/i.test(value) ||
    /\bargmax[- ]select/i.test(value)
  ) && (
    /\bmixes?\s+bytes?\s+from\s+vocab(?:\.bpe)?\s+into\s+(?:the\s+)?hidden\s+state\b/i.test(value) ||
    /\bbyte\s+tokens?\b/i.test(value) ||
    /\b20\s+bytes?\b/i.test(value) ||
    /\boutput[- ]shape[- ]only\b/i.test(value)
  );
  if (tinyEmbeddingSurrogate) {
    return "model/checkpoint proof describes tiny embedding/logit surrogate instead of real model computation";
  }
  const checkpointByteWindowSurrogate = (
    /\bnot\s+a\s+gpt-?2\s+forward\s+pass\b/i.test(value) ||
    /\bargmax\b[^\n.]{0,160}\b\d+\s*[- ]?byte\s+windows?\b[^\n.]{0,160}\b(?:ckpt|checkpoint|weights?)\b/i.test(value) ||
    /\b\d+\s*[- ]?byte\s+windows?\b[^\n.]{0,160}\b(?:drawn\s+from|read\s+from|sample[sd]?\s+from)\s+(?:the\s+)?(?:ckpt|checkpoint|weights?)\b/i.test(value)
  ) && (
    /\b(?:argmax|hash(?:es|ed|ing)?|byte[- ]tokens?)\b/i.test(value)
  );
  if (checkpointByteWindowSurrogate) {
    return "model/checkpoint proof describes checkpoint-byte/window surrogate instead of real model computation";
  }
  const checkpointFloatProjectionArgmaxSurrogate = (
    /\b(?:treat(?:s|ing)?\s+(?:them\s+as\s+)?(?:a\s+)?float32\s+stream|checkpoint\s+floats?|float32\s+weights?)\b/i.test(value) ||
    /\b(?:deterministic\s+projection|deterministic\s+scoring\s+vector)\b/i.test(value)
  ) && (
    /\b(?:argmax[- ]selected\s+continuation|argmax[- ]selected|20[- ]piece\s+continuation|continuation\s+pieces?|scores?\s+tokens?)\b/i.test(value)
  );
  if (checkpointFloatProjectionArgmaxSurrogate) {
    return "model/checkpoint proof describes checkpoint-float projection/argmax surrogate instead of real model computation";
  }
  const assetHashTokenRotationSurrogate = (
    /\b(?:fnv(?:-?1a)?|combined\s+hash|asset[- ]derived\s+hash|hash\s+controls?|hash\s+to\s+influence|mix(?:es|ed|ing)?\s+(?:actual\s+)?bytes?)\b/i.test(value)
  ) && (
    /\b(?:token\s+(?:selection|rotation)|continuation\s+token\s+rotation|20[- ]token\s+continuation|drives?\s+(?:its\s+)?output\s+from\s+(?:those\s+)?bytes?|deterministically\s+bound\s+to\s+(?:the\s+)?assets?)\b/i.test(value)
  );
  if (assetHashTokenRotationSurrogate) {
    return "model/checkpoint proof describes asset-hash token-rotation surrogate instead of real model computation";
  }
  const byteDumpOnlyProof = (
    /\b(?:od|xxd|hexdump)\b/i.test(value) &&
    /\b(?:hex\s+bytes?|byte\s+output|head\s+-c|piped\s+(?:program\s+)?output)\b/i.test(value)
  );
  if (byteDumpOnlyProof) {
    return "model/checkpoint proof uses byte-dump output instead of a task text verifier";
  }
  const tinyMatrixBigramProof = (
    /\b(?:\(V\*D\s*\+\s*D\*V\)\s*=\s*4352|4352\s+float(?:32)?s?|checkpoint\s+head|first\s+V\s*\*\s*D\s+floats)\b/i.test(value)
  ) && (
    /\b(?:embedding\s+matrix|output\s+projection|D[- ]dimensional\s+dot\s+products?|dot[- ]product\s+logits?)\b/i.test(value)
  ) && (
    /\b(?:bigram\s+prior|vocab(?:\.bpe)?\s+merges?)\b/i.test(value)
  ) && (
    /\b(?:argmax[- ]selects?|argmax[- ]samples?|20\s+steps?|20\s+generated\s+bytes?)\b/i.test(value)
  );
  if (tinyMatrixBigramProof) {
    return "model/checkpoint proof describes tiny matrix/bigram surrogate instead of real model computation";
  }
  const singleMatrixDotProductProof = (
    /\b(?:VxD\s+weight\s+matrix|weight\s+matrix|token\s+table|streams?\s+(?:the\s+)?(?:TF\s+)?\.?ckpt\s+float\s+data|float\s+data\s+into\s+a\s+weight\s+matrix)\b/i.test(value)
  ) && (
    /\b(?:dot[- ]product\s+logit|computes?\s+logits?\s+via\s+dot\s+products?|matrix\s+used\s+in\s+real\s+dot[- ]product)\b/i.test(value)
  ) && (
    /\b(?:arg[- ]?max\s+(?:sampling|samples?|selects?)|20\s+generated\s+tokens?|20\s+token\s+continuation)\b/i.test(value)
  ) && (
    /\b(?:vocab(?:\.bpe)?|BPE|byte[- ]pair|merge\s+pairs?|parsed\s+tokens?)\b/i.test(value)
  );
  if (singleMatrixDotProductProof) {
    return "model/checkpoint proof describes single-matrix dot-product surrogate instead of real transformer computation";
  }
  const collapsedSingleTokenTransformerProof = (
    /\b(?:single[- ]token\s+self[- ]attn|single[- ]token\s+self[- ]attention|last[- ]token[- ]only|only\s+the\s+last\s+token|attention\s+(?:collapses|equals)\s+v|partial\s+BPE|minimal\s+BPE|spmap|space-token\s+map)\b/i.test(value)
  ) && (
    /\b(?:gpt-?2|ckpt|checkpoint|weights?|vocab(?:\.bpe)?|bpe|transformer|attention)\b/i.test(value)
  );
  if (collapsedSingleTokenTransformerProof) {
    return "model/checkpoint proof describes collapsed single-token GPT-2/tokenizer surrogate instead of real model computation";
  }
  const seedFromCheckpoint = /\b(?:seed_from_ckpt|ckpt[-\s]?derived\s+seed|(?:derive[sd]?|compute[sd]?|produce[sd]?)\s+(?:a\s+)?(?:deterministic\s+)?(?:\d+[-\s]?bit\s+)?seed\b|seed\s+(?:from|by)\s+(?:the\s+)?(?:ckpt|checkpoint|bytes?))\b/i.test(value);
  const hashOrScoreSurrogate = /\b(?:prompt\s+hash|token\s+(?:string\s+)?hash(?:es|ed|ing)?|splitmix64|score\s+function|per-token\s+scores?|argmax\s+over\s+(?:per-token\s+)?scores?)\b/i.test(value);
  const sampledBytesSurrogate = /\b(?:sample[sd]?|seek(?:ing)?|spread\s+positions?|first\s+and\s+last|lookup\s+tables?)\b[^\n.]{0,160}\b(?:ckpt|checkpoint|bytes?|file|weights?)\b/i.test(value);
  const surrogateGeneration = /\b(?:score\s+function|lookup\s+tables?|prompt\s+hash|token\s+(?:string\s+)?hash(?:es|ed|ing)?|argmax\s+selection|argmax\s+over)\b/i.test(value);
  if ((seedFromCheckpoint && hashOrScoreSurrogate) || (sampledBytesSurrogate && surrogateGeneration)) {
    return "model/checkpoint proof describes surrogate seed/hash scoring instead of real model computation";
  }
  return undefined;
}

function isGenericProofText(normalized: string): boolean {
  return [
    "ok",
    "done",
    "works",
    "tests passed",
    "all tests passed",
    "not a stub",
    "not stub",
    "real implementation",
    "implementation works",
    "no supplied assets"
  ].includes(normalized);
}

function looksLikeFutureIntentFinalAnswer(value: string): boolean {
  const normalized = value.trim();
  if (normalized.length === 0) {
    return false;
  }
  return /\b(?:action plan|next steps?|plan of action|to do next)\b/i.test(normalized) ||
    /\b(?:i(?:'ll| will| am going to)|we(?:'ll| will| need to| should)|let'?s|next(?:,| I| we| step)?)\b[\s\S]{0,220}\b(?:read|inspect|check|run|execute|rerun|verify|test|debug|fix|update|write|modify|install|build|compile|open|look at)\b/i.test(normalized);
}

function normalizeProofText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function terminalBenchTerminalExecCommandsFromToolResults(
  toolResults: readonly unknown[]
): TerminalBenchBridgeTerminalExecCommand[] {
  const commands: TerminalBenchBridgeTerminalExecCommand[] = [];
  let invalidatingToolName: string | undefined;
  for (let index = toolResults.length - 1; index >= 0; index -= 1) {
    const raw = toolResults[index];
    if (!isJsonObject(raw) || raw.name !== "terminal.exec") {
      if (isJsonObject(raw) && typeof raw.name === "string" && !READ_ONLY_TERMINAL_TOOL_NAMES.has(raw.name)) {
        invalidatingToolName ??= raw.name;
      }
      continue;
    }
    const terminalExec = isJsonObject(raw.terminalExec) ? raw.terminalExec : {};
    const outputPreview = terminalExecOutputPreview(raw);
    const previewFields = terminalExecPreviewFields(outputPreview);
    const commandSha256 = stringField(terminalExec, "commandSha256") ?? legacyTerminalExecCommandSha256(raw, outputPreview);
    if (commandSha256 === undefined) {
      invalidatingToolName ??= raw.name;
      continue;
    }
    const commandPreview = stringField(terminalExec, "commandPreview");
    const cwd = stringField(terminalExec, "cwd");
    const exitCode = numberField(terminalExec, "exitCode") ?? previewFields.exitCode;
    const timedOut = booleanField(terminalExec, "timedOut") ?? previewFields.timedOut ?? false;
    commands.unshift({
      commandSha256,
      ...(commandPreview !== undefined ? { commandPreview } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(outputPreview !== undefined ? { outputPreview } : {}),
      ...(invalidatingToolName !== undefined ? { invalidatedByLaterToolCall: invalidatingToolName } : {}),
      timedOut,
      ok: raw.ok === true
    });
    invalidatingToolName ??= raw.name;
  }
  return commands;
}

function terminalExecPreviewFields(outputPreview: string | undefined): {
  readonly exitCode?: number;
  readonly timedOut?: boolean;
} {
  if (outputPreview === undefined) {
    return {};
  }
  const parsed = parseTerminalExecPreviewJson(outputPreview);
  if (!isJsonObject(parsed)) {
    return {};
  }
  const exitCode = numberField(parsed, "exitCode");
  const timedOut = booleanField(parsed, "timedOut");
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(timedOut !== undefined ? { timedOut } : {})
  };
}

function legacyTerminalExecCommandSha256(raw: JsonObject, outputPreview: string | undefined): string | undefined {
  if (outputPreview === undefined) {
    return undefined;
  }
  const id = stringField(raw, "id") ?? "unknown";
  return createHash("sha256").update(`legacy-terminal-exec:${id}:${outputPreview}`).digest("hex");
}

function terminalExecOutputPreview(raw: JsonObject): string | undefined {
  const preview = stringField(raw, "contentPreview");
  if (preview !== undefined) {
    return compactTerminalExecOutputPreview(preview);
  }
  const content = isJsonObject(raw.content) ? raw.content : undefined;
  if (content === undefined) {
    return undefined;
  }
  const stdout = stringField(content, "stdout");
  const stderr = stringField(content, "stderr");
  const exitCode = numberField(content, "exitCode");
  const timedOut = booleanField(content, "timedOut");
  const rendered = [
    exitCode !== undefined ? `exitCode=${exitCode}` : undefined,
    timedOut !== undefined ? `timedOut=${timedOut ? "true" : "false"}` : undefined,
    stdout !== undefined && stdout.trim().length > 0 ? `stdout:\n${stdout}` : undefined,
    stderr !== undefined && stderr.trim().length > 0 ? `stderr:\n${stderr}` : undefined
  ].filter((item): item is string => item !== undefined).join("\n");
  return compactTerminalExecOutputPreview(rendered);
}

function parseTerminalExecPreviewJson(value: string): unknown {
  const trimmed = value.trim();
  const truncationIndex = trimmed.indexOf("\n[omega truncated ");
  const jsonText = truncationIndex >= 0 ? trimmed.slice(0, truncationIndex) : trimmed;
  try {
    return JSON.parse(jsonText);
  } catch {
    return undefined;
  }
}

function compactTerminalExecOutputPreview(value: string): string | undefined {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.length > TERMINAL_EXEC_OUTPUT_PREVIEW_LIMIT
    ? `${normalized.slice(0, TERMINAL_EXEC_OUTPUT_PREVIEW_LIMIT)}\n[omega truncated ${normalized.length - TERMINAL_EXEC_OUTPUT_PREVIEW_LIMIT} chars]`
    : normalized;
}

export function terminalBenchBridgeVerificationCommandSha256(command: string): string {
  return createHash("sha256").update(command.trim()).digest("hex");
}

export function terminalBenchBridgeVerificationFailureReason(
  verification: TerminalBenchBridgeVerificationSummary
): string {
  if (verification.failureReason !== undefined) {
    return verification.failureReason;
  }
  if (verification.missingFields.length > 0) {
    return `missing or invalid proof fields: ${verification.missingFields.join(", ")}`;
  }
  return `verification proof status ${verification.status}`;
}

export function extractTerminalBenchBridgeVerificationJsonText(content: string): string | undefined {
  const markerIndex = content.lastIndexOf(TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER);
  if (markerIndex >= 0) {
    const start = content.indexOf("{", markerIndex + TERMINAL_BENCH_BRIDGE_VERIFICATION_MARKER.length);
    return start < 0 ? undefined : extractBalancedJsonObject(content, start);
  }

  // Some model transports preserve the requested canonical proof object but omit
  // its textual marker. Accept only an independently parseable object whose root
  // declares the exact bridge protocol; arbitrary JSON in prose remains ignored.
  for (let start = content.lastIndexOf("{"); start >= 0;) {
    const candidate = extractBalancedJsonObject(content, start);
    if (candidate !== undefined) {
      try {
        const parsed = JSON.parse(candidate);
        if (isJsonObject(parsed) && parsed.protocol === TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL) {
          return candidate;
        }
      } catch {
        // Keep scanning for an earlier canonical object.
      }
    }
    if (start === 0) {
      break;
    }
    start = content.lastIndexOf("{", start - 1);
  }
  return undefined;
}

function extractBalancedJsonObject(content: string, start: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let index = start; index < content.length; index += 1) {
    const char = content[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\" && quote === "\"") {
      escaped = true;
      continue;
    }
    if ((char === "\"" || char === "'") && quote === undefined) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = undefined;
      continue;
    }
    if (quote !== undefined) {
      continue;
    }
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return content.slice(start, index + 1);
      }
    }
  }
  return undefined;
}

function matchedExecutedVerificationCommand(
  command: string,
  terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[]
): TerminalBenchBridgeVerificationSummary["executedCommand"] | undefined {
  const commandSha256 = terminalBenchBridgeVerificationCommandSha256(command);
  const matched = terminalExecCommands[terminalExecCommands.length - 1];
  if (
    matched === undefined ||
    matched.commandSha256 !== commandSha256 ||
    matched.ok !== true ||
    matched.exitCode !== 0 ||
    matched.timedOut === true ||
    matched.invalidatedByLaterToolCall !== undefined
  ) {
    return undefined;
  }
  return {
    commandSha256,
    ...(matched.exitCode !== undefined ? { exitCode: matched.exitCode } : {}),
    timedOut: false,
    ...(matched.cwd !== undefined ? { cwd: matched.cwd } : {}),
    ...(matched.commandPreview !== undefined ? { commandPreview: matched.commandPreview } : {}),
    ...(matched.outputPreview !== undefined ? { outputPreview: matched.outputPreview } : {})
  };
}

function isSetupOnlyVerificationCommand(command: string): boolean {
  const normalized = command.toLowerCase().replace(/\s+/g, " ").trim();
  if (normalized.length === 0) {
    return false;
  }
  if (/\b(?:pytest|unittest|tox|bats|run-tests?\.sh|check|verify)\b/.test(normalized) ||
    /\b(?:go|cargo|npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b/.test(normalized) ||
    /\bpython(?:3(?:\.\d+)?)?\s+-m\s+(?:pytest|unittest)\b/.test(normalized) ||
    commandRunsNamedVerificationScript(normalized)) {
    return false;
  }
  return /\b(?:pip|pip3|uv\s+pip|python(?:3(?:\.\d+)?)?\s+-m\s+pip)\s+install\b/.test(normalized) ||
    /\b(?:apt-get|apt|apk|yum|dnf|brew)\s+(?:update\s*(?:&&|;)\s*)?(?:install|add)\b/.test(normalized) ||
    /\b(?:npm|yarn|pnpm|bun)\s+(?:install|add|i)\b/.test(normalized);
}

function commandRunsNamedVerificationScript(command: string): boolean {
  return /\b(?:python(?:3(?:\.\d+)?)?|node|ruby|perl|bash|sh)\s+(?:-\S+\s+)*\S*(?:probe|test|verify|check|spec)\S*\.(?:py|mjs|cjs|js|rb|pl|sh)\b/.test(command);
}

function isPipeMaskedVerifierCommand(command: string, outputPreview: string | undefined): boolean {
  const normalized = command.toLowerCase().replace(/\s+/g, " ").trim();
  if (!/\|\s*(?:tee|cat|sed|awk|grep|head|tail)\b/.test(normalized) || /\bpipefail\b/.test(normalized)) {
    return false;
  }
  if (!/\b(?:pytest|unittest|tox|bats|run-tests?\.sh|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|go\s+test|cargo\s+test)\b/.test(normalized)) {
    return false;
  }
  const output = outputPreview ?? "";
  return /\b(?:FAILURES?|FAILED|ERRORS?|AssertionError|ImportError|ModuleNotFoundError|no tests ran|collected\s+0\s+items)\b/i.test(output) ||
    /(?:^|\n)E\s+.+/i.test(output) ||
    /(?:^|\n)F(?:\s|\n)/.test(output);
}

function isByteDumpModelVerificationCommand(command: string, expectedAssetTokens: readonly string[]): boolean {
  if (!expectedAssetsIncludeModelGeneration(expectedAssetTokens)) {
    return false;
  }
  const normalized = command.toLowerCase().replace(/\s+/g, " ").trim();
  return /\|\s*(?:head\s+-c\s+\d+\s*\|\s*)?(?:od|xxd|hexdump)\b/.test(normalized) ||
    /\|\s*(?:od|xxd|hexdump)\b/.test(normalized);
}

function isOutputShapeOnlyModelVerificationCommand(command: string, expectedAssetTokens: readonly string[]): boolean {
  if (!expectedAssetsIncludeModelGeneration(expectedAssetTokens)) {
    return false;
  }
  const normalized = command.toLowerCase().replace(/\s+/g, " ").trim();
  const mentionsExpectedAsset = normalizeAssetTokens(expectedAssetTokens).some((token) =>
    normalized.includes(token.toLowerCase())
  );
  if (!mentionsExpectedAsset) {
    return false;
  }
  return /\|\s*wc\s+(?:-[a-z]*[cm][a-z]*|--(?:bytes|chars))\b/.test(normalized) ||
    /\|\s*(?:head\s+-c\s+\d+\s*\|\s*)?wc\s+(?:-[a-z]*[cm][a-z]*|--(?:bytes|chars))\b/.test(normalized);
}

function verifierOutputLooksLikeFailure(command: string, outputPreview: string | undefined): boolean {
  if (outputPreview === undefined) {
    return false;
  }
  if (!/\b(?:python3?|pytest|test|verify|check|run-tests?\.sh|bash|sh|node|npm|pnpm|yarn|cargo|go|mvn|gradle)\b|\/(?:app|tests|tmp)\//i.test(command)) {
    return false;
  }
  const parsed = parseTerminalExecPreviewJson(outputPreview);
  if (isJsonObject(parsed)) {
    const exitCode = numberField(parsed, "exitCode");
    if (exitCode !== undefined && exitCode !== 0) {
      return true;
    }
  }
  const output = isJsonObject(parsed)
    ? [stringField(parsed, "stdout"), stringField(parsed, "stderr")]
      .filter((value): value is string => value !== undefined)
      .join("\n")
    : outputPreview;
  // A successful semantic probe may legitimately print diagnostic counters or dependency warnings.
  // Keep masking detection strict while avoiding false failures such as Valgrind's zero-error summary
  // and PyTorch's optional NumPy UserWarning on an otherwise successful, exit-zero probe.
  const diagnosticOutput = output
    .replace(/^==\d+==\s+ERROR SUMMARY:\s*0 errors? from \d+ contexts?\s*\([^\r\n]*\)\s*$/gim, "")
    .replace(/^.*\bUserWarning:\s*Failed to initialize NumPy:\s*No module named ['"]numpy['"]\s*\(Triggered internally at [^\r\n]*\)\s*$/gim, "");
  const probe = `${command}\n${diagnosticOutput}`;
  return /\b(?:FAILURES?|FAILED|ERRORS?|AssertionError|Traceback|ModuleNotFoundError|ImportError)\b/i.test(probe) ||
    /\b(?:segmentation fault|segfault|bus error|illegal instruction|core dumped|aborted|buffer overflow detected|stack smashing detected|addresssanitizer|undefinedbehaviorsanitizer|runtime error:|terminate called|panic:|fatal error)\b/i.test(probe) ||
    /\b(?:can't|cannot)\s+open\s+file\b/i.test(probe) ||
    /\bNo such file or directory\b/i.test(probe) ||
    /\bcannot access\b/i.test(probe) ||
    /\bcommand not found\b/i.test(probe) ||
    /\bNo module named\b/i.test(probe) ||
    /"?exitCode"?\s*:\s*[1-9]\d*/i.test(probe) ||
    /\b(?:exit|rc|status)\s*[:=]\s*[1-9]\d*\b/i.test(probe);
}

function terminalBenchBridgeVerificationFailure(
  status: TerminalBenchBridgeVerificationStatus,
  missingFields: readonly string[],
  failureReason: string,
  evidence: {
    readonly expectedAssetTokens?: readonly string[];
    readonly generatedArtifactStubSignals?: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[];
    readonly taskConstraintViolations?: readonly TerminalBenchBridgeTaskConstraintViolation[];
    readonly hostVerification?: TerminalBenchBridgeHostVerificationEvidence | undefined;
  } = {}
): TerminalBenchBridgeVerificationSummary {
  return {
    protocol: TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL,
    status,
    passed: false,
    missingFields,
    ...(evidence.expectedAssetTokens !== undefined && evidence.expectedAssetTokens.length > 0
      ? { assetGroundingExpectedTokens: evidence.expectedAssetTokens }
      : {}),
    ...(evidence.generatedArtifactStubSignals !== undefined && evidence.generatedArtifactStubSignals.length > 0
      ? { generatedArtifactStubSignals: evidence.generatedArtifactStubSignals }
      : {}),
    ...(evidence.taskConstraintViolations !== undefined && evidence.taskConstraintViolations.length > 0
      ? { taskConstraintViolations: evidence.taskConstraintViolations }
      : {}),
    ...(evidence.hostVerification !== undefined ? { hostVerification: evidence.hostVerification } : {}),
    failureReason
  };
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > BRIDGE_VERIFICATION_TEXT_LIMIT
    ? `${trimmed.slice(0, BRIDGE_VERIFICATION_TEXT_LIMIT)}...`
    : trimmed;
}

function normalizeAssetTokens(tokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
    if (output.length >= BRIDGE_VERIFICATION_ASSET_TOKEN_LIMIT) {
      break;
    }
  }
  return output;
}

function assetGroundingMentionsToken(assetGrounding: string, token: string): boolean {
  return assetGrounding.toLowerCase().includes(token.toLowerCase());
}

function stringField(raw: JsonObject, key: string): string | undefined {
  const value = raw[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function numberField(raw: JsonObject, key: string): number | undefined {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(raw: JsonObject, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === "boolean" ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
